import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';

import { z } from 'zod';
import { getAssetView } from '~/utils/asset-repository';
import { ASSET_KINDS, validateFileForKind } from '~/utils/assets';
import { writeAudit } from '~/utils/audit';
import { getConfig } from '~/utils/config';
import { useDatabase } from '~/utils/database';
import { assertAssetFolderCategory } from '~/utils/domain/assets/category';
import { ASSET_GENERATION_CATEGORIES } from '~/utils/domain/assets/query';
import { requireDesignConversation } from '~/utils/domain/design-conversations';
import { getDesignInputAssets } from '~/utils/domain/design-input-assets';
import { requireWorkflowWorkspaceInstance } from '~/utils/domain/workflows/instances';
import { requireIdentity, requirePermission } from '~/utils/identity';
import { requireProjectAccess } from '~/utils/project-access';
import { ApiError, apiHandler } from '~/utils/response';
import { createUploadUrl } from '~/utils/storage';
import { parseBody } from '~/utils/validation';

const uploadSchema = z.object({
  description: z.string().trim().max(2000).optional().default(''),
  derivedFromAssetId: z.string().uuid().optional(),
  designConversationId: z.string().uuid().optional(),
  workspaceInstanceId: z.string().uuid().optional(),
  filename: z.string().trim().min(1).max(255),
  folderId: z.string().uuid().optional(),
  generationCategory: z.enum(ASSET_GENERATION_CATEGORIES).optional(),
  kind: z.enum(ASSET_KINDS),
  mimeType: z.string().trim().min(1).max(255),
  name: z.string().trim().min(1).max(200),
  projectId: z.string().uuid(),
  sizeBytes: z.number().int().positive(),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
});

