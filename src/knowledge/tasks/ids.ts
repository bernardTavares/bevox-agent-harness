/**
 * The ids a model may name in its answer: the ones it was given, and no
 * other. An id it writes is looked up among them without regard to case or
 * to spaces around it, and what the task keeps is the id as it was given.
 */

/** The ids given to the model, ready to be looked up. */
export function givenIds(ids: Iterable<string>): Map<string, string> {
  const given = new Map<string, string>();
  for (const id of ids) given.set(id.toLowerCase(), id);
  return given;
}

/** The given id the model meant, or nothing when it named one it was not given. */
export function resolveGivenId(given: Map<string, string>, written: string): string | undefined {
  return given.get(written.trim().toLowerCase());
}
