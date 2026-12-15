import { useMemo } from 'react'
import { fmtInt, fmtTz, fmtWall, SessionProvider, useStore } from '@lib'
import { useEngine } from './engine'
import { EngineMenu } from './EngineMenu'
import { useWorkspaceState } from './workspace/WorkspaceProvider'

/** Document totals stay stable when a view filters the trace. */
function TraceStatus() {
  const doc = useStore((s) => s.doc)
  const calls = useMemo(() => {
    if (!doc || doc.opt || doc.dump) return null
    return doc.hasFacts ? doc.calls.n : doc.stats.statements.reduce((n, s) => n + s.allCalls.count, 0)
  }, [doc])
  if (!doc) return null
  const lines = doc.opt?.file.lines ?? doc.dump?.file.lines ?? doc.diag.lines
  const { firstWallUs, lastWallUs } = doc.span
  return (
    <div className="trace-status" aria-label="Whole document">
      {doc.file.instance && <span>{doc.file.instance}</span>}
      <span>{fmtInt(lines)} lines</span>
      {calls !== null && <span>{fmtInt(calls)} calls</span>}
      {!!firstWallUs && !!lastWallUs && <span className="status-time">
        {fmtWall(firstWallUs, doc.tzOffsetMin, { date: true })} – {fmtWall(lastWallUs, doc.tzOffsetMin)} {fmtTz(doc.tzOffsetMin)}
      </span>}
    </div>
  )
}

export function StatusBar() {
  const { status, restarts, version } = useEngine()
  const { tabs, route } = useWorkspaceState()
  const tab = route.kind === 'tab' ? tabs.find((t) => t.key === route.key) : undefined
  return (
    <footer className="statusbar" data-status={status}>
      <EngineMenu />
      {version && <span>mtkprof {version}</span>}
      {restarts > 0 && <span>restarts {restarts}</span>}
      {tab?.session && tab.origin !== 'comparison' && <SessionProvider session={tab.session}><TraceStatus /></SessionProvider>}
    </footer>
  )
}
