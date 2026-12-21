import { parseApiWorkflow, workflowParameterSchema } from './schema';

export const referenceImageEditKey = 'reference-image-edit';
const referenceWorkflows = [
  'single-image-edit',
  'image-edit-kv',
  // Three to five inputs share the versioned Flux graph.
  'multi-image-edit',
  'multi-image-edit',
  'multi-image-edit',
] as const;

export function referenceImageWorkflow(imageCount: number) {
  return referenceWorkflows[imageCount - 1];
}

export function referenceImageModeKey(appKey: string) {
  return referenceWorkflows.some((key) => key === appKey)
    ? referenceImageEditKey
    : appKey;
}

// The staged draft can hold all five positions before a workflow is selected.
export const referenceImageDraftSlots = new Map(
  referenceWorkflows.map((_, index) => [index, { acceptedKinds: ['image'] }]),
);

// Extend only the built-in three-input Flux graph. Keep its stored version immutable.
export function expandReferenceWorkflow(
  apiJson: unknown,
  parameterSchema: unknown,
  count: number,
) {
  const graph = parseApiWorkflow(structuredClone(apiJson));
  const fields = workflowParameterSchema.array().parse(parameterSchema);
  // A custom binding may already define extra inputs. Leave it to normal
  // parameter validation and materialization instead of modifying its graph.
  if (fields.some((field) => (field.assetIndex ?? 0) > 2))
    return { apiJson: graph, parameterSchema: fields };
  const source = fields.find((f) => f.assetIndex === 2);
  const input = (node: string, key: string) => graph[node]?.inputs[key];
  const connected = (node: string, key: string, id: string) => {
    const link = input(node, key);
    return Array.isArray(link) && link[0] === id && link[1] === 0;
  };
  if (
    count < 4 ||
    count > 5 ||
    !Number.isInteger(count) ||
    source?.targets[0]?.nodeId !== '32' ||
    source.targets[0].transport !== 'upload' ||
    graph['31']?.class_type !== 'LayerUtility: ImageScaleByAspectRatio V2' ||
    graph['32']?.class_type !== 'LoadImage' ||
    graph['28']?.class_type !== 'VAEEncode' ||
    graph['2']?.class_type !== 'CFGGuider' ||
    !connected('2', 'positive', '29') ||
    !connected('2', 'negative', '30') ||
    !connected('31', 'image', '32') ||
    !connected('28', 'pixels', '31') ||
    !['29', '30'].every(
      (id) =>
        graph[id]?.class_type === 'ReferenceLatent' &&
        connected(id, 'latent', '28'),
    )
  ) {
    throw new Error('当前绑定的多图工作流不支持扩展参考图，请使用最多三张图片');
  }
  function requiredNode(key: string) {
    const node = graph[key];
    if (!node) throw new Error(`多图工作流缺少节点 ${key}`);
    return node;
  }
  const guider = requiredNode('2').inputs;
  for (let i = 4; i <= count; i++) {
    const id = (node: string) => String(i * 100 + Number(node));
    for (const key of ['32', '31', '28', '29', '30']) {
      if (graph[id(key)]) throw new Error('扩展参考图节点编号冲突');
      graph[id(key)] = structuredClone(requiredNode(key));
    }
    // Smaller auxiliary latents limit colour spill and token cost at four/five images.
    const scale = requiredNode(id('31')).inputs;
    if (typeof scale.scale_to_length === 'number')
      scale.scale_to_length = Math.min(scale.scale_to_length, 640);
    scale.image = [id('32'), 0];
    scale.mask = [id('32'), 1];
    requiredNode(id('28')).inputs.pixels = [id('31'), 0];
    for (const [side, key] of [
      ['positive', '29'],
      ['negative', '30'],
    ] as const) {
      const node = requiredNode(id(key)).inputs;
      node.latent = [id('28'), 0];
      node.conditioning = guider[side];
      guider[side] = [id(key), 0];
    }
    fields.push({
      ...source,
      assetIndex: i - 1,
      key: `extraReference${i}`,
      label: `图${i}`,
      required: true,
      targets: [{ ...source.targets[0], nodeId: id('32') }],
    });
  }
  return { apiJson: graph, parameterSchema: fields };
}
