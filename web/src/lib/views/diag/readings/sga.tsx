// The SGA memory summary (`sga-summary`): an ORA-04031 block of an incident, or the dump `oradebug dump sga_summary` writes. The request that failed, the checks,
// the shared pool by name (exact bytes), by container and by extents, the other pools, the components with their resizes and the state objects. What the dump
// does not say (how large the free chunks are) is said in words, not drawn.
import { Fragment, useMemo, type ReactNode } from 'react'
import { fmtInt } from '../../../data/format'
import { sortRows, toggleSort, type Sort } from '../../../data/diagheap'
import { normalizeSgaSummary, type PGASize, type SGAComponent, type SGAName, type SGAPool, type SGAReserved, type SGAStateObj, type SGASummary } from '../../../data/diagreadings'
import { Bar, Checks, LineLink, SortTh, useReadingUi } from './parts'
import { registerReading, type ReadingProps } from './registry'

type Link = (line: number, text?: ReactNode) => ReactNode

export interface SgaUi {
  /** the sort of the list by name */
  sort: Sort
  /** how many of its rows are shown */
  limit: number
  /** the container it is limited to; undefined: all */
  pdb?: number
}
const STEP = 25
export const initSgaUi = (): SgaUi => ({ sort: { col: 'bytes', dir: -1 }, limit: STEP })

const Sz = ({ s }: { s?: PGASize }) => (s ? <span title={`${fmtInt(s.bytes)} bytes`}>{s.text}</span> : null)
const pct = (part: number, of: number) => (of > 0 ? `${((part / of) * 100).toFixed(1)}%` : '')
/** "shared pool" for the name the dump uses for it in the list of the pools. */
const poolName = (n: string) => (n === 'SGA HEAP' ? 'Shared pool' : n.charAt(0) + n.slice(1).toLowerCase())

export function SgaSummaryView({ node, reading, source, goLine }: ReadingProps) {
  const r = useMemo(() => normalizeSgaSummary(reading), [reading])
  const [st, patch] = useReadingUi<SgaUi>(source, node.id, initSgaUi)
  const link: Link = (line, text) => <LineLink line={line} text={text} source={source} goLine={goLine} />
  const pools = r.pools.filter((p) => p.rows.length > 0 || p.total)
  return (
    <div className="rd" data-reading="sga-summary">
      <header className="rd-head">
        <h3 className="rd-title">SGA memory summary{r.request || r.error ? ' (ORA-04031)' : ''}</h3>
        <span className="rd-meta">lines {link(r.from)}–{link(r.to, fmtInt(r.to))} · {fmtInt(r.lines)} lines{r.cut ? ' · the dump stops before its end line' : ''}</span>
      </header>

      {(r.error || r.request) && <Request r={r} link={link} />}
      {r.names.length > 0 && <Names r={r} st={st} patch={patch} link={link} />}
      {r.pdbs.length > 0 && <Containers r={r} st={st} patch={patch} link={link} />}
      {(r.extents.length > 0 || r.reserved.length > 0) && <Extents r={r} link={link} />}
      {pools.length > 0 && (
        <section className="rd-sec" aria-label="The pools">
          <div className="rd-k">The largest uses per pool, now and at most <span className="rd-dim">(rounded, as the dump prints them)</span></div>
          {pools.map((p) => <Pool key={p.line} p={p} link={link} />)}
        </section>
      )}
      {r.components.length > 0 && <Components rows={r.components} granule={r.granuleSize} link={link} />}
      {r.stateObjects && <StateObjects s={r.stateObjects} link={link} />}
      {r.settings.length > 0 && (
        <section className="rd-sec">
          <details className="rd-details">
            <summary>Settings of the ORA-04031 dump</summary>
            <dl className="rd-kv">{r.settings.map((s) => <Fragment key={s.line}><dt>{s.name}</dt><dd><span className="rd-mono">{s.value}</span> {link(s.line)}</dd></Fragment>)}</dl>
          </details>
        </section>
      )}
    </div>
  )
}

