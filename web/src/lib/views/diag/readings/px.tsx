// The reading of a parallel execution trace (`px`): for each parallelizer how its degree came about (requested, reduced and why, obtained), which servers it got
// and how the granules of its scans were spread over them. A trace with several parallelizers lists them in a table; the one chosen there is shown under it.
import { Fragment, useMemo, type ReactNode } from 'react'
import { fmtBytes, fmtInt } from '../../../data/format'
import { normalizePX, type PXRun, type PXWork } from '../../../data/diagreadings'
import { OUTCOME_WORD, outcomeText, shareRows, unevenness } from '../../../data/diagpx'
import { Bar, Checks, LineLink, useReadingUi } from './parts'
import { registerReading, type ReadingProps } from './registry'

type Link = (line: number, text?: ReactNode) => ReactNode

export interface PXUi {
  /** the parallelizer shown: its position in the list */
  run: number
}
export const initPXUi = (): PXUi => ({ run: 0 })

/** The box of the outcome: plain when the statement got what it asked for. */
const TONE = { parallel: 'none', downgraded: 'warn', serial: 'warn', refused: 'bad' } as const
const ms = (n: number | undefined) => (n === undefined ? '' : `${fmtInt(n)} ms`)
const plural = (n: number, one: string) => `${fmtInt(n)} ${one}${n === 1 ? '' : 's'}`

export function PXView({ node, reading, source, goLine }: ReadingProps) {
  const r = useMemo(() => normalizePX(reading), [reading])
  const [st, patch] = useReadingUi<PXUi>(source, node.id, initPXUi)
  const link: Link = (line, text) => <LineLink line={line} text={text} source={source} goLine={goLine} />
  const at = Math.min(st.run, r.runs.length - 1)
  const run = r.runs[at]
  return (
    <div className="rd" data-reading="px">
      <header className="rd-head">
        <h3 className="rd-title">Parallel execution trace</h3>
        <span className="rd-meta">
          {r.role === 'server' ? 'the file of a parallel execution server' : r.role === 'coordinator' ? 'the file of the coordinator, the session that ran the statement' : 'whose file it is, is not said'}
          {' '}· {plural(r.runs.length + (r.runsOmitted ?? 0), 'parallelizer')} · lines {link(r.from)}–{link(r.to, fmtInt(r.to))}
        </span>
        {r.blackboxLines ? <span className="rd-meta">{fmtInt(r.blackboxLines)} lines of the PX Blackbox are left out: they repeat lines printed before them.</span> : null}
      </header>
      {r.runs.length === 0 && <p className="rd-p">No parallelizer starts in these lines: the statement did not run in parallel, or the trace was switched on after it started.</p>}
      {r.runs.length > 1 && <RunTable runs={r.runs} at={at} pick={(i) => patch({ run: i })} link={link} />}
      {r.runsOmitted ? <p className="rd-note">{fmtInt(r.runsOmitted)} more parallelizers are not listed here; each has its own reading in the outline.</p> : null}
      {run && <Run key={run.line} r={run} link={link} />}
    </div>
  )
}

