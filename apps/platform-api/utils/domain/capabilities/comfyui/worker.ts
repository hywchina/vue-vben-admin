import type { WorkflowOutputDefinition } from '../../workflows/schema';
import type { ComfyExecutionSnapshot, ComfyOutputFile } from './client';

import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';

import { getConfig } from '../../../infrastructure/config';
import { useDatabase } from '../../../infrastructure/database';
import {
  deleteObject,
  readObject,
  storeObject,
} from '../../../infrastructure/storage';
import { ApiError } from '../../../response';
import { allocateGeneratedAssetName } from '../../assets/generated-names';
import { validateFileForKind } from '../../assets/validation';
import { writeSystemAudit } from '../../audit/writer';
import { createNotification } from '../../notifications/repository';
import {
  imageGenerationCountField,
  planImageGeneration,
  splitImageGenerationParameters,
} from '../../workflows/image-generation-count';
import {
  applyOptionalLora,
  assertFixedWorkflowModels,
  splitOptionalLora,
  validateOptionalLora,
} from '../../workflows/optional-lora';
import { expandReferenceWorkflow } from '../../workflows/reference-image-edit';
import {
  materializeWorkflow,
  materializeWorkflowAssets,
  workflowOutputSchema,
  workflowParameterSchema,
  workflowValidationErrorMessage,
} from '../../workflows/schema';
import { ComfyUiClient } from './client';
import {
  constrainCameraScene,
  finalText,
  textFactInstruction,
} from './quality';
import { referencePromptParameters } from './reference-prompt';

interface ExecutionRow {
  apiJson: Record<string, unknown>;
  appKey: string;
  capabilityName: string;
  createdBy: string;
  designConversationId: null | string;
  designMode: string;
  externalJobId: null | string;
  inputAssets: Array<{
    filename: string;
    id: string;
    kind: string;
    mimeType: string;
    objectKey: string;
  }>;
  jobId: string;
  jobName: string;
  outputSchema: unknown;
  parameters: Record<string, unknown>;
  parameterSchema: unknown;
  projectId: string;
  status: string;
}

export interface ComfyMappedOutput {
  definition: WorkflowOutputDefinition;
  externalOutputKey: string;
  file: ComfyOutputFile;
  inline?: {
    bytes: Uint8Array;
    mimeType: string;
  };
}

export function normalizeComfyOutputMetadata(input: {
  filename: string;
  kind: WorkflowOutputDefinition['kind'];
  mimeType: string;
}) {
  const safeFilename = basename(input.filename).slice(0, 255);
  if (input.kind !== 'text') {
    return { filename: safeFilename, mimeType: input.mimeType };
  }
  const extension = extname(safeFilename);
  const stem = (
    extension ? safeFilename.slice(0, -extension.length) : safeFilename
  )
    .trim()
    .slice(0, 252);
  return {
    filename: `${stem || 'output'}.md`,
    mimeType: 'text/markdown',
  };
}

export function extractComfyOutputFiles(
  outputs: Record<string, Record<string, unknown>>,
  rawSchema: unknown,
  textSource?: string,
) {
  const schema = workflowOutputSchema.array().parse(rawSchema);
  const mapped: ComfyMappedOutput[] = [];
  for (const definition of schema) {
    const value = outputs[definition.nodeId]?.[definition.field];
    const candidates: unknown[] = Array.isArray(value) ? value : [];
    if (!Array.isArray(value) && value) candidates.push(value);
    for (const candidate of candidates) {
      if (
        definition.kind === 'text' &&
        ['boolean', 'number', 'string'].includes(typeof candidate)
      ) {
        const content = finalText(String(candidate), textSource);
        const digest = createHash('sha256').update(content).digest('hex');
        mapped.push({
          definition,
          externalOutputKey: JSON.stringify([
            definition.nodeId,
            definition.field,
            digest,
          ]),
          file: {
            filename: `${definition.nodeId}-${definition.field}.md`,
            type: 'inline',
          },
          inline: {
            bytes: new TextEncoder().encode(content),
            mimeType: 'text/markdown',
          },
        });
        continue;
      }
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        Array.isArray(candidate) ||
        typeof (candidate as { filename?: unknown }).filename !== 'string'
      ) {
        continue;
      }
      const file = candidate as ComfyOutputFile;
      const externalOutputKey = JSON.stringify([
        definition.nodeId,
        definition.field,
        file.filename,
        file.subfolder ?? '',
        file.type ?? 'output',
      ]);
      mapped.push({ definition, externalOutputKey, file });
    }
  }
  return mapped;
}

