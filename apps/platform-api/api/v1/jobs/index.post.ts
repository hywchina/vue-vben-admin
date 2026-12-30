import { z } from 'zod';
import { writeAudit } from '~/utils/audit';
import { getConfig } from '~/utils/config';
import { useDatabase } from '~/utils/database';
import { CAPABILITY_ADAPTER_NOT_CONFIGURED } from '~/utils/domain/capabilities/adapter';
import {
  DEFAULT_DESIGN_CONVERSATION_TITLE,
  deriveDesignConversationTitle,
} from '~/utils/domain/design-conversation-titles';
import { requireDesignConversation } from '~/utils/domain/design-conversations';
import { getDesignInputAssets } from '~/utils/domain/design-input-assets';
import { getModelUpdate } from '~/utils/domain/models/updates';
import {
  imageGenerationCountField,
  normalizeImageGenerationParameters,
  planImageGeneration,
  splitImageGenerationParameters,
} from '~/utils/domain/workflows/image-generation-count';
import { requireWorkflowWorkspaceInstance } from '~/utils/domain/workflows/instances';
import {
  hasLocalRegionMarks,
  localEditModes,
  localEditWorkflow,
  localImageEditKey,
} from '~/utils/domain/workflows/local-image-edit';
import {
  assertFixedWorkflowModels,
  splitOptionalLora,
  validateOptionalLora,
} from '~/utils/domain/workflows/optional-lora';
import {
  expandReferenceWorkflow,
  referenceImageEditKey,
  referenceImageWorkflow,
} from '~/utils/domain/workflows/reference-image-edit';
import { validateRegionMarks } from '~/utils/domain/workflows/region-inputs';
import { getCapabilityByAppKey } from '~/utils/domain/workflows/repository';
import {
  materializeWorkflow,
  validateWorkflowAssetInputs,
  workflowValidationErrorMessage,
} from '~/utils/domain/workflows/schema';
import { assertWorkflowTransferSelections } from '~/utils/domain/workflows/transfers';
import {
  hasAdministrativeRole,
  requireIdentity,
  requirePermission,
} from '~/utils/identity';
import { createNotification } from '~/utils/notifications';
import { requireProjectAccess } from '~/utils/project-access';
import { ApiError, apiHandler } from '~/utils/response';
import { parseBody } from '~/utils/validation';

const createJobSchema = z
  .object({
    appKey: z.string().trim().min(1).max(100),
    localEdit: z
      .object({
        baseAssetId: z.string().uuid(),
        mode: z.enum(localEditModes),
      })
      .optional(),
    modelUpdateId: z.string().uuid().optional(),
    designConversationId: z.string().uuid().optional(),
    designMode: z.enum(['cabin', 'cmf', 'component', 'report']).optional(),
    inputAnnotations: z
      .array(
        z.object({
          assetId: z.string().uuid(),
          position: z.number().int().min(0).max(99),
        }),
      )
      .max(100)
      .default([]),
    inputAssetIds: z.array(z.string().uuid()).max(100).default([]),
    inputTransferIds: z.array(z.string().uuid()).max(100).default([]),
    name: z.string().trim().min(1).max(200),
    parameters: z.record(z.string(), z.unknown()).default({}),
    projectId: z.string().uuid(),
    workspaceInstanceId: z.string().uuid().optional(),
  })
  .refine(
    (value) =>
      Boolean(value.designConversationId) !==
      Boolean(value.workspaceInstanceId),
    '任务必须且只能属于一个设计会话或管理员调试实例',
  )
  .refine(
    (value) => !value.designMode || Boolean(value.designConversationId),
    '只有设计会话任务可以记录设计业务模式',
  );

