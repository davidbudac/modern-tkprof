import type { ID } from './types'

/**
 * The plan dumps a statement's inspector shows: all of them, or (a narrowed selection) those of the scoped statistics. A dump a
 * link asked for by id (the object map's "Row flow", which reads every dump whatever the window and the event filter) is shown
 * too, so the link never leads to nothing.
 */
export function plansShown<P extends { id: ID }>(all: readonly P[], inScope: readonly ID[] | null, asked: ID | null): P[] {
  if (!inScope) return [...all]
  const keep = new Set(inScope)
  if (asked !== null) keep.add(asked)
  return all.filter((p) => keep.has(p.id))
}

/** The asked dump is shown although the narrowed selection has no part of it. */
export function askedOutside(inScope: readonly ID[] | null, asked: ID | null): boolean {
  return asked !== null && inScope !== null && !inScope.includes(asked)
}

/**
 * The index of the picked dump in `dumps`: by its id, so a list that changes under it (the scoped statistics arriving) keeps
 * showing the same dump; the latest when none is picked or the picked one is no longer listed.
 */
export function dumpIndex(dumps: readonly { id: ID }[], picked: ID | null): number {
  const i = picked === null ? -1 : dumps.findIndex((d) => d.id === picked)
  return i >= 0 ? i : dumps.length - 1
}
