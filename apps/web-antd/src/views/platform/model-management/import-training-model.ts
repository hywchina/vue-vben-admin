import type { PlatformAsset } from '#/modules/platform/types';

import { getAssetApi, getAssetDownloadApi } from '#/api/platform/assets';
import {
  cancelSystemModelApi,
  completeSystemModelApi,
  createSystemModelApi,
  getModelUploadApi,
  getSystemModelsApi,
  putModelPartApi,
} from '#/api/platform/models';
import { isTrainedLora } from '#/modules/platform/asset-browser';

import { resumeModelUpload } from './upload';

// Reuse the authenticated, verified upload flow. Never edit a workflow binding.
export async function importTrainingModel(asset: PlatformAsset) {
  const current = await getAssetApi(asset.id);
  if (
    !isTrainedLora(current) ||
    current.version !== asset.version ||
    current.projectId !== asset.projectId
  )
    throw new Error('资产已变化或不可用，请重新打开详情');
  const inventory = await getSystemModelsApi();
  if (!inventory.storageConfigured) throw new Error('模型库尚未配置');
  const download = await getAssetDownloadApi(current.id);
  if (download.mode !== 'url') throw new Error('训练产物没有可用的下载地址');
  const response = await fetch(download.url, { credentials: 'omit' });
  if (!response.ok) throw new Error('读取训练产物失败，请重新打开详情');
  const blob = await response.blob();
  if (
    blob.size === 0 ||
    (current.sizeBytes !== undefined && current.sizeBytes !== blob.size)
  )
    throw new Error('模型文件大小不匹配，请重新检查训练产物');
  const sha256 = Array.from(
    new Uint8Array(
      await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()),
    ),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
  if (
    inventory.models.some(
      (model) =>
        model.category === 'loras' &&
        ['queued', 'ready', 'verifying'].includes(model.status) &&
        model.files.some((f) => (f.actualSha256 ?? f.sha256) === sha256),
    )
  )
    return false;
  const file = new File(
    [blob],
    `rail_${current.publicId}_v${current.version}.safetensors`,
  );
  const { id } = await createSystemModelApi({
    category: 'loras',
    name: `LoRA · ${current.publicId} · V${current.version}`,
    note: `来源 ${current.sourceJobPublicId ?? current.publicId} · ${current.name}`,
    files: [{ path: file.name, size: file.size, sha256 }],
  });
  try {
    const status = await getModelUploadApi(id);
    const signal = new AbortController().signal;
    await resumeModelUpload({
      status,
      files: [file],
      signal,
      send: (index, part, chunk) =>
        putModelPartApi(id, index, part, chunk, signal),
      progress: () => {},
    });
  } catch (error) {
    await cancelSystemModelApi(id).catch(() => undefined);
    throw error;
  }
  await completeSystemModelApi(id);
  return true;
}
