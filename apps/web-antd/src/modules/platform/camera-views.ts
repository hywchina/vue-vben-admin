import type { CapabilityField } from './types';

import {
  cameraViewDescriptors,
  distanceCameraPreset,
  horizontalCameraPreset,
  verticalCameraPreset,
} from './camera-angles';

export interface CameraView {
  enabled: boolean;
  horizontal: number;
  id: string;
  vertical: number;
  zoom: number;
}
export const cameraViewsKey = 'cameraViews';

// The published multi-camera workflow exports a preview widget as editable text.
// Preserve original fields for draft restoration and execution, only project the UI.
export function isCameraPreviewText(appKey: string | undefined, key: string) {
  return appKey === 'camera-control-multi' && key === 'auto_n60_text_f92cbcab';
}

export function cameraFormFields(
  appKey: string | undefined,
  fields: CapabilityField[],
) {
  if (appKey !== 'camera-control-multi') return fields;
  const visible = fields
    .filter(({ key }) => !isCameraPreviewText(appKey, key))
    .map((field) =>
      field.key === 'auto_n68_text_e6e9a2a3'
        ? { ...field, label: '反向提示词' }
        : field,
    );
  return [
    ...visible.filter((field) => field.key === cameraViewsKey),
    ...visible.filter((field) => field.key !== cameraViewsKey),
  ];
}

export function cameraSelectionSummary(value: unknown) {
  const count = cameraViewValues(value).filter((view) => view.enabled).length;
  return count
    ? `已选择 ${count} 个视角，将分别生成对应的镜头效果`
    : '请至少选择一个视角';
}

export function cameraViewValues(value: unknown): CameraView[] {
  return Array.isArray(value)
    ? value.filter((item): item is CameraView =>
        Boolean(
          item &&
          typeof item.id === 'string' &&
          typeof item.enabled === 'boolean' &&
          typeof item.horizontal === 'number' &&
          typeof item.vertical === 'number' &&
          typeof item.zoom === 'number',
        ),
      )
    : [];
}

export function cameraViewLabel(view: CameraView) {
  const { horizontal, vertical } = view;
  if (Math.abs(vertical) === 90) {
    const label = vertical === 90 ? '顶视图' : '底视图';
    return horizontal === 0 ? label : `${label} ${horizontal}°`;
  }
  const preset = horizontalCameraPreset(horizontal);
  return horizontal === preset.value
    ? preset.label
    : `${preset.label} ${horizontal}°`;
}

export function cameraViewDetails(view: CameraView) {
  const { vertical, zoom } = view;
  const pitch = verticalCameraPreset(vertical);
  const distance = distanceCameraPreset(zoom);
  let verticalLabel = vertical === pitch.value ? pitch.label : `${vertical}°`;
  if (vertical === 90) verticalLabel = '垂直向下';
  if (vertical === -90) verticalLabel = '垂直向上';
  return {
    horizontalLabel: cameraViewLabel(view),
    verticalLabel,
    distanceLabel: [1, 5, 8].includes(zoom)
      ? distance.label
      : `${distance.label} ${zoom}`,
  };
}

export function cameraViewDescription(view: CameraView) {
  const { horizontalLabel, verticalLabel, distanceLabel } =
    cameraViewDetails(view);
  return `${horizontalLabel} / ${verticalLabel} / ${distanceLabel}`;
}

export function restoreCameraViews(
  fields: CapabilityField[],
  values: Record<string, unknown>,
) {
  const defaults = cameraViewValues(
    fields.find(({ key }) => key === cameraViewsKey)?.defaultValue,
  );
  if (values[cameraViewsKey] !== undefined) {
    const saved = cameraViewValues(values[cameraViewsKey]);
    // Existing drafts retain their exact order and selection, including an empty selection.
    return [
      ...saved,
      ...defaults
        .filter((v) => !saved.some(({ id }) => id === v.id))
        .map((v) => ({ ...v, enabled: false })),
    ];
  }
  const legacy = cameraViewDescriptors(fields, values);
  const count = values.generationCount;
  return defaults.map((view, index) => {
    const oldView = legacy[index];
    return oldView
      ? {
          ...view,
          enabled: typeof count !== 'number' || index < count,
          horizontal: oldView.horizontal,
          vertical: verticalCameraPreset(oldView.vertical).value,
          zoom:
            distanceCameraPreset(oldView.zoom).value === 4
              ? 5
              : distanceCameraPreset(oldView.zoom).value,
        }
      : { ...view };
  });
}

export function setCameraViewParameters(
  values: Record<string, unknown>,
  next: unknown,
) {
  const previous = cameraViewValues(values[cameraViewsKey])
    .filter(({ enabled }) => enabled)
    .map(({ id }) => id);
  const selected = cameraViewValues(next)
    .filter(({ enabled }) => enabled)
    .map(({ id }) => id);
  values[cameraViewsKey] = next;
  if (previous.join(',') !== selected.join(','))
    values.generationCount = Math.max(1, selected.length);
}

export function cameraCountField(
  field: CapabilityField,
  values: Record<string, unknown>,
) {
  return field.key === 'generationCount' && values[cameraViewsKey] !== undefined
    ? {
        ...field,
        min: Math.max(
          1,
          cameraViewValues(values[cameraViewsKey]).filter(
            ({ enabled }) => enabled,
          ).length,
        ),
      }
    : field;
}