export default apiHandler(async (event) => {
  const identity = await requireIdentity(event);
  requirePermission(identity, 'platform:asset:write');
  const input = await parseBody(event, uploadSchema);
  await requireProjectAccess(identity, input.projectId, 'write');
  const config = getConfig();
  if (input.sizeBytes > config.maxUploadBytes) {
    throw new ApiError(
      413,
      'FILE_TOO_LARGE',
      `文件超过允许的最大大小 ${config.maxUploadBytes} 字节`,
    );
  }
  if (!validateFileForKind(input.kind, input.mimeType, input.filename)) {
    throw new ApiError(400, 'MIME_KIND_MISMATCH', '文件与所选文件类型不匹配');
  }

  const assetId = randomUUID();
  const versionId = randomUUID();
  const extension = extname(input.filename)
    .toLowerCase()
    .replaceAll(/[^.\da-z]/g, '')
    .slice(0, 16);
  const objectKey = `${input.projectId}/${assetId}/v1/${versionId}${extension}`;
  const uploadUrl = await createUploadUrl(objectKey, input.mimeType);
  const sql = useDatabase();

  const staged = Boolean(
    input.designConversationId || input.workspaceInstanceId,
  );
  if (
    staged &&
    (input.kind !== 'image' ||
      input.folderId ||
      (input.designConversationId && input.workspaceInstanceId))
  )
    throw new ApiError(
      400,
      'DESIGN_INPUT_SCOPE_INVALID',
      '设计输入必须是图片，且只能关联一个会话或工作区，不能直接指定资产目录',
    );
  if (input.designConversationId)
    await requireDesignConversation({
      conversationId: input.designConversationId,
      projectId: input.projectId,
      userId: identity.id,
    });
  if (input.workspaceInstanceId)
    await requireWorkflowWorkspaceInstance({
      instanceId: input.workspaceInstanceId,
      projectId: input.projectId,
      userId: identity.id,
    });

  let category = input.generationCategory;
  if (input.folderId) {
    const [folder] = await sql<
      { generationCategory: null | string; id: string; kind: string }[]
    >`
      SELECT id, kind, generation_category AS "generationCategory" FROM asset_folders
      WHERE id = ${input.folderId}
        AND project_id = ${input.projectId}
        AND deleted_at IS NULL
    `;
    if (!folder) {
      throw new ApiError(400, 'ASSET_FOLDER_NOT_FOUND', '目标文件夹不存在');
    }
    if (folder.kind === 'favorites') {
      throw new ApiError(
        400,
        'ASSET_FAVORITES_FOLDER_READ_ONLY',
        '不能直接把资产登记到收藏文件夹',
      );
    }
    category ??= folder.generationCategory === 'lora' ? 'lora' : undefined;
    if (input.generationCategory)
      assertAssetFolderCategory(
        input.generationCategory,
        folder.generationCategory,
      );
  }
  if (
    category === 'lora' &&
    (input.kind !== 'model' ||
      !input.filename.toLowerCase().endsWith('.safetensors'))
  )
    throw new ApiError(
      400,
      'INVALID_LORA_ASSET',
      'LoRA 目录仅支持 .safetensors 模型文件',
    );

  if (input.derivedFromAssetId) {
    if (input.kind !== 'image') {
      throw new ApiError(
        400,
        'INVALID_DERIVED_ASSET',
        '只有图片资产可以登记原始图片血缘',
      );
    }
    const [sourceAsset] = await getDesignInputAssets({
      assetIds: [input.derivedFromAssetId],
      conversationId: input.designConversationId,
      projectId: input.projectId,
      userId: identity.id,
      workspaceInstanceId: input.workspaceInstanceId,
    });
    if (!sourceAsset || sourceAsset.kind !== 'image') {
      throw new ApiError(
        400,
        'INVALID_DERIVED_ASSET',
        '原始图片不存在、已不可用，或既未入库也不属于当前设计会话',
      );
    }
  }

  await sql.begin(async (transaction) => {
    await transaction`
      INSERT INTO assets (
        id, project_id, folder_id, generation_category, name, description, kind, owner_id, saved_at
      ) VALUES (
        ${assetId}, ${input.projectId}, ${input.folderId ?? null}, ${input.generationCategory ?? null},
        ${input.name}, ${input.description},
        ${input.kind}, ${identity.id}, ${staged ? null : new Date()}
      )
    `;
    if (staged)
      await transaction`
      INSERT INTO design_input_assets (asset_id, design_conversation_id, workspace_instance_id, created_by)
      VALUES (${assetId}, ${input.designConversationId ?? null}, ${input.workspaceInstanceId ?? null}, ${identity.id})
    `;
    await transaction`
      INSERT INTO asset_versions (
        id, asset_id, version, storage_kind, object_key, original_filename,
        mime_type, size_bytes, metadata, created_by
      ) VALUES (
        ${versionId}, ${assetId}, 1, 'object', ${objectKey}, ${input.filename},
        ${input.mimeType}, ${input.sizeBytes},
        ${transaction.json(
          input.derivedFromAssetId
            ? { derivedFromAssetId: input.derivedFromAssetId }
            : {},
        )},
        ${identity.id}
      )
    `;
    for (const tag of new Set(input.tags)) {
      await transaction`
        INSERT INTO asset_tags (asset_id, tag) VALUES (${assetId}, ${tag})
      `;
    }
  });

  await writeAudit(event, {
    action: 'asset.upload.prepare',
    actor: identity,
    details: {
      filename: input.filename,
      derivedFromAssetId: input.derivedFromAssetId,
      kind: input.kind,
      sizeBytes: input.sizeBytes,
    },
    module: 'asset',
    targetId: assetId,
    targetType: 'asset',
  });

  return {
    asset: await getAssetView(assetId, identity.id),
    upload: {
      expiresAt: new Date(
        Date.now() + config.s3PresignTtlSeconds * 1000,
      ).toISOString(),
      headers: { 'Content-Type': input.mimeType },
      method: 'PUT',
      url: uploadUrl,
      version: 1,
    },
  };
});
