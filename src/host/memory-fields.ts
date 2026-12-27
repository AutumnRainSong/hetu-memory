import { safeContext } from './guard.ts';

// These fields are rendered beside recalled text. They must never carry free-form instructions.
const id = (x: unknown) =>
  typeof x === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,127}$/u.test(x) && safeContext(x);
const instant = (x: unknown) =>
  typeof x === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(x) &&
  Number.isFinite(Date.parse(x));

export function validFields(p: unknown, at: unknown, summary: unknown) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  const meta = p as Record<string, unknown>;
  return (
    instant(at) &&
    instant(meta.generated_at) &&
    id(meta.agent_id) &&
    Object.keys(meta).length === 8 &&
    ['hot-path', 'session-digest', 'reflection'].includes(meta.origin as string) &&
    ['rule', 'model-assisted', 'user-confirmed'].includes(meta.method as string) &&
    typeof meta.confidence === 'number' &&
    meta.confidence >= 0 &&
    meta.confidence <= 1 &&
    id(meta.producer_version) &&
    (meta.model_id === null || id(meta.model_id)) &&
    Array.isArray(meta.source_refs) &&
    meta.source_refs.every(id) &&
    (summary === null ||
      (typeof summary === 'string' && summary.length <= 4096 && safeContext(summary)))
  );
}

export function checkFields(row: Record<string, unknown>) {
  let provenance;
  try {
    provenance = JSON.parse(String(row.provenance));
  } catch {
    throw Error('INVALID_METADATA');
  }
  if (!validFields(provenance, row.ingested_at, row.stub_summary)) throw Error('INVALID_METADATA');
}
