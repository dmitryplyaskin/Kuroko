import type { JsonObject, LlmTool } from '@kuroko/contracts/llm';

export const rollDiceDeclaration: LlmTool = {
  name: 'roll_dice',
  description: 'Evaluate custom dice formulas for damage, pools, or conditional rolls. For a supported check against an established target, prefer resolveCheck when available. '
    + 'Pass a nested object or array of expression strings as rolls. Use $attack or ref(["checks",0]) to reuse results within that input, including forward references. '
    + 'Example: {"rolls":{"attack":"2d20kh1 + 5","hit":"$attack >= 15","damage":"if($hit, 2d6! + 3, 0)"}}. '
    + 'Use dN/NdN, arithmetic, comparisons, floor/ceil/round, and max/min. Apply modifiers in order: ro<3 rerolls once or r<3 repeatedly, ! explodes on the maximum face, khK/klK keeps K highest/lowest chains. '
    + 'count(5d10, >=8) counts matching kept chains. countFaces($pool, >=8 and !=10) counts matching accepted faces. face($pool) requires one kept face. Use a pure dice expression for $pool. '
    + 'The and/or operators short-circuit. All leaves run, so use if(test,then,else) to roll only in the chosen branch. '
    + 'Returns rollId, values, and any errors. Failed leaves are null. Use details: true for an immediate trace or pass rollId to getRollDetails later when available. Do not reroll for a preferred result or choose actions for the player.',
  parameters: {
    type: 'object',
    properties: {
      rolls: {
        description: 'Nested object or array of expression strings.',
        oneOf: [{ type: 'object', additionalProperties: true }, { type: 'array', items: {} }],
      },
      purpose: { type: 'string', description: 'Optional brief purpose of the roll.', maxLength: 300 },
      details: { type: 'boolean', description: 'Include the full trace in the response. Defaults to false.' },
    },
    required: ['rolls'],
  },
};

export async function rollDice(args: JsonObject, callId: string, signal: AbortSignal) {
  const { rolls, purpose, details } = args;
  if (rolls === undefined && purpose === undefined && details === undefined) {
    return rollSingleDie(args.sides, callId, signal);
  }
  if (!rolls || typeof rolls !== 'object' || (purpose !== undefined && typeof purpose !== 'string') ||
    (details !== undefined && typeof details !== 'boolean')) {
    return { result: 'Provide rolls as an object or array of expressions, an optional purpose string, and an optional details boolean.', isError: true as const };
  }

  const [{ CryptoDiceProvider }, { compactDiceResult }] = await Promise.all([
    import('./dice/provider.mjs'), import('./dice/result.mjs'),
  ]);
  try {
    const batch = new CryptoDiceProvider().roll(rolls, { signal, purpose });
    const result = { ...batch, rollId: callId };
    return { result, modelResult: compactDiceResult(result), replyResult: details ? result : undefined };
  } catch (error) {
    signal.throwIfAborted();
    return { result: error instanceof TypeError ? error.message : 'The dice roll could not be completed.', isError: true as const };
  }
}

async function rollSingleDie(value: JsonObject[string] | undefined, rollId: string, signal: AbortSignal) {
  const sides = value === undefined ? 6 : value;
  if (typeof sides !== 'number' || !Number.isInteger(sides) || sides < 2 || sides > 1000) {
    return { result: 'Set sides to an integer between 2 and 1000.', isError: true as const };
  }
  const { CryptoDiceProvider } = await import('./dice/provider.mjs');
  const batch = new CryptoDiceProvider().roll({ roll: `d${sides}` }, { signal });
  const { values } = batch;
  const roll = Array.isArray(values) ? undefined : values.roll;
  if (typeof roll !== 'number') return { result: 'The dice roll could not be completed.', isError: true as const };
  return { result: { ...batch, rollId, sides, roll }, modelResult: { rollId, sides, roll } };
}
