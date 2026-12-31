// @vitest-environment node
import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { WORKFLOW_CATALOG } from '../../workflows/catalog';
import { expandReferenceWorkflow } from '../../workflows/reference-image-edit';
import { materializeWorkflow } from '../../workflows/schema';
import { referencePromptParameters } from './reference-prompt';

const multi = 'multi-image-edit';

describe('multi-image prompt at execution', () => {
  it.each([
    ['single-image-edit', 1],
    ['image-edit-kv', 2],
    ['camera-control-multi', 3],
    ['inpaint-reference', 3],
    [multi, 2],
    [multi, 6],
  ] as const)('leaves %s with %i inputs untouched', (key, count) => {
    const original = { prompt: '图3作为地板' };
    expect(referencePromptParameters(key, count, original)).toBe(original);
  });
  it.each([3, 4, 5])(
    'changes just the materialized text for %i images',
    async (count) => {
      const entry = WORKFLOW_CATALOG.find((e) => e.application.key === multi);
      if (!entry) throw new Error('Missing multi-image workflow');
      const graph = JSON.parse(
        await readFile(
          new URL(
            `../../../../workflows/comfyui/${entry.fileName}`,
            import.meta.url,
          ),
          'utf8',
        ),
      );
      const schema = entry.version.parameterSchema;
      const { apiJson, parameterSchema } =
        count === 3
          ? { apiJson: graph, parameterSchema: schema }
          : expandReferenceWorkflow(graph, schema, count);
      const original = Object.freeze({
        prompt: '图2用作座椅，图3作为地板',
        seed: 123,
        steps: 4,
      });
      const before = materializeWorkflow(apiJson, parameterSchema, original);
      const adjusted = referencePromptParameters(multi, count, original);
      const after = materializeWorkflow(apiJson, parameterSchema, adjusted);
      expect(after['27']?.inputs.value).toContain('image 3 to the floor');
      expect(String(adjusted.prompt).startsWith(original.prompt)).toBe(true);
      expect(referencePromptParameters(multi, count, adjusted)).toBe(adjusted);
      expect(after).toEqual({
        ...before,
        '27': {
          ...before['27'],
          inputs: { ...before['27']?.inputs, value: adjusted.prompt },
        },
      });
    },
  );
  it('follows the stated image roles in any order without inventing a color', () => {
    const output = referencePromptParameters(multi, 5, {
      prompt: '图 2 用作头枕花纹，图5作为地板，图3是座椅皮革，图4是墙板',
    }).prompt;
    expect(output).toContain('fabric of image 2');
    expect(output).toContain('image 5 to the floor');
    expect(output).toContain('grained leather from image 3');
    expect(output).not.toMatch(/navy|blue|orange|floral/iu);
  });
  it.each([
    '图3作为头枕图案，仅限第一排',
    'Only change the headrests using image 3',
    '图2和图3组合为头枕花纹',
    '图5作为头枕花纹',
    '图3作为头枕的造型',
    '图3用作墙面，地板不变',
  ])('does not force a repeating cover for %s', (prompt) => {
    expect(
      referencePromptParameters(multi, 3, { prompt }).prompt,
    ).not.toContain('Every single headrest');
  });
  it.each(['', '  ', '林'.repeat(5998), undefined])(
    'never truncates or overflows the original prompt',
    (prompt) => {
      const input = { prompt };
      expect(referencePromptParameters(multi, 5, input)).toBe(input);
    },
  );
});

it('avoids inserting train seats into a material study', () => {
  const p = referencePromptParameters(multi, 3, {
    prompt: '图2作为墙面，图3作为地板',
  }).prompt;
  expect(p).toContain('image 3 to the floor');
  expect(p).not.toMatch(/seat|aisle|headrest/iu);
});
it.each(['图2作为底图，图3作为地板', '改变视角，替换图2的座椅'])(
  'keeps an explicit camera or base change intact',
  (prompt) => {
    const p = { prompt };
    expect(referencePromptParameters(multi, 3, p)).toBe(p);
  },
);
it('does not give a single material incompatible exclusive roles', () => {
  const p = referencePromptParameters(multi, 3, {
    prompt: '图2用于座椅，图3同时作为头枕花纹和地板',
  }).prompt;
  expect(p).not.toContain('to the floor only');
  expect(p).not.toContain('Every single headrest');
});

it('understands keeping the base scene unchanged while editing materials', () => {
  const prompt = '保持图1车厢不变，图3做头枕图案';
  expect(referencePromptParameters(multi, 3, { prompt }).prompt).toContain(
    'fabric of image 3',
  );
});