export default apiHandler(async (event) => {
  const identity = await requireIdentity(event);
  requirePermission(identity, 'platform:job:write');
  const request = await parseBody(event, createJobSchema);
  await requireProjectAccess(identity, request.projectId, 'write');
  const sql = useDatabase();
  const referenceEdit = request.appKey === referenceImageEditKey;
  const referenceAppKey = referenceEdit
    ? referenceImageWorkflow(request.inputAssetIds.length)
    : undefined;
  if (referenceEdit) {
    if (!request.designConversationId || request.designMode === 'report')
      throw new ApiError(
        400,
        'REFERENCE_EDIT_SCOPE_INVALID',
        '参考图编辑仅在设计会话中使用',
      );
    if (!referenceAppKey)
      throw new ApiError(
        400,
        'REFERENCE_EDIT_IMAGE_COUNT_INVALID',
        '参考图编辑需要 1 至 5 张图片（含底图）',
      );
  }
  const localEdit =
    request.appKey === localImageEditKey ? request.localEdit : undefined;
  if (request.appKey === localImageEditKey) {
    const count = request.inputAssetIds.length;
    if (
      !localEdit ||
      !request.designConversationId ||
      request.designMode === 'report' ||
      request.modelUpdateId ||
      request.inputTransferIds.length > 0 ||
      (localEdit.mode === 'mask'
        ? count < 1 || count > 2 || request.inputAnnotations.length > 0
        : count < 1 ||
          count > 2 ||
          request.inputAssetIds[0] !== localEdit.baseAssetId ||
          request.inputAnnotations.length !== 1 ||
          request.inputAnnotations[0]?.position !== 0 ||
          !hasLocalRegionMarks(request.parameters.regionMarks, localEdit.mode))
    )
      throw new ApiError(
        400,
        'LOCAL_EDIT_INPUT_INVALID',
        '局部编辑需要底图和当前工具的有效标记，可另选一张设计参考图',
      );
  }
  const localAppKey = localEdit
    ? localEditWorkflow(localEdit.mode, request.inputAssetIds.length === 2)
    : undefined;
  const input = {
    ...request,
    appKey: localAppKey ?? referenceAppKey ?? request.appKey,
  };
  const designConversation = input.designConversationId
    ? await requireDesignConversation({
        conversationId: input.designConversationId,
        projectId: input.projectId,
        userId: identity.id,
      })
    : undefined;
  const workspaceInstance = input.workspaceInstanceId
    ? await requireWorkflowWorkspaceInstance({
        appKey: input.appKey,
        instanceId: input.workspaceInstanceId,
        projectId: input.projectId,
        userId: identity.id,
      })
    : undefined;
  if (referenceEdit || localEdit) {
    const [available] = await sql`
      SELECT 1 FROM design_mode_applications d
      JOIN applications a ON a.key = ${request.appKey} AND a.visible
      WHERE d.design_mode = ${input.designMode ?? 'cabin'} AND d.application_keys ? a.key
    `;
    if (!available)
      throw new ApiError(
        409,
        localEdit ? 'LOCAL_EDIT_UNAVAILABLE' : 'REFERENCE_EDIT_UNAVAILABLE',
        localEdit ? '当前模块未启用局部编辑' : '当前模块未启用参考图编辑',
      );
  }

  const [application] = await sql<
    { adapterConfigured: boolean; key: string; visible: boolean }[]
  >`
    SELECT
      key,
      visible,
      COALESCE((adapter_config ->> 'enabled')::boolean, false) AS "adapterConfigured"
    FROM applications
    WHERE key = ${input.appKey}
  `;
  if (!application) {
    throw new ApiError(404, 'APPLICATION_NOT_FOUND', '应用不存在');
  }
  if (!application.visible && !hasAdministrativeRole(identity)) {
    throw new ApiError(404, 'APPLICATION_NOT_FOUND', '应用不存在');
  }
  if (input.appKey === 'text-to-image-lora') {
    throw new ApiError(
      409,
      'APPLICATION_RETIRED',
      'LoRA 客室生成独立入口已撤下，请使用文生图及 LoRA 开关',
    );
  }
  if (input.appKey === 'image-edit-base') {
    throw new ApiError(
      409,
      'APPLICATION_RETIRED',
      '双图基础编辑已停用，请选择单图设计编辑或双图参考编辑',
    );
  }
  if (input.appKey === 'lora-training') {
    throw new ApiError(
      409,
      'LORA_TRAINING_ENDPOINT_REQUIRED',
      'LoRA 训练必须通过受控训练接口提交',
    );
  }
  if (input.appKey === 'report-generator') {
    throw new ApiError(
      409,
      'REPORT_GENERATION_ENDPOINT_REQUIRED',
      '报告生成必须通过受控报告接口提交',
    );
  }

  let capability = await getCapabilityByAppKey(input.appKey);
  if ((referenceEdit || localEdit) && (!application.visible || !capability))
    throw new ApiError(
      409,
      localEdit ? 'LOCAL_EDIT_UNAVAILABLE' : 'REFERENCE_EDIT_UNAVAILABLE',
      localEdit
        ? '当前局部编辑工具对应的工作流暂不可用'
        : '当前图片张数对应的工作流暂不可用',
    );
  if (input.modelUpdateId) {
    if (!hasAdministrativeRole(identity))
      throw new ApiError(403, 'FORBIDDEN', '仅管理员可试运行模型更新');
    const update = await getModelUpdate(input.modelUpdateId);
    if (
      update.record.publishedAt ||
      update.capability.appKey !== input.appKey ||
      update.record.baseVersionId !== capability?.workflowVersionId
    )
      throw new ApiError(
        409,
        'MODEL_BINDING_CHANGED',
        '模型更新已发布或工作流绑定已变化',
      );
    capability = update.capability;
    const fields = capability.parameterSchema as {
      defaultValue?: unknown;
      inputName?: string;
      key: string;
      nodeId?: string;
    }[];
    for (const r of update.record.replacements)
      for (const field of fields)
        if (field.nodeId === r.nodeId && field.inputName === r.inputName)
          input.parameters[field.key] = field.defaultValue;
  }
  let automaticConversationTitle: string | undefined;
  if (capability) {
    try {
      if (referenceEdit && input.inputAssetIds.length > 3) {
        capability = {
          ...capability,
          ...expandReferenceWorkflow(
            capability.apiJson,
            capability.parameterSchema,
            input.inputAssetIds.length,
          ),
        };
      }
      let parameters = input.parameters;
      if (imageGenerationCountField(input.appKey)) {
        input.parameters = normalizeImageGenerationParameters(
          input.appKey,
          capability.apiJson,
          capability.parameterSchema,
          parameters,
        );
        const { count, views, workflowParameters } =
          splitImageGenerationParameters(input.parameters);
        parameters = workflowParameters;
        if (input.appKey === 'camera-control-multi') {
          // The workflow's camera prompt is not user-authored text.
          const selected = views?.filter((view) => view.enabled).length;
          automaticConversationTitle = selected
            ? `多视角生成 · ${selected} 个视角`
            : '多视角生成';
        }
        if (count !== undefined)
          planImageGeneration(
            input.appKey,
            capability.apiJson,
            capability.outputSchema,
            count,
            views,
          );
      }
      const materialized = materializeWorkflow(
        capability.apiJson,
        capability.parameterSchema,
        parameters,
      );
      if (
        Object.values(materialized).some(
          (node) => node.class_type === 'RailRegionInputs',
        )
      )
        validateRegionMarks(parameters.regionMarks);

      assertFixedWorkflowModels(
        capability.apiJson,
        materialized,
        capability.parameterSchema,
      );
      await validateOptionalLora(
        materialized,
        splitOptionalLora(input.parameters).lora,
        undefined,
        capability.outputSchema,
      );
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(
        400,
        'WORKFLOW_PARAMETER_INVALID',
        workflowValidationErrorMessage(error),
      );
    }
    automaticConversationTitle ??= deriveDesignConversationTitle(
      input.parameters,
      capability.parameterSchema,
    );
  }
  const adapterConfigured = capability
    ? Boolean(getConfig().comfyuiApiUrl)
    : application.adapterConfigured;
  let initialStage = '外部能力适配器尚未配置';
  let notificationMessage = '任务记录已保存，但该应用尚未配置外部能力适配器。';
  if (adapterConfigured) {
    initialStage = '等待外部能力适配器接收';
    notificationMessage = '任务已进入队列，后续状态由能力适配器更新。';
  }
  if (adapterConfigured && capability) {
    initialStage = '等待 ComfyUI Worker 接收';
    notificationMessage = '任务已进入持久化队列，将由 ComfyUI Worker 执行。';
  }

  const orderedInputAssets: Awaited<ReturnType<typeof getDesignInputAssets>> =
    [];
  if (input.inputAssetIds.length > 0) {
    if (new Set(input.inputAssetIds).size !== input.inputAssetIds.length) {
      throw new ApiError(
        400,
        'INVALID_JOB_ASSETS',
        '同一资产不能重复占用多个输入位置',
      );
    }
    const rows = await getDesignInputAssets({
      assetIds:
        localEdit?.mode === 'mask'
          ? [...new Set([...input.inputAssetIds, localEdit.baseAssetId])]
          : input.inputAssetIds,
      conversationId: input.designConversationId,
      projectId: input.projectId,
      userId: identity.id,
      workspaceInstanceId: input.workspaceInstanceId,
    });
    const byId = new Map(rows.map((asset) => [asset.id, asset]));
    if (
      localEdit?.mode === 'mask' &&
      (byId.get(localEdit.baseAssetId)?.kind !== 'image' ||
        byId.get(input.inputAssetIds[0] ?? '')?.derivedFromAssetId !==
          localEdit.baseAssetId ||
        byId.get(input.inputAssetIds[0] ?? '')?.mimeType !== 'image/png' ||
        input.inputAssetIds.includes(localEdit.baseAssetId))
    )
      throw new ApiError(
        400,
        'LOCAL_EDIT_MASK_INVALID',
        '请使用由当前底图保存的遮罩',
      );
    for (const assetId of input.inputAssetIds) {
      const asset = byId.get(assetId);
      if (asset) orderedInputAssets.push(asset);
    }
    if (orderedInputAssets.length !== input.inputAssetIds.length) {
      throw new ApiError(
        400,
        'INVALID_JOB_ASSETS',
        '输入不存在、已不可用，或既未入库也不属于当前设计会话',
      );
    }
  }
  if (capability) {
    try {
      validateWorkflowAssetInputs(
        capability.parameterSchema,
        orderedInputAssets,
      );
    } catch (error) {
      throw new ApiError(
        400,
        'WORKFLOW_ASSET_INVALID',
        workflowValidationErrorMessage(error, '工作流输入资产无效'),
      );
    }
  }

  const annotationsByPosition = new Map(
    input.inputAnnotations.map((annotation) => [
      annotation.position,
      annotation.assetId,
    ]),
  );
  if (annotationsByPosition.size !== input.inputAnnotations.length) {
    throw new ApiError(
      400,
      'INVALID_JOB_ANNOTATIONS',
      '同一输入位置不能关联多张标记图',
    );
  }
  if (input.inputAnnotations.length > 0) {
    const annotationRows = await getDesignInputAssets({
      assetIds: input.inputAnnotations.map((item) => item.assetId),
      conversationId: input.designConversationId,
      workspaceInstanceId: input.workspaceInstanceId,
      projectId: input.projectId,
      userId: identity.id,
    });
    const annotationById = new Map(
      annotationRows.map((annotation) => [annotation.id, annotation]),
    );
    for (const annotation of input.inputAnnotations) {
      const originalAssetId = input.inputAssetIds[annotation.position];
      const annotationAsset = annotationById.get(annotation.assetId);
      if (
        !originalAssetId ||
        !annotationAsset ||
        annotationAsset.kind !== 'image' ||
        annotationAsset.derivedFromAssetId !== originalAssetId
      ) {
        throw new ApiError(
          400,
          'INVALID_JOB_ANNOTATIONS',
          '标记图不存在、不是图片或与对应原始输入不匹配',
        );
      }
    }
  }

  const job = await sql.begin(async (transaction) => {
    const executionContextId =
      input.designConversationId ?? input.workspaceInstanceId;
    if (!executionContextId) throw new Error('任务缺少执行上下文');
    const workspaceLockKey = executionContextId;
    await transaction`
      SELECT pg_advisory_xact_lock(hashtextextended(${workspaceLockKey}, 0))
    `;
    const [activeJob] = await transaction<{ id: string }[]>`
      SELECT id
      FROM jobs
      WHERE created_by = ${identity.id}
        AND (
          (${input.designConversationId ?? null}::uuid IS NOT NULL
            AND design_conversation_id = ${input.designConversationId ?? null})
          OR
          (${input.workspaceInstanceId ?? null}::uuid IS NOT NULL
            AND workspace_instance_id = ${input.workspaceInstanceId ?? null})
        )
        AND status IN ('queued', 'running', 'cancelling')
      ORDER BY created_at DESC
      LIMIT 1
    `;
    if (activeJob) {
      throw new ApiError(
        409,
        input.designConversationId
          ? 'DESIGN_CONVERSATION_JOB_ACTIVE'
          : 'WORKSPACE_INSTANCE_JOB_ACTIVE',
        input.designConversationId
          ? '当前设计会话已有进行中的任务，请等待完成或取消后再运行'
          : '当前调试实例已有进行中的任务，请等待完成或取消后再运行',
      );
    }
    let designConversationTitle = designConversation?.title;
    if (input.designConversationId && automaticConversationTitle) {
      const [updatedConversation] = await transaction<{ title: string }[]>`
        UPDATE design_conversations
        SET title = ${automaticConversationTitle}, updated_at = now()
        WHERE id = ${input.designConversationId}
          AND title = ${DEFAULT_DESIGN_CONVERSATION_TITLE}
          AND title_manually_edited = false
        RETURNING title
      `;
      designConversationTitle =
        updatedConversation?.title ?? designConversationTitle;
    }
    if (
      new Set(input.inputTransferIds).size !== input.inputTransferIds.length
    ) {
      throw new ApiError(
        400,
        'INVALID_WORKFLOW_TRANSFERS',
        '工作流流转记录不能重复提交',
      );
    }
    if (input.inputTransferIds.length > 0 && !input.workspaceInstanceId) {
      throw new ApiError(
        400,
        'INVALID_WORKFLOW_TRANSFERS',
        '项目设计会话直接使用已登记资产，不接受旧应用实例流转记录',
      );
    }
    const transfers =
      input.inputTransferIds.length === 0
        ? []
        : await transaction<
            { assetId: string; id: string; targetAssetIndex: number }[]
          >`
            SELECT
              id,
              asset_id AS "assetId",
              target_asset_index AS "targetAssetIndex"
            FROM workflow_asset_transfers
            WHERE id IN ${transaction(input.inputTransferIds)}
              AND created_by = ${identity.id}
              AND project_id = ${input.projectId}
              AND target_app_key = ${input.appKey}
              AND target_instance_id = ${input.workspaceInstanceId ?? null}
              AND status = 'pending'
            FOR UPDATE
          `;
    if (transfers.length !== input.inputTransferIds.length) {
      throw new ApiError(
        400,
        'INVALID_WORKFLOW_TRANSFERS',
        '工作流流转记录不存在、已消费或不属于当前用户',
      );
    }
    try {
      assertWorkflowTransferSelections(transfers, input.inputAssetIds);
    } catch (error) {
      throw new ApiError(
        400,
        'INVALID_WORKFLOW_TRANSFERS',
        error instanceof Error ? error.message : '工作流流转记录无效',
      );
    }

    const [created] = await transaction<
      {
        createdAt: Date;
        id: string;
        progress: number;
        publicId: string;
        stage: string;
        status: string;
      }[]
    >`
      INSERT INTO jobs (
        project_id, app_key, name, parameters, created_by, status, stage,
        error, completed_at, workflow_version_id, workspace_instance_id,
        design_conversation_id, design_mode
      ) VALUES (
        ${input.projectId},
        ${input.appKey},
        ${input.name},
        ${transaction.json(JSON.parse(JSON.stringify(input.parameters)))},
        ${identity.id},
        ${adapterConfigured ? 'queued' : 'failed'},
        ${initialStage},
        ${
          adapterConfigured
            ? null
            : transaction.json({
                code: CAPABILITY_ADAPTER_NOT_CONFIGURED,
                message: '该应用尚未配置外部能力适配器',
              })
        },
        ${adapterConfigured ? null : new Date()},
        ${capability?.workflowVersionId ?? null},
        ${input.workspaceInstanceId ?? null},
        ${input.designConversationId ?? null},
        ${input.designMode ?? null}
      )
      RETURNING id, public_id AS "publicId", status, stage, progress, created_at AS "createdAt"
    `;
    if (!created) throw new Error('创建任务失败');
    if (input.modelUpdateId)
      await transaction`INSERT INTO managed_model_tests(update_id,job_id) VALUES(${input.modelUpdateId},${created.id})`;

    for (const [position, assetId] of input.inputAssetIds.entries()) {
      await transaction`
        INSERT INTO job_inputs (
          job_id, asset_id, position, annotation_asset_id
        ) VALUES (
          ${created.id}, ${assetId}, ${position},
          ${annotationsByPosition.get(position) ?? null}
        )
      `;
    }
    if (adapterConfigured && capability) {
      await transaction`
        INSERT INTO job_executions (
          job_id, provider, workflow_version_id, status
        ) VALUES (
          ${created.id}, 'comfyui', ${capability.workflowVersionId}, 'pending'
        )
      `;
    }
    if (input.inputTransferIds.length > 0) {
      await transaction`
        UPDATE workflow_asset_transfers
        SET
          status = 'consumed',
          consumed_by_job_id = ${created.id},
          consumed_at = now(),
          updated_at = now()
        WHERE id IN ${transaction(input.inputTransferIds)}
      `;
    }
    if (input.designConversationId) {
      await transaction`
        UPDATE design_conversations
        SET updated_at = now()
        WHERE id = ${input.designConversationId}
      `;
    }
    return { ...created, designConversationTitle };
  });

  await writeAudit(event, {
    action: 'job.create',
    actor: identity,
    details: {
      appKey: input.appKey,
      capabilityCode: capability?.code,
      inputAnnotationCount: input.inputAnnotations.length,
      inputTransferCount: input.inputTransferIds.length,
      designConversationId: input.designConversationId,
      designMode: input.designMode,
      workspaceInstanceId: input.workspaceInstanceId,
      workflowVersion: capability?.workflowVersion,
    },
    module: 'job',
    targetId: job.id,
    targetType: 'job',
  });
  await createNotification({
    link: '/jobs',
    message: notificationMessage,
    title: adapterConfigured ? '任务已提交' : '任务等待能力接入',
    type: 'job',
    userId: identity.id,
  });
  return {
    ...job,
    appKey: input.appKey,
    capabilityCode: capability?.code,
    createdAt: job.createdAt.toISOString(),
    error: adapterConfigured
      ? null
      : {
          code: CAPABILITY_ADAPTER_NOT_CONFIGURED,
          message: '该应用尚未配置外部能力适配器',
        },
    externalExecution: Boolean(adapterConfigured && capability),
    inputAssetIds: input.inputAssetIds,
    inputs: orderedInputAssets.map((asset, position) => ({
      annotationAssetId: annotationsByPosition.get(position),
      assetId: asset.id,
      derivedFromAssetId: asset.derivedFromAssetId ?? undefined,
      kind: asset.kind,
      mimeType: asset.mimeType,
      name: '',
      position,
    })),
    name: input.name,
    ownedByCurrentUser: true,
    owner: identity.realName,
    outputs: [],
    parameters: input.parameters,
    progress: job.progress,
    projectId: input.projectId,
    createdBy: identity.id,
    designConversationId: designConversation?.id,
    designConversationTitle: job.designConversationTitle,
    designMode: input.designMode,
    workspaceInstanceId: workspaceInstance?.id,
    workspaceInstanceTitle: workspaceInstance?.title,
  };
});
