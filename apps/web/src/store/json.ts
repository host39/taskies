/** Deep equality of JSON values, ignoring key order (the server stores `jsonb`). */
export function same(first: unknown, second: unknown): boolean {
  if (first === second) return true;
  if (typeof first !== "object" || typeof second !== "object" || first === null || second === null)
    return false;
  if (Array.isArray(first) !== Array.isArray(second)) return false;
  const left = Object.entries(first).filter(([, value]) => value !== undefined);
  const right = new Map(Object.entries(second).filter(([, value]) => value !== undefined));
  return (
    left.length === right.size &&
    left.every(([key, value]) => right.has(key) && same(value, right.get(key)))
  );
}