export function extractRequestedImageOutputs(
  outputs: Record<string, Record<string, unknown>>,
  definitions: Array<WorkflowOutputDefinition & { count: number }>,
) {
  return definitions.flatMap((definition) => {
    const files = extractComfyOutputFiles(outputs, [definition]);
    return [
      ...new Map(files.map((file) => [file.externalOutputKey, file])).values(),
    ].slice(0, definition.count);
  });
}

function safeError(error: unknown) {
  return error instanceof Error ? error.message.slice(0, 2000) : '未知错误';
}

export function createComfyCancellationWarning(error: unknown) {
  return {
    code: 'COMFYUI_CANCEL_UNCONFIRMED',
    message: `用户已取消本轮生成；ComfyUI 停止状态未确认：${safeError(error)}`,
  };
}

function wait(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class ComfyUiWorker {
  readonly #client: ComfyUiClient | null;
  readonly #instanceId: string;
  readonly #jobIds: readonly string[] | undefined;

  constructor(options?: {
    client?: ComfyUiClient | null;
    instanceId?: string;
    /** Restrict this worker to explicit jobs (used by isolated acceptance runs). */
    jobIds?: readonly string[];
  }) {
    const config = getConfig();
    this.#instanceId = options?.instanceId ?? `comfyui-${randomUUID()}`;
    this.#jobIds = options?.jobIds ? [...options.jobIds] : undefined;
    this.#client =
      options?.client ??
      (config.comfyuiApiUrl
        ? new ComfyUiClient({
            apiToken: config.comfyuiApiToken,
            apiUrl: config.comfyuiApiUrl,
            timeoutMs: config.comfyuiTimeoutMs,
          })
        : null);
  }

  async heartbeat() {
    const sql = useDatabase();
    await sql`
      INSERT INTO worker_heartbeats (
        instance_id, started_at, last_seen_at, metadata
      ) VALUES (
        ${this.#instanceId},
        now(),
        now(),
        ${sql.json({ adapter: 'comfyui', configured: Boolean(this.#client) })}
      )
      ON CONFLICT (instance_id) DO UPDATE SET
        last_seen_at = now(),
        metadata = EXCLUDED.metadata
    `;
  }

  async runOnce() {
    await this.heartbeat();
    const jobId = await this.#claimJob();
    if (!jobId) return false;
    const job = await this.#loadExecution(jobId);
    if (!job) return false;
    if (job.status === 'pending') await this.#submit(job);
    else if (job.status === 'submitting') {
      await this.#fail(
        job,
        'COMFYUI_SUBMIT_UNKNOWN',
        'Worker 在提交确认前中断；为避免重复执行，任务已停止，请重新提交',
      );
    } else if (job.status === 'cancel_requested') await this.#cancel(job);
    else await this.#poll(job);
    return true;
  }

  async runUntil(stopRequested: () => boolean) {
    while (!stopRequested()) {
      const handled = await this.runOnce();
      if (!handled) await wait(1000);
    }
  }

  async #cancel(job: ExecutionRow) {
    const sql = useDatabase();
    if (!job.externalJobId) {
      await sql.begin(async (transaction) => {
        await transaction`
          UPDATE job_executions
          SET
            status = 'cancelled',
            completed_at = now(),
            lease_owner = null,
            lease_expires_at = null,
            updated_at = now()
          WHERE job_id = ${job.jobId}
        `;
        await transaction`
          UPDATE jobs
          SET
            status = 'cancelled',
            stage = '任务已取消',
            completed_at = now(),
            updated_at = now()
          WHERE id = ${job.jobId}
        `;
      });
      return;
    }
    let cancellationWarning: null | ReturnType<
      typeof createComfyCancellationWarning
    > = null;
    try {
      await this.#client?.cancel(job.externalJobId);
    } catch (error) {
      cancellationWarning = createComfyCancellationWarning(error);
    }
    await sql.begin(async (transaction) => {
      await transaction`
        UPDATE job_executions
        SET
          status = 'cancelled',
          last_error = ${
            cancellationWarning ? transaction.json(cancellationWarning) : null
          },
          completed_at = now(),
          lease_owner = null,
          lease_expires_at = null,
          updated_at = now()
        WHERE job_id = ${job.jobId}
      `;
      await transaction`
        UPDATE jobs
        SET
          status = 'cancelled',
          stage = ${
            cancellationWarning
              ? '已由用户取消（外部任务停止未确认）'
              : 'ComfyUI 任务已取消'
          },
          error = null,
          completed_at = now(),
          updated_at = now()
        WHERE id = ${job.jobId}
      `;
    });
    await writeSystemAudit({
      action: 'workflow.comfyui.cancelled',
      details: cancellationWarning ? { cancellationWarning } : undefined,
      module: 'workflow',
      targetId: job.jobId,
      targetType: 'job',
    });
  }

  async #claimJob() {
    if (!this.#client) return null;
    const sql = useDatabase();
    return await sql.begin(async (transaction) => {
      const [candidate] = await transaction<{ jobId: string }[]>`
        SELECT job_id AS "jobId"
        FROM job_executions
        WHERE status IN (
          'pending', 'submitting', 'queued', 'running', 'finalizing', 'cancel_requested'
        )
          AND next_poll_at <= now()
          AND (${this.#jobIds === undefined} OR job_id = ANY(${this.#jobIds ?? []}::uuid[]))
          AND (
            lease_expires_at IS NULL
            OR lease_expires_at < now()
            OR lease_owner = ${this.#instanceId}
          )
        ORDER BY next_poll_at, created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      `;
      if (!candidate) return null;
      await transaction`
        UPDATE job_executions
        SET
          lease_owner = ${this.#instanceId},
          lease_expires_at =
            now() + ${getConfig().comfyuiLeaseSeconds} * interval '1 second',
          updated_at = now()
        WHERE job_id = ${candidate.jobId}
      `;
      return candidate.jobId;
    });
  }

  async #fail(job: ExecutionRow, code: string, message: string) {
    const sql = useDatabase();
    await sql.begin(async (transaction) => {
      await transaction`
        UPDATE job_executions
        SET
          status = 'failed',
          last_error = ${transaction.json({ code, message })},
          lease_owner = null,
          lease_expires_at = null,
          completed_at = now(),
          updated_at = now()
        WHERE job_id = ${job.jobId}
      `;
      await transaction`
        UPDATE jobs
        SET
          status = 'failed',
          stage = ${message},
          error = ${transaction.json({ code, message })},
          completed_at = now(),
          updated_at = now()
        WHERE id = ${job.jobId}
      `;
    });
    await createNotification({
      link: '/jobs',
      message,
      title: '工作流任务执行失败',
      type: 'job',
      userId: job.createdBy,
    });
    await writeSystemAudit({
      action: 'workflow.job.failed',
      details: { code, message },
      module: 'workflow',
      result: 'failed',
      targetId: job.jobId,
      targetType: 'job',
    });
  }

  async #finalize(job: ExecutionRow, snapshot: ComfyExecutionSnapshot) {
    try {
      const outputs = snapshot.outputs ?? {};
      const { count, views } = imageGenerationCountField(job.appKey)
        ? splitImageGenerationParameters(job.parameters)
        : {};
      let mapped: ComfyMappedOutput[];
      if (count === undefined) {
        mapped = extractComfyOutputFiles(
          outputs,
          job.outputSchema,
          job.appKey === 'text-chat'
            ? String(job.parameters.prompt ?? '')
            : undefined,
        );
      } else {
        const plan = planImageGeneration(
          job.appKey,
          job.apiJson,
          job.outputSchema,
          count,
          views,
        );
        const images = extractRequestedImageOutputs(outputs, plan.imageOutputs);
        if (images.length !== count) {
          await this.#fail(
            job,
            'COMFYUI_OUTPUT_MISSING',
            `工作流返回 ${images.length} 张图片，少于请求的 ${count} 张`,
          );
          return;
        }
        mapped = [
          ...images,
          ...extractComfyOutputFiles(outputs, plan.otherOutputs),
        ];
      }
      mapped = mapped.filter((output) => output.definition.role === 'primary');
      if (mapped.length === 0) {
        await this.#fail(
          job,
          'COMFYUI_OUTPUT_MISSING',
          'ComfyUI 已完成，但未返回已配置的主要输出',
        );
        return;
      }
      for (const output of mapped) {
        await this.#ingestOutput(job, output);
      }
      const sql = useDatabase();
      await sql.begin(async (transaction) => {
        await transaction`
          UPDATE job_executions
          SET
            status = 'succeeded',
            completed_at = now(),
            lease_owner = null,
            lease_expires_at = null,
            updated_at = now()
          WHERE job_id = ${job.jobId}
        `;
        await transaction`
          UPDATE jobs
          SET
            status = 'succeeded',
            progress = 100,
            stage = '生成完成，可保存到资产中心',
            error = null,
            completed_at = now(),
            updated_at = now()
          WHERE id = ${job.jobId}
        `;
      });
      await createNotification({
        link: job.designConversationId
          ? `/design?conversationId=${encodeURIComponent(job.designConversationId)}`
          : '/jobs',
        message:
          '生成结果已暂存，可返回设计会话继续编辑，或主动保存到资产中心。',
        title: `${job.capabilityName}任务已完成`,
        type: 'job',
        userId: job.createdBy,
      });
      await writeSystemAudit({
        action: 'workflow.output.registered',
        details: { outputCount: mapped.length },
        module: 'workflow',
        targetId: job.jobId,
        targetType: 'job',
      });
    } catch (error) {
      await this.#fail(
        job,
        'OUTPUT_REGISTRATION_FAILED',
        `工作流输出登记失败：${safeError(error)}`,
      );
    }
  }

  async #ingestOutput(job: ExecutionRow, output: ComfyMappedOutput) {
    if (!this.#client) throw new Error('ComfyUI 客户端未配置');
    const sql = useDatabase();
    const [receipt] = await sql<
      { assetId: null | string; objectKey: null | string; status: string }[]
    >`
      INSERT INTO job_output_receipts (
        job_id, external_output_key, node_id, filename, subfolder, output_type
      ) VALUES (
        ${job.jobId},
        ${output.externalOutputKey},
        ${output.definition.nodeId},
        ${output.file.filename},
        ${output.file.subfolder ?? ''},
        ${output.file.type ?? 'output'}
      )
      ON CONFLICT (job_id, external_output_key) DO UPDATE
      SET updated_at = now()
      RETURNING
        status,
        asset_id AS "assetId",
        object_key AS "objectKey"
    `;
    if (receipt?.status === 'available' && receipt.assetId) {
      return receipt.assetId;
    }

    const downloaded =
      output.inline ?? (await this.#client.download(output.file));
    const config = getConfig();
    if (downloaded.bytes.byteLength > config.comfyuiMaxOutputBytes) {
      throw new Error(
        `ComfyUI 输出超过最大限制 ${config.comfyuiMaxOutputBytes} 字节`,
      );
    }
    const normalized = normalizeComfyOutputMetadata({
      filename: output.file.filename,
      kind: output.definition.kind,
      mimeType: downloaded.mimeType,
    });
    const filename = normalized.filename;
    const mimeType = normalized.mimeType;
    if (!validateFileForKind(output.definition.kind, mimeType, filename)) {
      throw new Error(`ComfyUI 输出类型不匹配：${filename} / ${mimeType}`);
    }
    const assetId = randomUUID();
    const versionId = randomUUID();
    const extension = extname(filename)
      .toLowerCase()
      .replaceAll(/[^.\da-z]/g, '')
      .slice(0, 16);
    const objectKey = `${job.projectId}/${assetId}/v1/${versionId}${extension}`;
    const stored = await storeObject(objectKey, mimeType, downloaded.bytes);
    try {
      await sql.begin(async (transaction) => {
        const generatedName = await allocateGeneratedAssetName(transaction, {
          filename,
          jobId: job.jobId,
          mimeType,
        });
        await transaction`
          INSERT INTO assets (
            id, project_id, name, description, kind, source, source_app_key,
            source_job_id, owner_id, status, saved_at
          ) VALUES (
            ${assetId},
            ${job.projectId},
            ${generatedName.filename},
            ${`由 ${job.jobName} 生成，等待用户确认是否保存到资产中心。`},
            ${output.definition.kind},
            'workflow',
            ${job.appKey},
            ${job.jobId},
            ${job.createdBy},
            'available',
            NULL
          )
        `;
        await transaction`
          INSERT INTO asset_versions (
            id, asset_id, version, storage_kind, object_key,
            original_filename, mime_type, size_bytes, sha256, storage_etag,
            status, metadata, created_by, completed_at
          ) VALUES (
            ${versionId},
            ${assetId},
            1,
            'object',
            ${objectKey},
            ${generatedName.filename},
            ${mimeType},
            ${downloaded.bytes.byteLength},
            ${createHash('sha256').update(downloaded.bytes).digest('hex')},
            ${stored.ETag?.replaceAll('"', '') ?? null},
            'available',
            ${transaction.json({
              generatedName,
              comfyui: {
                filename: output.file.filename,
                nodeId: output.definition.nodeId,
                subfolder: output.file.subfolder ?? '',
                type: output.file.type ?? 'output',
              },
            })},
            ${job.createdBy},
            now()
          )
        `;
        for (const tag of new Set(output.definition.tags)) {
          await transaction`
            INSERT INTO asset_tags (asset_id, tag)
            VALUES (${assetId}, ${tag})
            ON CONFLICT DO NOTHING
          `;
        }
        await transaction`
          INSERT INTO job_outputs (job_id, asset_id, position)
          VALUES (
            ${job.jobId},
            ${assetId},
            (
              SELECT count(*)::integer
              FROM job_outputs
              WHERE job_id = ${job.jobId}
            )
          )
          ON CONFLICT DO NOTHING
        `;
        await transaction`
          UPDATE job_output_receipts
          SET
            object_key = ${objectKey},
            asset_id = ${assetId},
            status = 'available',
            error = null,
            updated_at = now()
          WHERE
            job_id = ${job.jobId}
            AND external_output_key = ${output.externalOutputKey}
        `;
      });
      return assetId;
    } catch (error) {
      await deleteObject(objectKey).catch(() => undefined);
      throw error;
    }
  }

  async #loadExecution(jobId: string) {
    const sql = useDatabase();
    const [row] = await sql<ExecutionRow[]>`
      SELECT
        j.id AS "jobId",
        j.project_id AS "projectId",
        j.app_key AS "appKey",
        j.name AS "jobName",
        j.parameters,
        j.created_by AS "createdBy",
        j.design_conversation_id AS "designConversationId",
        j.design_mode AS "designMode",
        COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'id', a.id,
              'kind', a.kind,
              'filename', av.original_filename,
              'mimeType', av.mime_type,
              'objectKey', av.object_key
            )
            ORDER BY ji.position
          )
          FROM job_inputs ji
          JOIN assets a ON a.id = ji.asset_id
          JOIN LATERAL (
            SELECT original_filename, mime_type, object_key
            FROM asset_versions
            WHERE asset_id = a.id AND status = 'available'
            ORDER BY version DESC
            LIMIT 1
          ) av ON true
          WHERE ji.job_id = j.id
        ), '[]'::jsonb) AS "inputAssets",
        je.status,
        je.external_job_id AS "externalJobId",
        wv.api_json AS "apiJson",
        wv.parameter_schema AS "parameterSchema",
        wv.output_schema AS "outputSchema",
        c.name AS "capabilityName"
      FROM job_executions je
      JOIN jobs j ON j.id = je.job_id
      JOIN workflow_versions wv ON wv.id = je.workflow_version_id
      JOIN capability_workflows cw
        ON cw.workflow_version_id = wv.id
      JOIN capabilities c ON c.code = cw.capability_code
      WHERE je.job_id = ${jobId}
      ORDER BY cw.active DESC
      LIMIT 1
    `;
    return row ?? null;
  }

  async #materializeInputAssets(
    job: ExecutionRow,
    prompt: Record<string, unknown>,
  ) {
    if (!this.#client) throw new Error('ComfyUI 客户端未配置');
    const definitions = workflowParameterSchema
      .array()
      .parse(job.parameterSchema);
    const media = definitions.filter((field) =>
      ['asset', 'capture', 'mask', 'region'].includes(field.type),
    );
    const values = new Map<
      number,
      { dataUrl: string; kind: string; uploadName: string }
    >();
    for (const field of media) {
      if (field.assetIndex === undefined || values.has(field.assetIndex)) {
        continue;
      }
      const asset = job.inputAssets[field.assetIndex];
      if (!asset) continue;
      const bytes = await readObject(asset.objectKey);
      const dataUrl = `data:${asset.mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
      let uploadName = '';
      if (field.targets.some((target) => target.transport === 'upload')) {
        const uploaded = await this.#client.uploadInput({
          bytes,
          filename: basename(asset.filename).slice(0, 200),
          mimeType: asset.mimeType,
          subfolder: `rail-platform/${job.jobId}`,
        });
        uploadName = uploaded.value;
      }
      values.set(field.assetIndex, {
        dataUrl,
        kind: asset.kind,
        uploadName,
      });
    }
    return materializeWorkflowAssets(prompt, job.parameterSchema, values);
  }

  async #poll(job: ExecutionRow) {
    if (!this.#client || !job.externalJobId) {
      await this.#fail(
        job,
        'COMFYUI_EXTERNAL_ID_MISSING',
        '任务缺少 ComfyUI prompt_id',
      );
      return;
    }
    try {
      const snapshot = await this.#client.getStatus(job.externalJobId);
      if (snapshot.status === 'failed') {
        await this.#fail(
          job,
          snapshot.errorCode ?? 'COMFYUI_EXECUTION_FAILED',
          snapshot.errorMessage ?? 'ComfyUI 工作流执行失败',
        );
        return;
      }
      if (snapshot.status === 'succeeded') {
        const sql = useDatabase();
        await sql`
          UPDATE job_executions
          SET status = 'finalizing', updated_at = now()
          WHERE job_id = ${job.jobId}
        `;
        await this.#finalize(job, snapshot);
        return;
      }
      const sql = useDatabase();
      await sql.begin(async (transaction) => {
        await transaction`
          UPDATE job_executions
          SET status = ${snapshot.status}, updated_at = now()
          WHERE job_id = ${job.jobId}
        `;
        await transaction`
          UPDATE jobs
          SET
            status = 'running',
            progress = ${snapshot.progress},
            stage = ${
              snapshot.status === 'running'
                ? 'ComfyUI 正在执行工作流'
                : 'ComfyUI 队列等待中'
            },
            updated_at = now()
          WHERE id = ${job.jobId}
        `;
      });
      await this.#schedule(
        job.jobId,
        Math.max(1, Math.round(getConfig().comfyuiPollIntervalMs / 1000)),
      );
    } catch (error) {
      await this.#retryStatus(job, error);
    }
  }

  async #retryStatus(job: ExecutionRow, error: unknown) {
    const sql = useDatabase();
    const message = `读取 ComfyUI 状态失败：${safeError(error)}`;
    const [result] = await sql<{ attempts: number }[]>`
      UPDATE job_executions
      SET
        attempt_count = attempt_count + 1,
        last_error = ${sql.json({ code: 'COMFYUI_STATUS_FAILED', message })},
        next_poll_at = now() + ${Math.max(
          1,
          Math.round(getConfig().comfyuiPollIntervalMs / 1000),
        )} * interval '1 second',
        lease_owner = null,
        lease_expires_at = null,
        updated_at = now()
      WHERE job_id = ${job.jobId}
      RETURNING attempt_count AS attempts
    `;
    if ((result?.attempts ?? 4) < 4) {
      await sql`
        UPDATE jobs
        SET
          stage = 'ComfyUI 暂时不可达，正在自动重试',
          updated_at = now()
        WHERE id = ${job.jobId}
      `;
      return;
    }
    await this.#fail(job, 'COMFYUI_STATUS_FAILED', message);
  }

  async #schedule(jobId: string, seconds: number) {
    const sql = useDatabase();
    await sql`
      UPDATE job_executions
      SET
        next_poll_at = now() + ${seconds} * interval '1 second',
        lease_owner = null,
        lease_expires_at = null,
        last_polled_at = now(),
        updated_at = now()
      WHERE job_id = ${jobId}
    `;
  }

  async #submit(job: ExecutionRow) {
    if (!this.#client) return;
    let prompt: Record<string, unknown>;
    try {
      if (job.appKey === 'multi-image-edit' && job.inputAssets.length > 3) {
        job = {
          ...job,
          ...expandReferenceWorkflow(
            job.apiJson,
            job.parameterSchema,
            job.inputAssets.length,
          ),
        };
      }
      const { count, views, workflowParameters } = imageGenerationCountField(
        job.appKey,
      )
        ? splitImageGenerationParameters(job.parameters)
        : {
            count: undefined,
            views: undefined,
            workflowParameters: job.parameters,
          };
      prompt = materializeWorkflow(
        job.apiJson,
        job.parameterSchema,
        referencePromptParameters(
          job.appKey,
          job.inputAssets.length,
          workflowParameters,
        ),
      );
      const { lora } = splitOptionalLora(job.parameters);
      if (lora)
        assertFixedWorkflowModels(job.apiJson, prompt, job.parameterSchema);
      await validateOptionalLora(prompt, lora, this.#client, job.outputSchema);
      const legacyTestNode =
        job.appKey === 'text-to-image-lora'
          ? workflowParameterSchema
              .array()
              .parse(job.parameterSchema)
              .find((field) => field.key === 'loraStrength')?.nodeId
          : undefined;
      prompt = applyOptionalLora(
        prompt,
        lora,
        legacyTestNode,
        job.outputSchema,
      );
      const materialized = await this.#materializeInputAssets(job, prompt);
      prompt =
        count === undefined
          ? materialized
          : planImageGeneration(
              job.appKey,
              prompt,
              job.outputSchema,
              count,
              views,
              job.designMode,
            ).apply(materialized);
      if (
        ['camera-control-multi', 'camera-control-single'].includes(job.appKey)
      )
        prompt = constrainCameraScene(
          prompt as Parameters<typeof constrainCameraScene>[0],
          job.designMode,
        );
      if (job.appKey === 'text-chat')
        for (const node of Object.values(
          prompt as Parameters<typeof constrainCameraScene>[0],
        ))
          if (
            node.class_type === 'TextGenerate' &&
            typeof node.inputs.prompt === 'string'
          )
            node.inputs.prompt += textFactInstruction;
    } catch (error) {
      await this.#fail(
        job,
        error instanceof ApiError ? error.code : 'WORKFLOW_PARAMETER_INVALID',
        workflowValidationErrorMessage(error),
      );
      return;
    }
    const sql = useDatabase();
    await sql`
      UPDATE job_executions
      SET
        status = 'submitting',
        attempt_count = attempt_count + 1,
        updated_at = now()
      WHERE job_id = ${job.jobId}
    `;
    try {
      const submitted = await this.#client.submit(prompt, job.jobId);
      await sql.begin(async (transaction) => {
        await transaction`
          UPDATE job_executions
          SET
            status = 'queued',
            external_job_id = ${submitted.externalJobId},
            submitted_at = now(),
            next_poll_at = now(),
            lease_owner = null,
            lease_expires_at = null,
            updated_at = now()
          WHERE job_id = ${job.jobId}
        `;
        await transaction`
          UPDATE jobs
          SET
            status = 'running',
            progress = 5,
            stage = '已提交 ComfyUI，等待执行',
            external_reference = ${submitted.externalJobId},
            started_at = COALESCE(started_at, now()),
            updated_at = now()
          WHERE id = ${job.jobId}
        `;
      });
      await writeSystemAudit({
        action: 'workflow.comfyui.submitted',
        details: { externalJobId: submitted.externalJobId },
        module: 'workflow',
        targetId: job.jobId,
        targetType: 'job',
      });
    } catch (error) {
      await this.#fail(
        job,
        'COMFYUI_SUBMIT_FAILED',
        `提交 ComfyUI 失败：${safeError(error)}`,
      );
    }
  }
}
