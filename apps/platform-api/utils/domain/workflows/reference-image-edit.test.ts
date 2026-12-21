// @vitest-environment node
import { readFile } from 'node:fs/promises';

import { expect, it } from 'vitest';

import { WORKFLOW_CATALOG } from './catalog';
import { expandReferenceWorkflow } from './reference-image-edit';
import { parseApiWorkflow } from './schema';

it.each([4, 5])(
  'chains %i separate image uploads through both Flux conditioning paths',
  async (count) => {
    const entry = WORKFLOW_CATALOG.find(
      (e) => e.application.key === 'multi-image-edit',
    );
    if (!entry) throw new Error('Missing Flux workflow');
    const graph = parseApiWorkflow(
      JSON.parse(
        await readFile(
          new URL(
            `../../../workflows/comfyui/${entry.fileName}`,
            import.meta.url,
          ),
          'utf8',
        ),
      ),
    );
    const schema = entry.version.parameterSchema;
    const original = structuredClone(graph);
    const { apiJson, parameterSchema } = expandReferenceWorkflow(
      graph,
      schema,
      count,
    );
    expect(graph).toEqual(original);
    expect(
      parameterSchema.filter((field) => field.assetIndex !== undefined),
    ).toHaveLength(count);
    for (let i = 4; i <= count; i++) {
      const id = (key: number) => String(i * 100 + key);
      expect(
        parameterSchema.find((f) => f.assetIndex === i - 1)?.targets[0],
      ).toMatchObject({ nodeId: id(32), transport: 'upload' });
      expect(apiJson[id(31)]?.inputs).toMatchObject({
        image: [id(32), 0],
        mask: [id(32), 1],
        scale_to_length: 640,
      });
      expect(apiJson[id(28)]?.inputs.pixels).toEqual([id(31), 0]);
      for (const [side, key] of [
        ['positive', 29],
        ['negative', 30],
      ] as const) {
        expect(apiJson[id(key)]?.inputs).toMatchObject({
          latent: [id(28), 0],
          conditioning: [String(i === 4 ? key : 400 + key), 0],
        });
        expect(apiJson['2']?.inputs[side]).toEqual([
          String(count * 100 + key),
          0,
        ]);
      }
    }
    delete graph['31'];
    expect(() => expandReferenceWorkflow(graph, schema, count)).toThrow(
      '不支持扩展',
    );
  },
);
