/**
 * Evaluate a Parameter Mapping transform expression the same way DataMapper does:
 * `new Function(...contextKeys, `return ${expression}`)(...contextValues)`.
 */

export type TransformExpressionContext = {
  value: unknown;
  lastPositive?: number;
  Math?: Math;
  Date?: DateConstructor;
  Number?: NumberConstructor;
  String?: StringConstructor;
  Boolean?: BooleanConstructor;
};

export type TransformExpressionResult =
  | { ok: true; result: unknown }
  | { ok: false; error: string };

const DEFAULT_CONTEXT_LIBS = {
  Math,
  Date,
  Number,
  String,
  Boolean,
} as const;

/** Parse a sample input typed in the Test Formula field. */
export function parseTransformSampleInput(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed === 'null') return null;
  if (trimmed === 'undefined') return undefined;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  const asNumber = Number(trimmed);
  if (trimmed !== '' && Number.isFinite(asNumber)) return asNumber;
  return trimmed;
}

export function evaluateTransformExpression(
  expression: string,
  context: TransformExpressionContext
): TransformExpressionResult {
  const expr = expression?.trim() ?? '';
  if (!expr) {
    return { ok: false, error: 'Expression is empty.' };
  }

  const fullContext: Record<string, unknown> = {
    ...DEFAULT_CONTEXT_LIBS,
    ...context,
    value: context.value,
    lastPositive: context.lastPositive,
  };

  try {
    const keys = Object.keys(fullContext);
    const values = keys.map((k) => fullContext[k]);
    // Same pattern as electron/services/dataMapper.ts
    // eslint-disable-next-line no-new-func
    // Match electron/services/dataMapper.ts: return <expression>
    const fn = new Function(...keys, `return ${expr}`);
    const result = fn(...values);
    return { ok: true, result };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message || 'Expression failed.' };
  }
}
