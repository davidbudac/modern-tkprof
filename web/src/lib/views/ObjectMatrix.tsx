import { useEffect, useLayoutEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import type { TraceDoc } from '../data/doc'
import { fmtDur, fmtInt, preview } from '../data/format'
import { useScope } from '../data/scopedstmts'
import { useActions, useStore, useStoreApi } from '../state/session'
import { usePersisted } from '../state/persist'
import { StmtLink } from '../components/StmtLink'
import { LineRef } from '../components/LineRef'
import {
  arcPath, dictSummary, graphLayout, GRAPH_MAX, kindWord, objGraph, objLabel, objMatrix, opVerbs, PATHS, PATH_LABEL, ringOf,
  type EdgeUse, type GraphEdgeBox, type ObjCell, type ObjGraph, type ObjLink, type ObjMatrix as Matrix, type ObjRow, type ObjUse, type Path, type Rect,
} from '../data/objmatrix'
import '../styles/objmatrix.css'

/** What the inspector shows: an object (a graph node, a matrix row), one of its cells, or an edge of the graph. Rows by their key, so a scope change keeps it. */
type Sel =
  | { kind: 'row'; row: string }
  | { kind: 'cell'; row: string; path: Path }
  | { kind: 'edge'; link: ObjLink['kind']; a: string; b: string }

/** statements the inspector lists at first, and adds with each "show more" */
const USES_STEP = 60

/** How many of a list are shown: the first USES_STEP, more on request; back to the first when the list is another one. */
function useShown(list: readonly unknown[]): [number, ReactNode] {
  const [n, setN] = useState(USES_STEP)
  useEffect(() => setN(USES_STEP), [list])
  const left = list.length - n
  const more = left > 0 ? (
    <p className="xs dim om-more">
      {plural(left, 'statement')} more with less self time:{' '}
      <button className="link" onClick={() => setN(n + USES_STEP)}>show {fmtInt(Math.min(left, USES_STEP))} more</button>
      {left > USES_STEP && <> · <button className="link" onClick={() => setN(list.length)}>show all</button></>}
    </p>
  ) : null
  return [n, more]
}

/** The width of an element, followed. A callback ref: the element may mount after its component (the graph, once there are two nodes). */
function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [el, setEl] = useState<T | null>(null)
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    if (!el) { setW(0); return }
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    setW(el.clientWidth)
    return () => ro.disconnect()
  }, [el])
  return [setEl, w]
}

const plural = (n: number, one: string, many = one + 's') => `${fmtInt(n)} ${n === 1 ? one : many}`
const pct = (share: number) => `${(100 * share).toFixed(1)} %`
/** Enter and Space press an SVG group that acts as a button. */
const pressKey = (run: () => void) => (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); run() } }

/**
 * The object map (data/objmatrix.ts), the Statements view's other pane: the objects the row-source plans name. On top the
 * graph (a disc per table with its indexes folded in, or sequence, sized by plan self time and ringed by access path; an
 * edge where the plans join two of them, dashed where a sequence feeds an insert), under it the matrix (object × access
 * path: statements, rows, self time). A node, a row, a cell or an edge is selected with a click (Esc clears) and shown in
 * the pane on the right with its statements, their plan lines and a link that opens the statement with Row flow on that dump.
 * `switcher` is the Statements | Objects segment of the caller.
 */