/** The error and the request that failed: how much, for what, from which heap, and which part of the pool that heap takes its memory from. */
function Request({ r, link }: { r: SGASummary; link: Link }) {
  const q = r.request
  return (
    <section className="rd-sec" aria-label="The request that failed">
      {r.error ? <div className="rd-chk bad"><div><b>{r.error.text}</b> {link(r.error.line)}</div></div> : null}
      <dl className="rd-kv">
        {q ? <><dt>Asked for</dt><dd><b className="rd-strong">{fmtInt(q.bytes)}</b> bytes for <span className="rd-mono">{q.comment}</span> {link(q.line)}</dd></> : null}
        {q ? <><dt>From the heap</dt><dd><span className="rd-mono" title={`desc ${q.desc}`}>{q.heap}</span>{q.heapLine ? <> {link(q.heapLine)}</> : null}{q.subpool !== undefined && q.duration !== undefined ? <>, which takes its memory from sub-pool {q.subpool}, duration {q.duration}</> : null}</dd></> : null}
        {r.error?.object ? <><dt>Object</dt><dd className="rd-mono">{r.error.object}</dd></> : null}
        {r.bytes > 0 ? <><dt>Free then</dt><dd>{fmtInt(r.free)} bytes, {pct(r.free, r.bytes)} of the shared pool</dd></> : null}
      </dl>
      {r.note ? <p className="rd-note" role="note">{r.note}</p> : null}
    </section>
  )
}

