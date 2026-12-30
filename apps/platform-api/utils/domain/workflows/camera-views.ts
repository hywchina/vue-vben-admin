import { z } from 'zod';

import { parseApiWorkflow } from './schema';

export const cameraViewsKey = 'cameraViews';
const directions = [0, 45, 90, 135, 180, 225, 270, 315];
const viewSchema = z
  .object({
    enabled: z.boolean(),
    horizontal: z.number().int().min(0).max(359),
    id: z.string().regex(/^view[0-9]$/),
    vertical: z.number().int().min(-90).max(90),
    zoom: z
      .number()
      .min(0)
      .max(10)
      .refine((n) => Number.isInteger(n * 10)),
  })
  .strict();
export type CameraView = z.infer<typeof viewSchema>;

export function parseCameraViews(value: unknown, allowEmpty = false) {
  const result = viewSchema.array().min(1).max(10).safeParse(value);
  if (!result.success)
    throw new Error('视角配置无效，请重新选择方向、俯仰和景别');
  const views = result.data;
  if (new Set(views.map(({ id }) => id)).size !== views.length)
    throw new Error('视角编号不能重复');
  const selected = views.filter(({ enabled }) => enabled);
  if (selected.length > 8) throw new Error('最多可选 8 个视角');
  if (!allowEmpty && selected.length === 0)
    throw new Error('请至少选择一个视角');
  const combinations = selected.map(
    ({ horizontal, vertical, zoom }) => `${horizontal}/${vertical}/${zoom}`,
  );
  if (new Set(combinations).size !== combinations.length)
    throw new Error('已选视角的方向、俯仰和景别不能完全相同');
  return views;
}

export function cameraViewsField(appKey: string, apiJson: unknown) {
  if (appKey !== 'camera-control-multi') return;
  const graph = parseApiWorkflow(apiJson);
  const list = Object.values(graph).find(
    (node) => node.class_type === 'easy promptList',
  );
  const nodes = Object.entries(list?.inputs ?? {})
    .filter(([key]) => /^prompt_\d+$/.test(key))
    .toSorted(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .flatMap(([, link]) => {
      const node = Array.isArray(link) ? graph[String(link[0])] : undefined;
      return node?.class_type === 'QwenMultiangleCameraNode' ? [node] : [];
    });
  const configured: CameraView[] = nodes.slice(0, 8).map((node, index) => {
    let zoom = 5;
    if (Number(node.inputs.zoom) < 2) zoom = 1;
    if (Number(node.inputs.zoom) >= 6) zoom = 8;
    const vertical = Number(node.inputs.vertical_angle);
    const verticalPreset =
      [-30, 0, 30, 60].find((angle) => vertical < angle + 15) ?? 60;
    return {
      enabled: true,
      horizontal:
        (((Math.round(Number(node.inputs.horizontal_angle) / 45) * 45) % 360) +
          360) %
        360,
      id: `view${index}`,
      vertical: verticalPreset,
      zoom,
    };
  });
  for (const horizontal of directions) {
    if (configured.length >= 8) break;
    if (!configured.some((view) => view.horizontal === horizontal))
      configured.push({
        enabled: false,
        horizontal,
        id: `view${configured.length}`,
        vertical: 0,
        zoom: 5,
      });
  }
  configured.push(
    { enabled: false, horizontal: 0, id: 'view8', vertical: 90, zoom: 5 },
    { enabled: false, horizontal: 0, id: 'view9', vertical: -90, zoom: 5 },
  );
  return {
    acceptedKinds: [],
    advanced: false,
    defaultLabel: '视角选择',
    defaultValue: configured,
    integer: false,
    key: cameraViewsKey,
    label: '视角选择',
    options: [],
    required: false,
    type: 'json' as const,
    uiControl: 'default' as const,
  };
}

function pitchAnchor(v: number) {
  if (v < -15) return 'low-angle shot';
  if (v < 15) return 'eye-level shot';
  return v < 45 ? 'elevated shot' : 'high-angle shot';
}

function yawDescription(h: number) {
  if (h === 0) return 'directly in front';
  if (h === 180) return 'directly behind';
  return `${Math.min(h, 360 - h)} degrees from the front towards the ${h < 180 ? 'right' : 'left'}`;
}

// The camera LoRA needs a learned anchor. Feed the actual pose straight to
// the text encoder as well: the upstream camera widget quantizes its inputs.
export function cameraViewPrompt(view: CameraView, designMode?: string) {
  const { horizontal: h, vertical: v, zoom } = view;
  const horizontal = [
    'front view',
    'front-right quarter view',
    'right side view',
    'back-right quarter view',
    'back view',
    'back-left quarter view',
    'left side view',
    'front-left quarter view',
  ][Math.round(h / 45) % 8];
  const vertical = pitchAnchor(v);
  let distance = 'medium shot';
  if (zoom < 2) distance = 'wide shot';
  if (zoom >= 6) distance = 'close-up';
  const trigger = `<sks> ${horizontal} ${vertical} ${distance}`;
  if (
    directions.includes(h) &&
    [-30, 0, 30, 60].includes(v) &&
    [1, 5, 8].includes(zoom)
  )
    return trigger;
  const pose = `Azimuth ${h} degrees, elevation ${v} degrees, zoom ${zoom}/10.`;
  if (designMode === 'cabin' && Math.abs(v) === 90) {
    if (v === 90)
      return `<sks> top view high-angle shot ${distance}\nOrthographic floor plan photo from directly OVERHEAD, vertically down onto the seat cushions and the strip of aisle floor between them. Parallel edges, no vanishing point, aisle runs from top to bottom with constant width. ${pose}`;
    return `<sks> bottom view ${distance}\n相机放在客室过道地面上，镜头垂直朝向正上方，正仰视图。画面中心是天花板，天花板和两侧行李架底面占满整幅画面，灯带在画面中完全平行，垂直贯穿画面。只拍天花板，不出现地板、车门或座椅。 ${pose}`;
  }
  if (v === 90)
    return `${trigger}\nTOP VIEW. Camera directly overhead, looking vertically DOWN at the subject, perpendicular to the floor. Show the upper surfaces in a flat plan view. No horizon, no front elevation. ${pose}`;
  if (v === -90)
    return `<sks> bottom view eye-level shot ${distance}\nLook straight at the UNDERSIDE, as though the object were lying on its back with its base facing the lens. Flat front-on photo of the bottom only. The base fills the frame, no horizon. ${pose}`;
  const yaw = yawDescription(h);
  const pitch =
    v === 0
      ? 'at eye level'
      : `${Math.abs(v)} degrees ${v > 0 ? 'above, looking down' : 'below, looking up'}`;
  return `${trigger}\n${pose} Place the camera ${yaw}, ${pitch}. Frame at zoom ${zoom} on a scale from 0 (widest) to 10 (closest).`;
}
