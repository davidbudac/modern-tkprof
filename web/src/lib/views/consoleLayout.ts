import { createContext, useContext } from 'react'
import type { ComponentRow } from '../data/derive'
import { responseUs } from '../data/response'
import type { StmtStats } from '../data/types'

/**
 * The Overview's layout. `false` (the default, the CLI's web UI): the masthead, the response-time figure over the page's plot
 * column, the statements' ledger. `true` (the desktop's Expert Console): a compact metadata strip, then the response ledger and
 * the top SQL side by side, the unaccounted residual on its own line. Both show the same data and keep every link and control.
 */
export const ConsoleLayoutContext = createContext(false)

/** The layout the Overview draws: its own prop if given, else the nearest `ConsoleLayoutContext` provider's value. */
export function useConsoleLayout(prop?: boolean): boolean {
  const ctx = useContext(ConsoleLayoutContext)
  return prop ?? ctx
}

/** The response ledger of the console: the `n` largest components, the rest folded, the unaccounted residual apart. */
export interface ResponseLedger {
  top: ComponentRow[]
  rest: ComponentRow[]
  restUs: number
  restCount: number
  residual: ComponentRow | null
}

export function responseLedger(rows: readonly ComponentRow[], n: number): ResponseLedger {
  const main = rows.filter((r) => r.kind !== 'unaccounted' && r.us > 0)
  const rest = main.slice(n)
  return {
    top: main.slice(0, n),
    rest,
    restUs: rest.reduce((a, r) => a + r.us, 0),
    restCount: rest.reduce((a, r) => a + r.count, 0),
    residual: rows.find((r) => r.kind === 'unaccounted') ?? null,
  }
}

/** The share of `totalUs` in the `k` statements with the most response time (`stmts` sorted largest first); null without a base. */
export function topShare(stmts: readonly Pick<StmtStats, 'elapsed' | 'idleUs'>[], totalUs: number, k: number): { k: number; us: number; share: number } | null {
  if (totalUs <= 0 || stmts.length === 0) return null
  const top = stmts.slice(0, k)
  const us = top.reduce((a, s) => a + responseUs(s), 0)
  return { k: top.length, us, share: us / totalUs }
}
