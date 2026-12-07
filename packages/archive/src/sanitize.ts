/**
 * Error text that may reach a terminal or CI log (Phase 18 D-15, Phase 19 D-13): errors orglet owns carry counts and names and
 * pass through; a database error is reduced to its SQLSTATE and table, column and constraint names, because pg's message and
 * detail can quote a value.
 */
export function sanitizeError(err: unknown, owned: readonly (abstract new (...args: never[]) => Error)[]): string {
  if (owned.some((C) => err instanceof C)) return (err as Error).message;
  const e = err as { code?: unknown; table?: unknown; column?: unknown; constraint?: unknown; name?: unknown } | null;
  if (typeof e === "object" && e !== null && typeof e.code === "string" && e.code.length === 5) {
    let text = `database error ${e.code}`;
    if (typeof e.table === "string") text += ` on ${e.table}`;
    if (typeof e.column === "string") text += ` column ${e.column}`;
    if (typeof e.constraint === "string") text += ` constraint ${e.constraint}`;
    return text;
  }
  return `unexpected ${typeof e === "object" && e !== null && typeof e.name === "string" ? e.name : "error"}`;
}
