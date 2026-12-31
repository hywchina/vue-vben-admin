const guidance = 'Reference placement rules:';

// A reference number only belongs to a part when the user links the two.
// Ambiguous clauses are left to the original instruction.
function assignedImage(text: string, part: RegExp, count: number) {
  const ids = new Set<number>();
  for (const clause of text.split(/[，,。；;\n.!?]/u)) {
    if (!part.test(clause)) continue;
    const refs = [
      ...clause.matchAll(/(?:图(?:片)?|\bimage|\bfigure)\s*#?\s*(\d+)/giu),
    ];
    if (refs.length !== 1) return;
    const id = Number(refs[0]?.[1]);
    if (!Number.isInteger(id) || id < 2 || id > count) return;
    ids.add(id);
  }
  if (ids.size === 1) return [...ids][0];
}

/** Enrich the execution copy only. Preserve the exact user text for drafts and history. */
export function referencePromptParameters(
  appKey: string,
  count: number,
  parameters: Record<string, unknown>,
) {
  const text = parameters.prompt;
  if (
    appKey !== 'multi-image-edit' ||
    !Number.isInteger(count) ||
    count < 3 ||
    count > 5 ||
    typeof text !== 'string' ||
    !text.trim() ||
    text.includes(guidance)
  )
    return parameters;

  // Do not countermand an explicit change to the camera or base image.
  if (
    /改变视角|切换视角|换个角度|俯视|仰视|鸟瞰|图\s*[2-5]\s*(?:作|为|当|做)(?:为)?(?:底图|基础)|(?:change|rotate) (?:the )?(?:view|camera)/iu.test(
      text,
    )
  )
    return parameters;
  const rules = [
    'Preserve the perspective, framing and unchanged structures of image 1. Follow the requested changes and any exceptions exactly. Use each reference on its assigned surface only.',
  ];
  const limited =
    /不(?:要|得|用|必|需|改|加|铺|做|使|覆盖|允许|能|贴|替换)|无须|无需|禁止|仅|只|局部|部分|第[0-9一二三四五六七八九十]+排|前排|后排|左侧|右侧|除外|除了|不同|交替|\b(?:only|except|without|no|not|different|alternate|some|first row|front row|back row|left side|right side)\b/iu.test(
      text,
    );
  if (!limited) {
    const floor = assignedImage(text, /地板|地面|\bfloor(?:ing)?\b/iu, count);
    const leather = assignedImage(
      text,
      /座椅(?:的)?(?:皮革|皮面|真皮)|\bleather\b.*\b(?:seats?|upholstery)\b/iu,
      count,
    );
    const upholstery =
      leather ??
      assignedImage(
        text,
        /座椅(?:的)?(?:面料|蒙皮|包覆)|\bupholstery\b/iu,
        count,
      );
    const headrest = assignedImage(
      text,
      /(?:头枕|头靠).{0,12}(?:花纹|图案|纹样|纹理|面料|套)|(?:花纹|图案|纹样|纹理|面料|pattern|fabric|cover).{0,32}(?:头枕|头靠|headrests?)|headrests?.{0,24}(?:pattern|fabric|cover)/iu,
      count,
    );
    if (/双人座|双联座|\bpaired seats\b/iu.test(text)) {
      rules.push(
        'Repeat the same paired seats in the specified arrangement. Each pair has two separate sculpted seat cushions, two matching backrests with side bolsters, two headrests and correctly aligned armrests.',
      );
    }
    if (upholstery && upholstery !== floor && upholstery !== headrest)
      rules.push(
        `Every seat cushion and backrest is upholstered in the same ${leather ? 'supple grained leather' : 'upholstery'} from image ${upholstery}. Match its original color, soft padded contours and fine texture consistently across all seats.`,
      );
    if (headrest && headrest !== floor && headrest !== upholstery)
      rules.push(
        `Every single headrest, including the nearest left and right seats, has an identical fitted headrest cover with one complete centered motif matching the fabric of image ${headrest}. The same patterned headrests repeat from foreground to background on both sides. This pattern is restricted to the top headrest panel only.`,
      );
    if (floor && floor !== upholstery && floor !== headrest)
      rules.push(
        `Apply the material of image ${floor} to the floor only${/座椅|头枕|\bseats?\b/iu.test(text) ? ', keeping its texture strictly below the seats' : ''}.`,
      );
  }
  if (rules.length === 1)
    rules.push(
      'Match the specified colors, texture, scale and pattern placement across the requested surfaces with clean boundaries. Preserve all other details.',
    );
  const prompt = `${text}\n\n${guidance} ${rules.join(' ')}`;
  return prompt.length <= 6000 ? { ...parameters, prompt } : parameters;
}