/** The parallelizers of the trace; the button of a row shows that one. */
function RunTable({ runs, at, pick, link }: { runs: readonly PXRun[]; at: number; pick(i: number): void; link: Link }) {
  return (
    <section className="rd-sec" aria-label="Parallelizers">
      <div className="rd-tblwrap">
        <table className="rd-tbl">
          <thead><tr><th>Statement</th><th>Outcome</th><th className="num">Requested</th><th className="num">Obtained</th><th className="num">Granules</th><th className="num">Blocks</th><th className="num">Elapsed</th><th className="num">Line</th></tr></thead>
          <tbody>
            {runs.map((r, i) => (
              <tr key={r.line} className={i === at ? 'px-on' : undefined}>
                <td className="nw"><button type="button" className="rd-lnk" aria-current={i === at ? true : undefined} title="Show this parallelizer below" onClick={() => pick(i)}>{r.sqlId ?? `pxid ${r.pxid}`}</button>{r.sameStatement ? <span className="rd-dim"> same statement, pxid {r.pxid}</span> : null}</td>
                <td className="nw">{r.outcome ? OUTCOME_WORD[r.outcome] : <span className="rd-dim">not said</span>}</td>
                <td className="num">{r.requested ?? ''}</td>
                <td className="num">{r.dop ?? ''}</td>
                <td className="num">{r.granules ? fmtInt(r.granules) : ''}</td>
                <td className="num">{r.blocks ? fmtInt(r.blocks) : ''}</td>
                <td className="num">{ms(r.elapsed)}</td>
                <td className="num">{link(r.line)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function Run({ r, link }: { r: PXRun; link: Link }) {
  const out = outcomeText(r)
  const last = r.reductions[r.reductions.length - 1]
  const sets = [...new Set(r.servers.map((s) => s.set))]
  const scans = r.work.some((w) => w.granules > 0)
  return (
    <>
      <section className="rd-sec" aria-label="The statement">
        <div className="rd-k">{r.sqlId ? <span className="rd-mono">{r.sqlId}</span> : 'Statement'} <span className="rd-dim">started {r.start} · {ms(r.elapsed)} · pxid {r.pxid} · line</span> {link(r.line)}</div>
        {r.sql ? <pre className="rd-code">{r.sql}</pre> : r.sameStatement ? <p className="rd-p rd-dim">A further parallelizer of the same statement: the trace prints its text once.</p> : null}
        {r.user || r.module || r.action ? <p className="rd-note">{[r.user && `user ${r.user}`, r.module && `module ${r.module}`, r.action && `action ${r.action}`].filter(Boolean).join(' · ')}</p> : null}
      </section>

      {r.role !== 'server' && (
        <section className="rd-sec" aria-label="The degree of parallelism">
          <div className="rd-k">Degree of parallelism</div>
          {out && r.outcome ? (
            <div className={`rd-chk ${TONE[r.outcome]}`}>
              <div><b>{out}</b></div>
              {last?.reason || r.reason ? <div>Oracle&apos;s reason: {r.reason ?? last?.reason}{r.reasonCode ? <span className="rd-dim"> (code {r.reasonCode})</span> : null}{last ? <> {link(last.line)}</> : null}</div> : null}
            </div>
          ) : <p className="rd-p rd-dim">The trace does not say how it came out: it stops before the servers were obtained.</p>}
          <dl className="rd-kv">
            {r.planDop ? <><dt>In the plan</dt><dd>{r.planDop}{r.planDopReason ? <span className="rd-dim"> · {r.planDopReason}</span> : null}</dd></> : null}
            {r.requested !== undefined ? <><dt>Requested</dt><dd>{r.requested}</dd></> : null}
            {r.reductions.map((x) => <Fragment key={x.line}><dt>Reduced</dt><dd>from {x.from} to {x.to}: {x.cause} {link(x.line)}</dd></Fragment>)}
            {r.dop !== undefined ? <><dt>Obtained</dt><dd>{r.dop}{r.sets && r.sets > 1 && r.dop > 0 ? <span className="rd-dim"> in each of {r.sets} sets, {r.dop * r.sets} servers</span> : null}</dd></> : null}
            {r.maxServers ? <><dt>Instance limits</dt><dd>parallel_max_servers {r.maxServers}{r.targetServers !== undefined ? <> · parallel_servers_target {r.targetServers}</> : null}{r.cpus ? <> · {plural(r.cpus, 'CPU')}</> : null}</dd></> : null}
            {r.queue ? <><dt>Statement queue</dt><dd>{r.queue.queuable ? <>may queue{r.queue.waited !== undefined ? <>, <b className="rd-strong">{ms(r.queue.waited)}</b> between this line and the start</> : null}</> : 'does not queue'} {link(r.queue.line)}</dd></> : null}
          </dl>
          {r.steps.length > 0 && (
            <details className="rd-details">
              <summary>The {plural(r.steps.length, 'line')} the degree was decided on</summary>
              <table className="rd-tbl"><tbody>{r.steps.map((s) => <tr key={s.line}><td className="mono wrap">{s.text}</td><td className="num">{link(s.line)}</td></tr>)}</tbody></table>
            </details>
          )}
        </section>
      )}
      {r.role === 'server' && (r.qcSpid || r.pgaPeak) ? (
        <section className="rd-sec" aria-label="This server">
          <dl className="rd-kv">
            {r.qcSpid ? <><dt>Coordinator</dt><dd>OS process <span className="rd-mono">{r.qcSpid}</span> on instance {r.qcInst}<span className="rd-dim"> · its trace file has the number in its name and says why the degree is what it is</span></dd></> : null}
            {r.pgaPeak ? <><dt>PGA in use</dt><dd>{fmtBytes(r.pgaPeak)}<span className="rd-dim"> at most, of the values the trace prints</span></dd></> : null}
          </dl>
        </section>
      ) : null}

      {r.work.length > 0 && (
        <section className="rd-sec" aria-label="How the work was spread">
          <div className="rd-k">How the scans were spread over the servers</div>
          {r.work.map((w) => <Work key={w.dfo} w={w} link={link} server={r.role === 'server'} />)}
          <p className="rd-note" role="note">The trace counts the work of scans only. It does not say how many rows a server that joins, sorts or aggregates received: <span className="rd-mono">V$PQ_TQSTAT</span> right after the statement, or event 10046 in the servers&apos; traces, does.</p>
          {scans && <Checks checks={r.checks} link={link} />}
        </section>
      )}

      {r.servers.length > 0 && (
        <section className="rd-sec" aria-label="Servers">
          <div className="rd-k">Servers <span className="rd-dim">(process name and OS process: the trace file of each has the number in its name)</span></div>
          <dl className="rd-kv">
            {sets.map((n) => (
              <Fragment key={n}><dt>Set {n}</dt><dd className="px-srv">{r.servers.filter((s) => s.set === n).map((s) => <span key={s.line}>{link(s.line, s.name)} <span className="rd-mono rd-dim">{s.spid}</span></span>)}</dd></Fragment>
            ))}
          </dl>
        </section>
      )}

      {r.objects.length > 0 && (
        <section className="rd-sec" aria-label="Objects">
          <div className="rd-k">Objects divided into granules</div>
          <table className="rd-tbl rd-narrow">
            <thead><tr><th>Object</th><th className="num">Object id</th><th className="num">Blocks</th><th className="num">Extents</th><th className="num">Line</th></tr></thead>
            <tbody>{r.objects.map((o) => <tr key={o.line}><td className="mono wrap">{o.name}</td><td className="num">{o.objn}</td><td className="num">{fmtInt(o.blocks)}</td><td className="num">{fmtInt(o.extents)}</td><td className="num">{link(o.line)}</td></tr>)}</tbody>
          </table>
        </section>
      )}

      {r.messages && r.messages.length > 0 && (
        <section className="rd-sec">
          <details className="rd-details">
            <summary>Message statistics ({fmtInt(r.messages.length)} counters that are not 0)</summary>
            <dl className="rd-kv">{r.messages.map((m) => <Fragment key={m.line}><dt>{m.name}</dt><dd>{fmtInt(m.value)} {link(m.line)}</dd></Fragment>)}</dl>
          </details>
        </section>
      )}
    </>
  )
}

/** One DFO: a row per server, its granules and blocks with a bar against the largest share, and when it was asked, got its last granule and was done. */
function Work({ w, link, server }: { w: PXWork; link: Link; server: boolean }) {
  const rows = shareRows(w)
  const top = unevenness(w)
  const scan = w.granules > 0
  return (
    <div className="rd-blk">
      <div className="rd-blk-h">
        <b>DFO {w.dfo}</b>
        {w.set ? <span className="rd-dim">server set {w.set}</span> : null}
        <span className="rd-meta">
          {scan ? <>{plural(w.granules, 'granule')} · {plural(w.blocks, 'block')}{w.object ? <> of <span className="rd-mono">{w.object}</span></> : null}{top !== undefined ? <> · largest share {top.toFixed(2)}× an even one</> : null}</>
            : 'no scan of its own: it works on the rows another DFO sends it, and the trace does not count them'}
        </span>
      </div>
      <div className="rd-tblwrap">
        <table className="rd-tbl rd-narrow">
          <thead>
            <tr>
              <th>Server</th>
              {scan && <><th className="num">Granules</th><th className="num">Blocks</th>{!server && <><th className="num">Share</th><th className="bc" /></>}</>}
              {!server && <><th className="num" title="When the coordinator sent it the execute message, after the start of the parallelizer">Asked</th>{scan && <th className="num" title="When it got its last granule">Last granule</th>}<th className="num" title="When it reported that it was done; a server the coordinator stopped does not report it">Done</th></>}
              <th className="num">Line</th>
            </tr>
          </thead>
          <tbody>
            {w.shares.map((s, i) => (
              <tr key={s.slave}>
                <td className="mono">{s.name ?? `slave ${s.slave}`}</td>
                {scan && (
                  <>
                    <td className="num">{fmtInt(s.granules)}</td><td className="num">{fmtInt(s.blocks)}</td>
                    {!server && <><td className="num">{(rows[i].part * 100).toFixed(1)}%</td><td className="bc"><Bar frac={rows[i].frac} /></td></>}
                  </>
                )}
                {!server && <><td className="num">{ms(s.first)}</td>{scan && <td className="num">{ms(s.last)}</td>}<td className="num">{ms(s.done) || <span className="rd-dim">–</span>}</td></>}
                <td className="num">{link(s.line)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

registerReading('px', PXView)
