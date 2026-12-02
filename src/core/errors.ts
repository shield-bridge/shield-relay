/** Is there an error with this ID ending in a list of errors from a node or octez.js? */
export function hasError(errors: unknown, idEnding: string): boolean {
  return (
    Array.isArray(errors) &&
    errors.some((e: { id?: unknown } | null) => typeof e?.id === 'string' && e.id.endsWith(idEnding))
  );
}
