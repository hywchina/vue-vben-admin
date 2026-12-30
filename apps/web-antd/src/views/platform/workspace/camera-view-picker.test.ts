import type { CapabilityField } from '#/modules/platform/types';

import { describe, expect, it } from 'vitest';

import {
  cameraCountField,
  cameraFormFields,
  cameraSelectionSummary,
  cameraViewDescription,
  restoreCameraViews,
  setCameraViewParameters,
} from '#/modules/platform/camera-views';

const views = [
  { id: 'view0', enabled: true, horizontal: 45, vertical: 0, zoom: 5 },
  { id: 'view1', enabled: false, horizontal: 0, vertical: 0, zoom: 5 },
];
describe('camera selection state', () => {
  it('prioritizes the camera, hides only preview text and preserves the negative prompt and raw fields', () => {
    const fields = [
      'optionalLora',
      'auto_n60_text_f92cbcab',
      'auto_n68_text_e6e9a2a3',
      'cameraViews',
      'generationCount',
    ].map((key) => ({ key, label: 'original' })) as CapabilityField[];
    const visible = cameraFormFields('camera-control-multi', fields);
    expect(visible.map((field) => field.key)).toEqual([
      'cameraViews',
      'optionalLora',
      'auto_n68_text_e6e9a2a3',
      'generationCount',
    ]);
    expect(visible[2]?.label).toBe('反向提示词');
    expect(fields[2]?.label).toBe('original');
    expect(fields).toHaveLength(5);
    expect(cameraFormFields('camera-control-single', fields)).toBe(fields);
  });
  it('counts selected views, independently of requested extra images', () => {
    expect(cameraSelectionSummary(views)).toBe(
      '已选择 1 个视角，将分别生成对应的镜头效果',
    );
    expect(cameraSelectionSummary([])).toBe('请至少选择一个视角');
  });
  it('adds missing slots without overriding a saved adjustment or turning views on', () => {
    const saved = [
      { ...views[0], horizontal: 35, vertical: 12, zoom: 4.5 },
      views[1],
    ];
    const poles = [90, -90].map((vertical, i) => ({
      ...views[1],
      id: `view${8 + i}`,
      vertical,
    }));
    const fields = [
      { key: 'cameraViews', defaultValue: [...views, ...poles] },
    ] as CapabilityField[];
    expect(restoreCameraViews(fields, { cameraViews: saved })).toEqual([
      ...saved,
      ...poles,
    ]);
    expect(
      restoreCameraViews(fields, { cameraViews: saved }).map((view) =>
        cameraViewDescription(view),
      ),
    ).toEqual([
      '右前方视角 35° / 12° / 中景 4.5',
      '正面视角 / 平视 / 中景',
      '顶视图 / 垂直向下 / 中景',
      '底视图 / 垂直向上 / 中景',
    ]);
  });
  it('resets quantity on selection changes and preserves it on angle edits', () => {
    const values: Record<string, unknown> = {
      cameraViews: views,
      generationCount: 8,
    };
    setCameraViewParameters(values, [
      { ...views[0], horizontal: 90 },
      views[1],
    ]);
    expect(values.generationCount).toBe(8);
    setCameraViewParameters(
      values,
      views.map((view) => ({ ...view, enabled: true })),
    );
    expect(values.generationCount).toBe(2);
    expect(
      cameraCountField({ key: 'generationCount' } as CapabilityField, values)
        .min,
    ).toBe(2);
  });
  it('restores an old draft with edited camera controls and limits its selected views to its old output count', () => {
    const fields = [
      { key: 'cameraViews', defaultValue: views },
      {
        key: 'angle',
        uiControl: 'camera-horizontal',
        uiGroup: '镜头 1',
        defaultValue: 45,
      },
      {
        key: 'vertical',
        uiControl: 'camera-vertical',
        uiGroup: '镜头 1',
        defaultValue: 0,
      },
      {
        key: 'zoom',
        uiControl: 'camera-zoom',
        uiGroup: '镜头 1',
        defaultValue: 5,
      },
    ] as CapabilityField[];
    // Camera descriptor lookup also examines other fields' uiControl.
    fields[0] = { ...fields[0], uiControl: 'default' } as CapabilityField;
    expect(
      restoreCameraViews(fields, {
        angle: 180,
        vertical: 60,
        zoom: 8,
        generationCount: 1,
      }),
    ).toEqual([
      { ...views[0], horizontal: 180, vertical: 60, zoom: 8 },
      views[1],
    ]);
  });
  it('keeps a saved empty selection so refresh never silently restores defaults', () => {
    const empty = views.map((view) => ({ ...view, enabled: false }));
    expect(restoreCameraViews([], { cameraViews: empty })).toEqual(empty);
  });
});