export function ObjectMatrix({ doc, consoleLayout = false, switcher }: { doc: TraceDoc; consoleLayout?: boolean; switcher: ReactNode }) {
  const scope = useScope(doc)
  const m = useMemo(() => objMatrix(doc, { contexts: scope.contexts, window: null }), [doc, scope.contexts])
  const [dictionary, setDictionary] = usePersisted('mtkprof.objects.dict', false)
  const [fold, setFold] = usePersisted('mtkprof.objects.fold', true)
  const [sel, setSel] = useState<Sel | null>(null)
  useEffect(() => setSel(null), [doc])
  // Esc clears the selection: after an open popover and an open line viewer (the shell's Esc chain closes that), before the rest of the chain
  const store = useStoreApi()
  useEffect(() => {
    if (!sel) return
    const onKey = (e: KeyboardEvent | globalThis.KeyboardEvent) => { if (e.key === 'Escape' && !store.getState().lineViewer) { e.stopPropagation(); setSel(null) } }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [sel, store])

  const graph = useMemo(() => objGraph(m, { dictionary }), [m, dictionary])
  const index = useMemo(() => {
    const by = new Map<string, { row: ObjRow; top: ObjRow }>()
    for (const r of m.rows) { by.set(r.key, { row: r, top: r }); for (const c of r.children) by.set(c.key, { row: c, top: r }) }
    return by
  }, [m])
  const dict = useMemo(() => dictSummary(m), [m])
  const shown = useMemo(() => m.rows.filter((r) => dictionary || !r.dict), [m, dictionary])

  // what the selection resolves to in this matrix (a scope change can take its object away: then nothing is selected)
  const at = sel && sel.kind !== 'edge' ? index.get(sel.row) : undefined
  const selRow = at && (dictionary || !at.top.dict) ? at : undefined
  const cellsOf = (r: ObjRow) => (fold ? r.cells : r.own)
  const selCell = selRow && sel?.kind === 'cell' ? cellsOf(selRow.row)[sel.path] : undefined
  const selLink = sel?.kind === 'edge' ? m.links.find((l) => l.kind === sel.link && m.rows[l.a].key === sel.a && m.rows[l.b].key === sel.b) : undefined
  const selNode = selRow ? graph.nodes.findIndex((n) => n.row === selRow.top) : -1
  const selEdge = selLink ? graph.edges.findIndex((e) => e.kind === selLink.kind && graph.nodes[e.a].row === m.rows[selLink.a] && graph.nodes[e.b].row === m.rows[selLink.b]) : -1

  const pickRow = (r: ObjRow) => setSel((s) => (s?.kind === 'row' && s.row === r.key ? null : { kind: 'row', row: r.key }))
  const pickCell = (r: ObjRow, path: Path) => setSel((s) => (s?.kind === 'cell' && s.row === r.key && s.path === path ? null : { kind: 'cell', row: r.key, path }))
  const pickLink = (l: Pick<ObjLink, 'kind'>, a: ObjRow, b: ObjRow) => setSel((s) => (s?.kind === 'edge' && s.link === l.kind && s.a === a.key && s.b === b.key ? null : { kind: 'edge', link: l.kind, a: a.key, b: b.key }))

  const eventNote = useStore((s) => !!s.events)
  const nRows = shown.length
  return (
    <div className={'wb wb-objects om' + (consoleLayout ? ' wb-console' : '')}>
      <section className="wb-list om-main" aria-label="Object map">
        <div className="wb-head">
          <div className="t">{switcher}<span className="dim">{plural(nRows, 'object')}{!dictionary && dict.rows > 0 ? ` · ${fmtInt(dict.objects)} dictionary hidden` : ''}</span></div>
          <p className="xs dim om-scope">
            All plan dumps of the selected sessions: {plural(m.dumps, 'dump')} of {plural(m.stmts, 'statement')}, {plural(m.lines, 'plan line')}
            {m.dumps < m.allDumps ? ` (${fmtInt(m.allDumps)} dumps in the whole trace)` : ''}.
            {scope.window ? ' The time window is not applied: a dump covers the executions before it.' : ''}
            {eventNote ? ' Not narrowed by the event filter.' : ''}
          </p>
          <div className="opts">
            <span className="seg" role="group" aria-label="Indexes">
              <button aria-pressed={fold} onClick={() => setFold(true)} title="one row per table: the lines of its indexes are counted in its cells">indexes folded</button>
              <button aria-pressed={!fold} onClick={() => setFold(false)} title="a row per index under its table: each row counts its own lines">own rows</button>
            </span>
            {dict.rows > 0 && (
              <button className="quiet" aria-pressed={dictionary} onClick={() => { setDictionary(!dictionary); setSel(null) }}
                title="data dictionary objects (owner SYS; without a reference bundle: a name with $, or an object only recursive SQL parsed by SYS touches)">
                dictionary objects</button>
            )}
          </div>
        </div>
        <div className="wb-scroll om-scroll">
          {doc.plans.length === 0 ? (
            <p className="callout">No plan dumps in this trace (no STAT lines: the cursors were not closed while it was traced, or the trace ends before they were). The object map is read from the row-source plans.</p>
          ) : m.dumps === 0 ? (
            <p className="callout">No plan dump in the selected files and sessions ({plural(m.allDumps, 'dump')} in the whole trace).</p>
          ) : (
            <>
              {!m.hasStats && <p className="callout">No row-source statistics in these plan dumps (statistics_level basic, or the cursors were not closed before the dumps): the map shows which statements reach an object and how, with the row counts of the STAT lines; gets and times are 0.</p>}
              {m.skipped > 0 && <p className="callout">{plural(m.skipped, 'plan line is', 'plan lines are')} left out: their dump repeats a line id or lacks a parent line (Row flow notes the same on those dumps).</p>}
              <GraphFigure m={m} g={graph} dictHidden={dictionary ? 0 : dict.rows} selNode={selNode} selEdge={selEdge}
                onNode={(i) => pickRow(graph.nodes[i].row)} onEdge={(i) => pickLink(graph.edges[i], graph.nodes[graph.edges[i].a].row, graph.nodes[graph.edges[i].b].row)} onClear={() => setSel(null)} />
              <MatrixTable m={m} rows={shown} fold={fold} dict={dictionary ? null : dict} onDict={() => setDictionary(true)}
                selRow={selRow?.row.key} selPath={sel?.kind === 'cell' ? sel.path : undefined} onRow={pickRow} onCell={pickCell} />
            </>
          )}
        </div>
      </section>
      <section className="wb-detail om-insp" aria-label="Object details">
        {selLink ? <EdgeDetail doc={doc} m={m} link={selLink} onRow={pickRow} />
          : selRow && selCell && sel?.kind === 'cell' ? <CellDetail doc={doc} row={selRow.row} top={selRow.top} path={sel.path} cell={selCell} fold={fold} onRow={pickRow} />
            : selRow ? <RowDetail doc={doc} m={m} row={selRow.row} top={selRow.top} fold={fold} onRow={pickRow} onCell={pickCell} onLink={pickLink} />
              : <MapSummary m={m} dict={dict} />}
      </section>
    </div>
  )
}

/** The graph: nodes and edges are buttons (Enter, Space); with something selected the rest dims. */
function GraphFigure({ m, g, dictHidden, selNode, selEdge, onNode, onEdge, onClear }: {
  m: Matrix; g: ObjGraph; dictHidden: number; selNode: number; selEdge: number; onNode(i: number): void; onEdge(i: number): void; onClear(): void
}) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const layout = useMemo(() => (width > 0 && g.nodes.length >= 2 ? graphLayout(g, { width }) : null), [g, width])
  const lit = useMemo(() => {
    if (selNode < 0 && selEdge < 0) return null
    const nodes = new Set<number>(), edges = new Set<number>()
    if (selNode >= 0) {
      nodes.add(selNode)
      g.edges.forEach((e, k) => { if (e.a === selNode || e.b === selNode) { edges.add(k); nodes.add(e.a); nodes.add(e.b) } })
    }
    if (selEdge >= 0) { edges.add(selEdge); nodes.add(g.edges[selEdge].a); nodes.add(g.edges[selEdge].b) }
    return { nodes, edges }
  }, [g, selNode, selEdge])
  const joins = g.edges.filter((e) => e.kind === 'join').length, feeds = g.edges.length - joins
  const share = m.noObject.share
  const caption = (
    <figcaption className="om-cap small">
      {m.selfUs > 0
        ? <>{pct(share)} of the plan self time ({fmtDur(m.noObject.selfUs)} of {fmtDur(m.selfUs)}) is on lines that name no object{m.noObject.top.length > 0 ? ` (${m.noObject.top.map((t) => t.op).join(', ')})` : ''}: the map covers the other {pct(1 - share)}.</>
        : <>The plan dumps carry no times: discs are of one size.</>}
      {g.nodes.length >= 2 && (joins === 0
        ? <> No joins between these objects in the plan dumps{feeds > 0 ? `; ${plural(feeds, 'sequence feed')} (dashed)` : ''}.</>
        : <> {plural(joins, 'join edge')}{feeds > 0 ? `, ${plural(feeds, 'sequence feed')} (dashed)` : ''}: an edge says the plans join the row sources of the two objects.</>)}
      {g.hidden > 0 && <> {plural(g.hidden, 'object')} with less self time {g.hidden === 1 ? 'is' : 'are'} not drawn (the {GRAPH_MAX} largest are): the matrix lists all.</>}
    </figcaption>
  )
  if (g.nodes.length < 2) {
    return (
      <figure className="om-fig">
        <p className="om-nograph small muted">
          {g.nodes.length === 1 ? <>Only <span className="mono">{objLabel(g.nodes[0].row)}</span> in these plan dumps</> : m.rows.length === 0 ? <>No plan line in these dumps names an object</> : <>No application object in these plan dumps</>}
          {dictHidden > 0 ? ` (${plural(dictHidden, 'dictionary object')} hidden)` : ''}: a map needs two objects.
        </p>
        {caption}
      </figure>
    )
  }
  const midLabel = (e: GraphEdgeBox): Rect => { const w = Math.ceil(e.text.length * 5.9) + 10; return { x: Math.round((e.x1 + e.x2) / 2 - w / 2), y: Math.round((e.y1 + e.y2) / 2 - 8), w, h: 16 } }
  return (
    <figure className={'om-fig' + (lit ? ' has-sel' : '')}>
      <div className="om-legend small" role="group" aria-label="Object map legend">
        <span className="om-key">disc area = plan self time on the object and its indexes</span>
        <span className="om-key">ring = access paths by self time:</span>
        {PATHS.map((p) => <span key={p} className="om-key"><i className={`om-sw p-${p}`} aria-hidden="true" />{PATH_LABEL[p]}</span>)}
        <span className="om-key"><i className="om-key-join" aria-hidden="true" />join (width = statements)</span>
        <span className="om-key"><i className="om-key-feed" aria-hidden="true" />sequence feeds</span>
      </div>
      <div className="om-graph" ref={ref} onClick={onClear}>
        {layout && (
          <svg className="om-svg" width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`} role="group"
            aria-label={`Object map: ${plural(g.nodes.length, 'object')}, ${plural(joins, 'join edge')}, ${plural(feeds, 'sequence feed')}`}>
            <g>
              {layout.edges.map((b, k) => {
                const e = g.edges[k], a = g.nodes[e.a].row, z = g.nodes[e.b].row
                const what = e.kind === 'feed' ? `${objLabel(a)} feeds ${objLabel(z)}` : `${objLabel(a)} joined with ${objLabel(z)}`
                return (
                  <g key={k} className={`om-edge ${e.kind}` + (k === selEdge ? ' sel' : '') + (lit && !lit.edges.has(k) ? ' dim' : '')} role="button" tabIndex={0} aria-pressed={k === selEdge}
                    aria-label={`${what}: ${plural(e.stmts.length, 'statement')}${e.kind === 'join' ? `, ${b.text}` : ''}`}
                    onClick={(ev) => { ev.stopPropagation(); onEdge(k) }} onKeyDown={pressKey(() => onEdge(k))}>
                    <title>{`${what} · ${plural(e.stmts.length, 'statement')}${e.kind === 'join' ? ` · ${Object.entries(e.methods).map(([op, n]) => `${op} × ${n}`).join(', ')}` : ''}`}</title>
                    <line className="om-hit" x1={b.x1} y1={b.y1} x2={b.x2} y2={b.y2} />
                    <line className="om-line" x1={b.x1} y1={b.y1} x2={b.x2} y2={b.y2} strokeWidth={b.width} />
                  </g>
                )
              })}
            </g>
            <g>
              {layout.nodes.map((b, i) => {
                const row = g.nodes[i].row
                return (
                  <g key={row.key} className={'om-node' + (i === selNode ? ' sel' : '') + (lit && !lit.nodes.has(i) ? ' dim' : '')} role="button" tabIndex={0} aria-pressed={i === selNode}
                    aria-label={`${objLabel(row)}, ${kindWord(row)}: ${b.sub}`} onClick={(ev) => { ev.stopPropagation(); onNode(i) }} onKeyDown={pressKey(() => onNode(i))}>
                    <title>{`${objLabel(row)} · ${kindWord(row)}${row.children.length ? ` with ${plural(row.children.length, 'index', 'indexes')}` : ''} · ${PATHS.filter((p) => row.cells[p]).map((p) => `${PATH_LABEL[p]} ${fmtDur(row.cells[p]!.selfUs)}`).join(', ')}`}</title>
                    <circle className="om-disc" cx={b.cx} cy={b.cy} r={b.r} />
                    {ringOf(row).map((a) => <path key={a.path} className={`om-arc p-${a.path}`} d={arcPath(b.cx, b.cy, b.r - b.ring / 2, a.from, a.to)} strokeWidth={b.ring} />)}
                    <circle className="om-halo" cx={b.cx} cy={b.cy} r={b.r + 3} />
                    <text className="om-name" x={b.label.x + b.label.w / 2} y={b.label.y + 11}>{b.name}</text>
                    <text className="om-sub" x={b.label.x + b.label.w / 2} y={b.label.y + 24}>{b.sub}</text>
                  </g>
                )
              })}
            </g>
            <g aria-hidden="true">
              {layout.edges.map((b, k) => {
                const r = b.label ?? (lit?.edges.has(k) ? midLabel(b) : null)
                if (!r) return null
                return (
                  <g key={k} className={'om-elabel' + (lit && !lit.edges.has(k) ? ' dim' : '')}>
                    <rect x={r.x} y={r.y} width={r.w} height={r.h} rx={3} />
                    <text x={r.x + r.w / 2} y={r.y + 11.5}>{b.text}</text>
                  </g>
                )
              })}
            </g>
          </svg>
        )}
      </div>
      {caption}
    </figure>
  )
}

/** The matrix: a row per object, a column per access path; a cell is a button. `dict`: the hidden dictionary rows as one line. */
function MatrixTable({ m, rows, fold, dict, onDict, selRow, selPath, onRow, onCell }: {
  m: Matrix; rows: ObjRow[]; fold: boolean; dict: ReturnType<typeof dictSummary> | null; onDict(): void
  selRow?: string; selPath?: Path; onRow(r: ObjRow): void; onCell(r: ObjRow, p: Path): void
}) {
  const lines = useMemo(() => {
    const out: { row: ObjRow; cells: ObjRow['cells']; total: ObjRow['ownTotals']; child: boolean }[] = []
    for (const r of rows) {
      out.push({ row: r, cells: fold ? r.cells : r.own, total: fold ? r : r.ownTotals, child: false })
      if (!fold) for (const c of r.children) out.push({ row: c, cells: c.own, total: c.ownTotals, child: true })
    }
    return out
  }, [rows, fold])
  const maxUs = lines.reduce((a, l) => PATHS.reduce((b, p) => Math.max(b, l.cells[p]?.selfUs ?? 0), a), 0)
  return (
    <div className="tbl-wrap om-tblwrap">
      <div className="tbl-scroll">
        <table className="tbl om-tbl">
          <caption className="om-tcap">How each object is reached: the statements whose plans use the path · the rows those lines produced · their self time (bars share one scale)</caption>
          <thead>
            <tr>
              <th scope="col">object</th>
              {PATHS.map((p) => <th key={p} scope="col"><i className={`om-sw p-${p}`} aria-hidden="true" />{PATH_LABEL[p]}</th>)}
              <th scope="col" className="num" title={fold ? "the object's lines (a table: with its indexes)" : "the object's own lines (an index is a row of its own)"}>self time · statements</th>
            </tr>
          </thead>
          <tbody>
            {lines.map(({ row: r, cells, total, child }) => (
              <tr key={r.key} className={(child ? 'om-child' : '') + (r.dict ? ' om-dict' : '')} aria-selected={selRow === r.key}>
                <th scope="row">
                  <button className="om-obj" aria-pressed={selRow === r.key && selPath === undefined} onClick={() => onRow(r)}
                    title={`${objLabel(r)}${r.obj ? ` · obj# ${r.obj}` : ''}: its statements${child ? '' : ', joins'} and paths`}>
                    {child && <span className="om-twig" aria-hidden="true">└ </span>}
                    <span className="mono">{r.owner && <span className="om-owner">{r.owner}.</span>}{r.name}</span>
                  </button>
                  <span className="om-kind xs">{kindWord(r)}{!child && r.children.length > 0 ? ` · ${plural(r.children.length, 'index', 'indexes')}${fold ? ' folded in' : ''}` : ''}{r.also ? ` · also feeds ${r.also.join(', ')}` : ''}</span>
                </th>
                {PATHS.map((p) => {
                  const c = cells[p]
                  if (!c) return <td key={p} className="om-none" aria-label={`${PATH_LABEL[p]}: none`}>·</td>
                  const on = selRow === r.key && selPath === p
                  return (
                    <td key={p}>
                      <button className={`om-cell p-${p}`} aria-pressed={on} onClick={() => onCell(r, p)} title={cellTip(c)}>
                        <span className="om-c1"><span>{plural(c.stmts.length, 'stmt')}</span><span>{plural(c.rows, 'row')}</span></span>
                        {p === 'dml' && <span className="om-c2">{opVerbs(c).join(', ')}</span>}
                        <span className="om-c3"><span className="om-bar"><b style={{ inlineSize: `${maxUs > 0 ? Math.max(1.5, (100 * c.selfUs) / maxUs) : 0}%` }} /></span>{fmtDur(c.selfUs)}</span>
                      </button>
                    </td>
                  )
                })}
                <td className="num om-total">{fmtDur(total.selfUs)} · {fmtInt(total.stmts.length)}</td>
              </tr>
            ))}
            {dict && dict.rows > 0 && (
              <tr className="om-dictrow">
                <td colSpan={PATHS.length + 2}>
                  {plural(dict.objects, 'dictionary object')} ({plural(dict.tables, 'table')}, {plural(dict.folded, 'index', 'indexes')} folded into them{dict.rows > dict.tables ? `, ${fmtInt(dict.rows - dict.tables)} on their own` : ''}) · {plural(dict.stmts, 'statement')} · {fmtDur(dict.selfUs)}
                  {' '}<button className="link" onClick={onDict}>show them</button>
                </td>
              </tr>
            )}
            {lines.length === 0 && !(dict && dict.rows > 0) && <tr><td colSpan={PATHS.length + 2} className="tbl-empty">No plan line in these dumps names an object.</td></tr>}
          </tbody>
          <tfoot>
            <tr className="om-noobj">
              <th scope="row">no object<span className="om-kind xs">{plural(m.noObject.lines, 'plan line')}</span></th>
              <td colSpan={PATHS.length}>
                {m.noObject.top.length > 0 ? <>the largest: {m.noObject.top.map((t, i) => <span key={t.op}>{i > 0 && ' · '}<span className="mono">{t.op}</span> {fmtDur(t.selfUs)}</span>)}</> : 'no line without an object'}
              </td>
              <td className="num om-total" title="self time of the lines that name no object, and its share of all plan self time">{fmtDur(m.noObject.selfUs)} · {pct(m.noObject.share)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  )
}

const cellTip = (c: ObjCell): string =>
  `${c.ops.join(', ')}\n${plural(c.lines, 'plan line')} of ${plural(c.stmts.length, 'statement')} · ${plural(c.rows, 'row')} · ${fmtInt(c.cr)} consistent gets · ${fmtInt(c.pr)} physical reads · ${fmtInt(c.pw)} writes · ${fmtDur(c.selfUs)} self time`

/** Nothing selected: what the map is made of and what it leaves out. */
function MapSummary({ m, dict }: { m: Matrix; dict: ReturnType<typeof dictSummary> }) {
  return (
    <>
      <div className="title"><h1>Object map</h1></div>
      <p className="small muted om-lead">Which objects the row-source plans touch, how each is reached, and which the plans join. Select an object, a cell or an edge for its statements.</p>
      <section className="section">
        <header><h2>Plan dumps read</h2></header>
        <dl className="kv">
          <dt>dumps</dt><dd>{fmtInt(m.dumps)} of {plural(m.stmts, 'statement')} (summed, not deduplicated)</dd>
          <dt>plan lines</dt><dd>{fmtInt(m.lines)}, {fmtInt(m.noObject.lines)} of them name no object</dd>
          <dt>plan self time</dt><dd>{fmtDur(m.selfUs)}</dd>
          <dt>on no object</dt><dd>{fmtDur(m.noObject.selfUs)} ({pct(m.noObject.share)})</dd>
          <dt>objects</dt><dd>{plural(m.objects, 'name')}{dict.objects > 0 ? `: ${fmtInt(m.rows.length - dict.rows)} of the application with ${plural(m.objects - dict.objects - (m.rows.length - dict.rows), 'index', 'indexes')}, ${fmtInt(dict.objects)} of the dictionary` : ''}</dd>
        </dl>
      </section>
      {m.noObject.top.length > 0 && (
        <section className="section">
          <header><h2>Largest operations without an object</h2></header>
          <dl className="kv om-ops">
            {m.noObject.top.map((t) => <div key={t.op} style={{ display: 'contents' }}><dt className="mono">{t.op}</dt><dd>{fmtDur(t.selfUs)}</dd></div>)}
          </dl>
        </section>
      )}
      <p className="xs dim">Self time is a plan line's time minus its children's, as Row flow shows it (0 where a line reports less than its children). A dump covers the executions before it, so the time window does not narrow the map.</p>
    </>
  )
}

const Facts = ({ c }: { c: Pick<ObjCell, 'stmts' | 'lines' | 'rows' | 'cr' | 'pr' | 'pw' | 'selfUs'> }) => (
  <dl className="kv">
    <dt>statements</dt><dd>{fmtInt(c.stmts.length)} ({plural(c.lines, 'plan line')})</dd>
    <dt>rows</dt><dd>{fmtInt(c.rows)}</dd>
    <dt>consistent gets</dt><dd>{fmtInt(c.cr)}</dd>
    {(c.pr > 0 || c.pw > 0) && <><dt>physical reads · writes</dt><dd>{fmtInt(c.pr)} · {fmtInt(c.pw)}</dd></>}
    <dt>self time</dt><dd>{fmtDur(c.selfUs)}</dd>
  </dl>
)

/** The statements of a cell or an object: sql_id, the operations of their lines, rows, gets and self time, the plan line and the way into Row flow. */
function Uses({ doc, uses }: { doc: TraceDoc; uses: ObjUse[] }) {
  const actions = useActions()
  const [n, more] = useShown(uses)
  const list = uses.slice(0, n)
  return (
    <>
      <ul className="om-uses">
        {list.map((u) => {
          const st = doc.statements[u.stmt]
          return (
            <li key={u.stmt}>
              <div className="om-use-h"><StmtLink doc={doc} id={u.stmt} /><span className="om-use-n">{fmtDur(u.selfUs)}</span></div>
              {st && <div className="om-use-sql mono" title={preview(st.text, 300)}>{preview(st.text, 110)}</div>}
              <div className="om-use-f xs">{u.ops.join(', ')} · {plural(u.rows, 'row')} · {fmtInt(u.cr)} gets{u.dumps > 1 ? ` · ${fmtInt(u.dumps)} dumps` : ''}</div>
              <div className="om-use-a xs">
                <span>plan <LineRef line={u.line} file={doc.fileOfCursor(u.cursor)} /></span>
                <button className="link" onClick={() => actions.openPlanFlow(u.stmt, u.plan)} title="open the statement with Row flow on this plan dump">Row flow</button>
              </div>
            </li>
          )
        })}
      </ul>
      {more}
    </>
  )
}

function CellDetail({ doc, row, top, path, cell, fold, onRow }: { doc: TraceDoc; row: ObjRow; top: ObjRow; path: Path; cell: ObjCell; fold: boolean; onRow(r: ObjRow): void }) {
  const folded = fold && row.children.some((c) => c.own[path])
  return (
    <>
      <div className="title"><h1 className="mono">{objLabel(row)}</h1><span className={`om-pathchip p-${path}`}><i className="om-sw" aria-hidden="true" />{PATH_LABEL[path]}</span></div>
      <p className="small muted om-lead">
        {kindWord(row)}{row !== top && <> of <button className="link mono" onClick={() => onRow(top)}>{objLabel(top)}</button></>} · {cell.ops.join(', ')}
        {folded ? ` · with the lines of ${row.children.filter((c) => c.own[path]).map((c) => c.name).join(', ')}` : ''}
      </p>
      <section className="section">
        <header><h2>The path</h2></header>
        <Facts c={cell} />
      </section>
      <section className="section">
        <header><h2>Statements</h2><span className="hint">most self time first</span></header>
        <Uses doc={doc} uses={cell.uses} />
      </section>
    </>
  )
}

function RowDetail({ doc, m, row, top, fold, onRow, onCell, onLink }: {
  doc: TraceDoc; m: Matrix; row: ObjRow; top: ObjRow; fold: boolean; onRow(r: ObjRow): void; onCell(r: ObjRow, p: Path): void; onLink(l: Pick<ObjLink, 'kind'>, a: ObjRow, b: ObjRow): void
}) {
  const i = m.rows.indexOf(row)
  const links = i >= 0 ? m.links.filter((l) => l.a === i || l.b === i) : []
  const cells = fold ? row.cells : row.own
  const total = fold ? row : row.ownTotals // own rows: the table without its indexes
  return (
    <>
      <div className="title"><h1 className="mono">{objLabel(row)}</h1></div>
      <p className="small muted om-lead">
        {kindWord(row)}{row.obj ? <> · obj# {row.obj}</> : ''}{row.dict ? ' · data dictionary' : ''}
        {row !== top && <> · folded under <button className="link mono" onClick={() => onRow(top)}>{objLabel(top)}</button>: its lines feed that table's access by rowid, or its UPDATE or DELETE{row.also ? ` (the plans also show it feeding ${row.also.join(', ')})` : ''}</>}
      </p>
      <section className="section">
        <header><h2>Access paths</h2><span className="hint">{fmtDur(total.selfUs)} · {plural(total.stmts.length, 'statement')}{total !== row && row.children.length > 0 ? ' · without its indexes' : ''}</span></header>
        <ul className="om-paths">
          {PATHS.filter((p) => cells[p]).map((p) => {
            const c = cells[p]!
            return (
              <li key={p}>
                <button className="link" onClick={() => onCell(row, p)}><i className={`om-sw p-${p}`} aria-hidden="true" />{PATH_LABEL[p]}</button>
                <span className="xs">{plural(c.stmts.length, 'stmt')} · {plural(c.rows, 'row')} · {fmtInt(c.cr)} gets</span>
                <span className="om-use-n">{fmtDur(c.selfUs)}</span>
              </li>
            )
          })}
        </ul>
      </section>
      {row.children.length > 0 && (
        <section className="section">
          <header><h2>Indexes</h2><span className="hint">{fold ? 'folded in by what the plans show' : 'the table of each by what the plans show'}</span></header>
          <ul className="om-paths">
            {row.children.map((c) => (
              <li key={c.key}>
                <button className="link mono" onClick={() => onRow(c)}>{c.name}</button>
                <span className="xs">{plural(c.stmts.length, 'stmt')}{c.also ? ` · also feeds ${c.also.join(', ')}` : ''}</span>
                <span className="om-use-n">{fmtDur(c.selfUs)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {links.length > 0 && (
        <section className="section">
          <header><h2>Joins and feeds</h2></header>
          <ul className="om-paths">
            {links.map((l) => {
              const other = m.rows[l.a === i ? l.b : l.a]
              return (
                <li key={`${l.kind}:${l.a}:${l.b}`}>
                  <button className="link" onClick={() => onLink(l, m.rows[l.a], m.rows[l.b])}>
                    {l.kind === 'join' ? <>joined with <span className="mono">{objLabel(other)}</span></> : l.a === i ? <>feeds <span className="mono">{objLabel(other)}</span></> : <>fed by <span className="mono">{objLabel(other)}</span></>}
                  </button>
                  <span className="xs">{l.kind === 'join' ? Object.entries(l.methods).map(([op, n]) => `${op} × ${n}`).join(', ') : 'SEQUENCE under the insert'}</span>
                  <span className="om-use-n">{plural(l.stmts.length, 'stmt')}</span>
                </li>
              )
            })}
          </ul>
        </section>
      )}
      <section className="section">
        <header><h2>Statements</h2><span className="hint">over every path, most self time first</span></header>
        <Uses doc={doc} uses={total.uses} />
      </section>
    </>
  )
}

function EdgeDetail({ doc, m, link, onRow }: { doc: TraceDoc; m: Matrix; link: ObjLink; onRow(r: ObjRow): void }) {
  const a = m.rows[link.a], b = m.rows[link.b]
  const feed = link.kind === 'feed'
  return (
    <>
      <div className="title">
        <h1><button className="link mono" onClick={() => onRow(a)}>{objLabel(a)}</button> <span className="om-rel">{feed ? 'feeds' : 'joined with'}</span> <button className="link mono" onClick={() => onRow(b)}>{objLabel(b)}</button></h1>
      </div>
      <p className="small muted om-lead">
        {feed
          ? <>A SEQUENCE line under the DML line of the table in {plural(link.stmts.length, 'statement')}: the sequence gives the insert its values. Not a join.</>
          : <>In {plural(link.stmts.length, 'statement')} the lowest plan line above a line of each object is a join: {Object.entries(link.methods).map(([op, n]) => `${op} × ${n}`).join(', ')}. The plan joins their row sources; it does not say a predicate links the two.</>}
      </p>
      <section className="section">
        <header><h2>Statements</h2><span className="hint">{feed ? 'the SEQUENCE line' : 'the join line'}</span></header>
        <EdgeUses doc={doc} uses={link.uses} />
      </section>
    </>
  )
}

function EdgeUses({ doc, uses }: { doc: TraceDoc; uses: EdgeUse[] }) {
  const actions = useActions()
  const [n, more] = useShown(uses)
  return (
    <>
    <ul className="om-uses">
      {uses.slice(0, n).map((u) => {
        const st = doc.statements[u.stmt]
        return (
          <li key={u.stmt}>
            <div className="om-use-h"><StmtLink doc={doc} id={u.stmt} /><span className="om-use-n mono">{u.op}</span></div>
            {st && <div className="om-use-sql mono" title={preview(st.text, 300)}>{preview(st.text, 110)}</div>}
            <div className="om-use-a xs">
              <span>plan <LineRef line={u.line} file={doc.fileOfCursor(u.cursor)} /></span>
              <button className="link" onClick={() => actions.openPlanFlow(u.stmt, u.plan)} title="open the statement with Row flow on this plan dump">Row flow</button>
            </div>
          </li>
        )
      })}
    </ul>
    {more}
    </>
  )
}
