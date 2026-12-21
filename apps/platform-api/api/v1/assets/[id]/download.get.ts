import { getConfig } from '~/utils/config';
import { useDatabase } from '~/utils/database';
import { requireAssetContentAccess } from '~/utils/domain/assets/content-access';
import { safeReportFilename } from '~/utils/domain/capabilities/report/schema';
import { getUuidParam } from '~/utils/http/resource-id';
import { requireIdentity, requirePermission } from '~/utils/identity';
import { requireProjectAccess } from '~/utils/project-access';
import { ApiError, apiHandler } from '~/utils/response';
import { createDownloadUrl } from '~/utils/storage';

export default apiHandler(async (event) => {
  const identity = await requireIdentity(event);
  requirePermission(identity, 'platform:asset:read');
  const assetId = getUuidParam(event);
  if (!assetId) throw new ApiError(400, 'ASSET_ID_REQUIRED', '缺少资产编号');
  const sql = useDatabase();
  const [asset] = await sql<
    {
      mimeType: string;
      objectKey: null | string;
      originalFilename: null | string;
      projectId: string;
      reportFormat: 'docx' | 'md' | 'pptx' | null;
      reportTitle: null | string;
      status: string;
      storageKind: 'inline' | 'object';
      textContent: null | string;
    }[]
  >`
    SELECT
      a.project_id AS "projectId",
      a.status,
      j.parameters->>'title' AS "reportTitle",
      re.output_format AS "reportFormat",
      av.storage_kind AS "storageKind",
      av.object_key AS "objectKey",
      av.text_content AS "textContent",
      av.original_filename AS "originalFilename",
      av.mime_type AS "mimeType"
    FROM assets a
    JOIN asset_versions av
      ON av.asset_id = a.id AND av.version = a.current_version
    LEFT JOIN report_generation_executions re ON re.output_asset_id=a.id AND re.job_id=a.source_job_id
    LEFT JOIN jobs j ON j.id=re.job_id AND j.project_id=a.project_id
    WHERE a.id = ${assetId} AND a.deleted_at IS NULL
  `;
  if (!asset) throw new ApiError(404, 'ASSET_NOT_FOUND', '资产不存在');
  await requireProjectAccess(identity, asset.projectId);
  await requireAssetContentAccess(assetId, identity.id);
  if (asset.status !== 'available') {
    throw new ApiError(409, 'ASSET_NOT_READY', '资产尚未完成上传');
  }
  if (asset.storageKind === 'inline') {
    return {
      content: asset.textContent,
      mimeType: asset.mimeType,
      mode: 'inline',
    };
  }
  if (!asset.objectKey)
    throw new ApiError(500, 'OBJECT_KEY_MISSING', '资产存储信息缺失');
  return {
    expiresAt: new Date(
      Date.now() + getConfig().s3PresignTtlSeconds * 1000,
    ).toISOString(),
    mode: 'url',
    url: await createDownloadUrl(
      asset.objectKey,
      asset.reportTitle && asset.reportFormat
        ? safeReportFilename(asset.reportTitle, asset.reportFormat)
        : asset.originalFilename,
    ),
  };
});
