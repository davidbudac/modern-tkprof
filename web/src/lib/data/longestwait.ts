import type { StmtWait } from './derive'

/**
 * The longest single non-idle wait among a statement's listed wait events (each carries its own longest wait and its line), or null
 * when none has a line to go to. The list holds the statement's top events by total time, so this is the longest among those.
 */
export function longestWait(waits: readonly StmtWait[]): StmtWait | null {
  let best: StmtWait | null = null
  for (const w of waits) {
    if (w.role === 'idle' || w.maxLine <= 0 || w.maxUs <= 0) continue
    if (!best || w.maxUs > best.maxUs) best = w
  }
  return best
}