/** The shared pool by name: a row per name and container with exact bytes, against the most it has been. */
function Names({ r, st, patch, link }: { r: SGASummary; st: SgaUi; patch(p: Partial<SgaUi>): void; link: Link }) {
  const ids = useMemo(() => [...new Set(r.names.flatMap((n) => (n.pdb === undefined ? [] : [n.pdb])))].sort((a, b) => a - b), [r.names])
  const pdb = st.pdb !== undefined && ids.includes(st.pdb) ? st.pdb : undefined
  const rows = useMemo(() => sortRows(pdb === undefined ? r.names : r.names.filter((n) => n.pdb === pdb), st.sort, {
    name: (n: SGAName) => n.name, pdb: (n) => n.pdb, bytes: (n) => n.bytes, max: (n) => n.max, chunks: (n) => n.chunks, line: (n) => n.line, sub: (n) => n.subpool,
  }), [r.names, st.sort, pdb])
  const shown = rows.slice(0, st.limit)
  const top = Math.max(1, ...r.names.map((n) => n.bytes))
  const onSort = (col: string) => patch({ sort: toggleSort(st.sort, col, col === 'name' || col === 'pdb' || col === 'line' || col === 'sub' ? 1 : -1) })
  const more = Math.min(STEP * 4, rows.length - shown.length)
  return (
    <section className="rd-sec" aria-label="The shared pool by name">
      <div className="rd-k">The shared pool by name <span className="rd-dim">{fmtInt(r.bytes)} bytes, exact</span> {r.namesLine ? link(r.namesLine) : null}</div>
      <Checks checks={r.checks} link={link} />
      {ids.length > 1 && (
        <div className="rd-actions">
          <div className="rd-seg" role="group" aria-label="Container">
            <button type="button" aria-pressed={pdb === undefined} onClick={() => patch({ pdb: undefined, limit: STEP })}>All containers</button>
            {ids.map((id) => <button key={id} type="button" aria-pressed={pdb === id} onClick={() => patch({ pdb: id, limit: STEP })}>{id}</button>)}
          </div>
        </div>
      )}
      <div className="rd-tblwrap">
        <table className="rd-tbl">
          <thead>
            <tr>
              <SortTh label="Name" col="name" sort={st.sort} onSort={onSort} />
              <SortTh label="Container" col="pdb" sort={st.sort} onSort={onSort} num title="The container id (CON_ID)" />
              {r.subpools > 1 && <SortTh label="Sub-pool" col="sub" sort={st.sort} onSort={onSort} num />}
              <SortTh label="Bytes" col="bytes" sort={st.sort} onSort={onSort} num />
              <th className="num" title="Of the shared pool">Share</th><th className="bc" aria-hidden="true" />
              <SortTh label="Most" col="max" sort={st.sort} onSort={onSort} num className="opt-col" title="The most it has been since the instance started" />
              <SortTh label="Chunks" col="chunks" sort={st.sort} onSort={onSort} num className="opt-col" />
              <SortTh label="Line" col="line" sort={st.sort} onSort={onSort} num />
            </tr>
          </thead>
          <tbody>
            {shown.map((n) => (
              <tr key={n.line}>
                <td className="mono sga-n">{n.name}</td>
                <td className="num">{n.pdb ?? <span className="rd-dim">–</span>}</td>
                {r.subpools > 1 && <td className="num">{n.subpool}</td>}
                <td className="num">{fmtInt(n.bytes)}</td>
                <td className="num">{pct(n.bytes, r.bytes)}</td>
                <td className="bc"><Bar frac={n.bytes / top} /></td>
                <td className="num opt-col">{fmtInt(n.max)}</td>
                <td className="num opt-col">{fmtInt(n.chunks)}</td>
                <td className="num">{link(n.line)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="rd-note">
        {rows.length > shown.length ? <><button type="button" className="rd-more" onClick={() => patch({ limit: st.limit + STEP * 4 })}>Show {fmtInt(more)} more</button> · {fmtInt(shown.length)} of {fmtInt(rows.length)} shown</> : <>{fmtInt(rows.length)} rows</>}
        {r.namesOmitted ? ` · ${fmtInt(r.namesOmitted)} more are not listed here` : ''}
        {r.smaller > 0 ? <> · {fmtInt(r.smaller)} bytes in smaller allocations the dump does not name {r.smallerLine ? link(r.smallerLine) : null}</> : null}
      </p>
    </section>
  )
}

function Containers({ r, st, patch, link }: { r: SGASummary; st: SgaUi; patch(p: Partial<SgaUi>): void; link: Link }) {
  const max = Math.max(1, ...r.pdbs.map((p) => p.total.bytes))
  const listed = new Set(r.names.map((n) => n.pdb))
  return (
    <section className="rd-sec" aria-label="The shared pool by container">
      <div className="rd-k">The shared pool by container <span className="rd-dim">(container ids; the dump does not print the names)</span></div>
      <table className="rd-tbl rd-narrow">
        <thead><tr><th>Container</th><th className="num">Total</th><th className="bc" aria-hidden="true" /><th className="num">Uncached</th><th className="num">Cached</th><th className="num" title="The rows of the list by name with this container id, summed">Listed by name</th><th className="num">Line</th></tr></thead>
        <tbody>
          {r.pdbs.map((p) => (
            <tr key={p.line}>
              <td>{listed.has(p.id) ? <button type="button" className="rd-lnk" title="Show its rows in the list by name" aria-pressed={st.pdb === p.id} onClick={() => patch({ pdb: st.pdb === p.id ? undefined : p.id, limit: STEP })}>{p.id}</button> : p.id}</td>
              <td className="num"><Sz s={p.total} /></td><td className="bc"><Bar frac={p.total.bytes / max} /></td>
              <td className="num"><Sz s={p.uncached} /></td><td className="num"><Sz s={p.cached} /></td>
              <td className="num">{fmtInt(p.listed)}</td><td className="num">{link(p.line)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

/** Which part of the pool has how many extents; under it, when the dump prints them, the reserved lists, whose totals have the free memory of each part. */
function Extents({ r, link }: { r: SGASummary; link: Link }) {
  const hit = (s: number, d: number) => r.request?.subpool === s && r.request?.duration === d
  const free = new Map(r.reserved.filter((x) => x.free !== undefined).map((x) => [`${x.subpool},${x.duration}`, x]))
  const lists = r.reserved.filter((x) => x.memory === undefined)
  return (
    <section className="rd-sec" aria-label="Extents">
      <div className="rd-k">Sub-pools and durations {r.granuleSize ? <span className="rd-dim">(an extent is a granule of {fmtInt(r.granuleSize / 1048576)} MB)</span> : null}</div>
      {r.extents.length > 0 && (
        <table className="rd-tbl rd-narrow">
          <thead><tr><th>Sub-pool</th><th>Duration</th><th className="num">Extents</th>{free.size > 0 && <><th className="num">Bytes</th><th className="num">Free</th></>}<th /><th className="num">Line</th></tr></thead>
          <tbody>
            {r.extents.map((e) => {
              const f = free.get(`${e.subpool},${e.duration}`)
              return (
                <tr key={e.line}>
                  <td>{e.subpool}</td><td>{e.duration}</td><td className="num">{fmtInt(e.count)}</td>
                  {free.size > 0 && <><td className="num">{f?.memory !== undefined ? fmtInt(f.memory) : ''}</td><td className="num">{f?.free !== undefined ? fmtInt(f.free) : ''}</td></>}
                  <td className="rd-dim">{hit(e.subpool, e.duration) ? 'the heap of the request takes its memory here' : ''}</td>
                  <td className="num">{link(e.line)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      {lists.length > 0 && <Reserved rows={lists} link={link} />}
    </section>
  )
}

function Reserved({ rows, link }: { rows: readonly SGAReserved[]; link: Link }) {
  return (
    <details className="rd-details">
      <summary>The reserved lists</summary>
      <table className="rd-tbl rd-narrow">
        <thead><tr><th>Sub-pool</th><th>Duration</th><th>List</th><th className="num">Reserved</th><th className="num">Free</th><th className="num">Used</th><th className="num">Line</th></tr></thead>
        <tbody>{rows.map((x) => <tr key={x.line}><td>{x.subpool}</td><td>{x.duration}</td><td>{x.list}</td><td className="num">{fmtInt(x.reserved)}</td><td className="num">{fmtInt(x.reservedFree)}</td><td className="num">{fmtInt(x.reservedUsed)}</td><td className="num">{link(x.line)}</td></tr>)}</tbody>
      </table>
    </details>
  )
}

function Pool({ p, link }: { p: SGAPool; link: Link }) {
  return (
    <details className="rd-details">
      <summary>{poolName(p.name)}{p.total ? <span className="rd-dim"> · <Sz s={p.total} />{p.free ? <>, <Sz s={p.free} /> free</> : null}</span> : null}</summary>
      {p.rows.length === 0 ? <p className="rd-note">The dump lists no use of this pool. {link(p.line)}</p> : (
        <table className="rd-tbl rd-narrow">
          <thead><tr><th>Name</th><th className="num">Container</th><th className="num">Now</th><th className="num">Share</th><th className="num">Most</th><th className="num">Line</th></tr></thead>
          <tbody>
            {p.rows.map((u) => (
              <tr key={u.line}>
                <td className="mono sga-n">{u.name}</td><td className="num">{u.pdb ?? <span className="rd-dim">–</span>}</td>
                <td className="num"><Sz s={u.size} /></td><td className="num">{u.percent !== undefined ? `${u.percent}%` : ''}</td><td className="num"><Sz s={u.max} /></td><td className="num">{link(u.line)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  )
}

/** The components of the SGA: the granules each has and asks for, and what the resize history of the dump sums up. */
function Components({ rows, granule, link }: { rows: readonly SGAComponent[]; granule?: number; link: Link }) {
  const line = (c: SGAComponent) => c.resizeLine ?? c.line
  return (
    <section className="rd-sec" aria-label="Components of the SGA">
      <div className="rd-k">Components of the SGA <span className="rd-dim">(resizes since the instance started{granule ? `; a granule is ${fmtInt(granule / 1048576)} MB` : ''})</span></div>
      <div className="rd-tblwrap">
        <table className="rd-tbl rd-narrow">
          <thead><tr><th>Component</th><th className="num">Granules</th><th className="num">Target</th><th className="num">At start</th><th className="num">Now</th><th className="num">Grows</th><th className="num">Shrinks</th><th className="num">Line</th></tr></thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td><td className="num">{c.granules ?? ''}</td><td className="num">{c.target ?? ''}</td><td className="num"><Sz s={c.start} /></td><td className="num"><Sz s={c.now} /></td>
                <td className="num">{c.resizeLine ? fmtInt(c.grows) : ''}</td><td className="num">{c.resizeLine ? fmtInt(c.shrinks) : ''}</td><td className="num">{line(c) ? link(line(c)!) : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function StateObjects({ s, link }: { s: SGAStateObj; link: Link }) {
  return (
    <section className="rd-sec">
      <details className="rd-details">
        <summary>State objects <span className="rd-dim">· {fmtInt(s.total.count)} in <Sz s={s.total.size} />, {fmtInt(s.allocated.count)} allocated, {fmtInt(s.free.count)} free</span></summary>
        <div className="rd-tblwrap">
          <table className="rd-tbl rd-narrow">
            <thead><tr><th>Type</th><th className="num">In use</th><th className="num">Not in use</th><th className="num">Free</th><th className="num">Total</th><th className="num">Size</th><th className="num">Line</th></tr></thead>
            <tbody>{s.rows.map((x) => <tr key={x.line}><td className="mono wrap">{x.type}</td><td className="num">{fmtInt(x.inUse)}</td><td className="num">{fmtInt(x.notInUse)}</td><td className="num">{fmtInt(x.free)}</td><td className="num">{fmtInt(x.total)}</td><td className="num"><Sz s={x.size} /></td><td className="num">{link(x.line)}</td></tr>)}</tbody>
          </table>
        </div>
      </details>
    </section>
  )
}

registerReading('sga-summary', SgaSummaryView)
