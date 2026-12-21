import type { Connection } from './model'

/**
 * A connection somebody asked to add from elsewhere (a remote file pasted on the open screen that no connection reaches): the
 * Connections page opens its "add an ssh host" form with these fields filled in, once. Nothing is saved until the form is.
 */
let pending: Partial<Connection> | null = null

export function proposeConnection(draft: Partial<Connection>): void {
  pending = draft
}

/** The proposal, left in place: a state initializer may run twice (StrictMode); the page clears it once it has shown it (`clearConnectionDraft`). */
export function peekConnectionDraft(): Partial<Connection> | null {
  return pending
}

export function clearConnectionDraft(): void {
  pending = null
}
