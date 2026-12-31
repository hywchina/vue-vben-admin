import type { PlatformAsset } from '#/modules/platform/types';

import { describe, expect, it, vi } from 'vitest';

import { assistantLauncherPosition } from '#/components/assistant/floating-position';
import {
  assetDetailMode,
  isTrainedLora,
} from '#/modules/platform/asset-browser';

import { importTrainingModel } from './import-training-model';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  download: vi.fn(),
  inventory: vi.fn(),
  create: vi.fn(),
}));
vi.mock('#/api/platform/assets', () => ({
  getAssetApi: mocks.read,
  getAssetDownloadApi: mocks.download,
}));
vi.mock('#/api/platform/models', () => ({
  getSystemModelsApi: mocks.inventory,
  createSystemModelApi: mocks.create,
}));
const trained = {
  sourceAppKey: 'lora-training',
  type: 'model',
  generationCategory: 'lora',
  saved: true,
  status: 'available',
  version: 1,
  projectId: 'project',
  id: 'id',
} as PlatformAsset;
describe('training asset handoff', () => {
  it('offers only saved completed training outputs', () => {
    expect(isTrainedLora(trained)).toBe(true);
    for (const change of [
      { sourceAppKey: 'upload' },
      { saved: false },
      { status: 'failed' as const },
      { generationCategory: undefined },
    ])
      expect(isTrainedLora({ ...trained, ...change })).toBe(false);
  });
  it('rejects stale records before any transfer', async () => {
    mocks.read.mockResolvedValueOnce({ ...trained, version: 2 });
    await expect(importTrainingModel(trained)).rejects.toThrow('资产已变化');
    expect(mocks.inventory).not.toHaveBeenCalled();
    expect(mocks.download).not.toHaveBeenCalled();
  });
  it('does not fetch weights if storage is unavailable', async () => {
    mocks.read.mockResolvedValueOnce(trained);
    mocks.inventory.mockResolvedValueOnce({ storageConfigured: false });
    await expect(importTrainingModel(trained)).rejects.toThrow(
      '模型库尚未配置',
    );
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
describe('asset detail and launcher', () => {
  it('leaves dedicated previews to their component and skips unsupported downloads', () => {
    for (const type of ['image', 'model3d', 'text'] as const)
      expect(assetDetailMode({ type })).toBe('component');
    expect(assetDetailMode(trained)).toBe('download');
    expect(
      assetDetailMode({ type: 'document', mimeType: 'application/zip' }),
    ).toBe('download');
    for (const mimeType of [
      'application/pdf',
      'text/plain',
      'application/json',
      'audio/mpeg',
      'video/mp4',
    ])
      expect(assetDetailMode({ type: 'document', mimeType })).toBe('preview');
  });
  it('keeps the bottom right target clear after a drag or resize', () => {
    for (const width of [390, 768, 1024, 1440]) {
      const vp = { width, height: 844 };
      for (const p of [undefined, { x: 1460, y: 900 }])
        expect(assistantLauncherPosition(vp, p).y + 56).toBeLessThan(764);
      expect(assistantLauncherPosition(vp, { x: 46, y: 740 })).toEqual({
        x: 46,
        y: 740,
      });
    }
  });
});
