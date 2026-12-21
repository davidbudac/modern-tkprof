// What the active session tab says about its trace (the tab is the trace's identity; TabStrip.tsx lays it out): a file count, the
// live mark, the file's status, the response time in miniature and a cue inside the tab's button, the live badge beside it, and the
// trace popover under it. All of it inside the tab's SessionProvider, and nothing until the document is in.
import { fmtWall, fmtTz, fmtBytes, fmtDur, fmtInt, fmtPct, optFacts, describeFile, useStore, fileHeading, selectionInfo, useScopeResponse, FilesToggle, FileStatus, type ResponseSummary, type TraceDoc } from '@lib'
import type { FileInfo } from '../../engine'
import { offlineText } from '../remoteSet'

/** The response time in a few pixels: the class split of the scope, no text (the numbers are in the trace popover). */
function ResponseSpark({ summary }: { summary: ResponseSummary }) {
  const { resp, segs, top } = summary
  const totalUs = resp.responseUs
  // decoration inside the tab's button: the button's name stays the trace's title, the split is spelled out in the popover
  return (
    <span className="mini-spark" aria-hidden="true"
      title={`response ${fmtDur(totalUs)}${top.length ? ' · ' + top.map((s) => `${fmtPct(s.us, totalUs, 0)} ${s.label}`).join(' · ') : ''}`}>
      <Segs segs={segs} />
    </span>
  )
}

function Segs({ segs }: { segs: ResponseSummary['segs'] }) {
  return <>{segs.map((s) => <i key={s.role} className={s.role === 'unaccounted' ? 'unaccounted' : undefined} style={{ flex: `${s.us} 1 0`, background: s.role === 'unaccounted' ? undefined : `var(--c-${s.role})` }} />)}</>
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

/** How many files the trace is: the continuation files of one document, or the files of a set opened together. */
const fileCount = (doc: TraceDoc, files?: FileInfo[]) => (doc.multiFile ? (doc.file.files?.length ?? 1) : (files?.length ?? 1))

/** The tab button's tail, after the title: `▤ N` files, the live mark, the file's status, the response sparkline, the `▾` that says the tab opens the trace popover. */
export function TabTraceExtras({ files, live }: { files?: FileInfo[]; live: boolean }) {
  const doc = useStore((s) => s.doc)
  return doc ? <Extras doc={doc} files={files} live={live} /> : null
}

function Extras({ doc, files, live }: { doc: TraceDoc; files?: FileInfo[]; live: boolean }) {
  // the 10053 and dump marks are the tab's own; a 10053 file or a dump file has no response time, files panel or status to show
  return doc.opt || doc.dump ? <span className="cue" aria-hidden="true">▾</span> : <TraceExtras doc={doc} files={files} live={live} />
}

function TraceExtras({ doc, files, live }: { doc: TraceDoc; files?: FileInfo[]; live: boolean }) {
  // a following session shows its badge (with pause / resume) beside the button instead: a button cannot sit inside one
  const following = useStore((s) => s.live) !== null
  // follows the file selection: its response time (Σ session spans) and class split
  const summary = useScopeResponse(doc)
  const nFiles = fileCount(doc, files)
  return (
    <>
      {nFiles > 1 && <span className="dim">▤ {nFiles}</span>}
      {live && !following && <span className="badge-live" title="following the file as it grows">live</span>}
      {!doc.multiFile && <FileStatus file={doc.file} />}
      <ResponseSpark summary={summary} />
      <span className="cue" aria-hidden="true">▾</span>
    </>
  )
}

/** Where the files of a remote tab are: the ssh connection (its name, its address when it still exists) and the paths on that host. */
export interface TraceOrigin {
  name: string
  target: string
  paths: string[]
  /** the host could not be reached: the trace is the copy made earlier (the tab's `offline`), and `tryAgain` opens it again from the host */
  offline?: { copiedAt: string; error: string }
  tryAgain?: () => void
}

/**
 * The popover's line for a trace on an ssh host: the connection, and the remote paths (the copy in the cache is not what the user knows).
 * A trace read from the copy because the host was away says so, with the error, and offers to try the host again.
 */
function OriginRow({ origin }: { origin: TraceOrigin }) {
  const off = origin.offline
  return (
    <>
      <dt>host</dt>
      <dd>
        <b>{origin.name}</b>{origin.target ? <> <span className="muted">({origin.target})</span></> : <> <span className="muted">(connection removed)</span></>}
        {origin.paths.map((p) => <div key={p} className="mono small trace-pop-path">{p}</div>)}
        {off && (
          <div className="trace-pop-offline" title={off.error || undefined}>
            <span className="offline-dot" aria-hidden="true" />
            <span>{offlineText(off)}</span>
            {origin.tryAgain && <button type="button" className="link" onClick={origin.tryAgain}>Try the host again</button>}
          </div>
        )}
      </dd>
    </>
  )
}

/** The trace under the active tab: where it came from (database, session, module, time span, the ssh host) and its full response split. */
export function TabTracePop({ files, at, closing, origin }: { files?: FileInfo[]; at: { top: number; left: number }; /** fading out: inert */ closing?: boolean; /** the files are on an ssh host */ origin?: TraceOrigin }) {
  const doc = useStore((s) => s.doc)
  return doc ? <TracePop doc={doc} files={files} at={at} closing={closing} origin={origin} /> : null
}

/** The popover of a 10053 file: its name, release, the session and pluggable database from its markers, and how many dumps and lines it holds. */
function OptTracePop({ doc, at, closing, origin }: { doc: TraceDoc; at: { top: number; left: number }; closing?: boolean; origin?: TraceOrigin }) {
  const f = optFacts(doc)
  const file = doc.opt!.file
  const path = doc.file.traceFile || doc.file.path
  const n = file.dumps.length
  return (
    <div className={'pop trace-pop' + (closing ? ' closing' : '')} role="dialog" aria-label="Trace" inert={closing} style={{ insetBlockStart: at.top, insetInlineStart: at.left }}>
      <h4 className="mono">{file.name || path.split(/[\\/]/).pop()} · {fmtBytes(doc.diag.bytes)} <span className="kind-badge">10053</span></h4>
      <dl className="kv">
        {origin && <OriginRow origin={origin} />}
        {(f.release || f.version) && <><dt>Oracle</dt><dd><b>{f.version.replace(/\.0\.0\.0$/, '') || f.release}</b>{doc.file.instance && <> · instance <b>{doc.file.instance}</b>{doc.file.node && <> on {doc.file.node.split('.')[0]}</>}</>}</dd></>}
        {f.pdb && <><dt>pdb</dt><dd><b>{f.pdb}</b></dd></>}
        {f.session && <><dt>session</dt><dd><b>{f.session}</b></dd></>}
        <dt>dumps</dt><dd><b>{n}</b> optimizer {n === 1 ? 'dump' : 'dumps'} · {fmtInt(file.lines)} lines</dd>
        {!file.tested && <><dt>version</dt><dd>read with the 19c rules; this file is {file.version || 'of no known version'}</dd></>}
      </dl>
    </div>
  )
}

/** The popover of a file read as diagnostic dumps: its name, release, the session and pluggable database from its markers, what it holds and how many lines. */
function DumpTracePop({ doc, at, closing, origin }: { doc: TraceDoc; at: { top: number; left: number }; closing?: boolean; origin?: TraceOrigin }) {
  const f = optFacts(doc)
  const file = doc.dump!.file
  const path = doc.file.traceFile || doc.file.path
  return (
    <div className={'pop trace-pop' + (closing ? ' closing' : '')} role="dialog" aria-label="Trace" inert={closing} style={{ insetBlockStart: at.top, insetInlineStart: at.left }}>
      <h4 className="mono">{file.name || path.split(/[\\/]/).pop()} · {fmtBytes(doc.diag.bytes)} <span className="kind-badge">dump</span></h4>
      <dl className="kv">
        {origin && <OriginRow origin={origin} />}
        {(f.release || f.version) && <><dt>Oracle</dt><dd><b>{f.version.replace(/\.0\.0\.0$/, '') || f.release}</b>{doc.file.instance && <> · instance <b>{doc.file.instance}</b>{doc.file.node && <> on {doc.file.node.split('.')[0]}</>}</>}</dd></>}
        {f.pdb && <><dt>pdb</dt><dd><b>{f.pdb}</b></dd></>}
        {f.session && <><dt>session</dt><dd><b>{f.session}</b></dd></>}
        <dt>holds</dt><dd>{describeFile(file)} · {fmtInt(file.lines)} lines</dd>
        {!file.tested && <><dt>version</dt><dd>read with the 19c rules; this file is {file.version || 'of no known version'}</dd></>}
      </dl>
    </div>
  )
}

function TracePop({ doc, files, at, closing, origin }: { doc: TraceDoc; files?: FileInfo[]; at: { top: number; left: number }; closing?: boolean; origin?: TraceOrigin }) {
  return doc.dump ? <DumpTracePop doc={doc} at={at} closing={closing} origin={origin} /> : doc.opt ? <OptTracePop doc={doc} at={at} closing={closing} origin={origin} /> : <TracePop10046 doc={doc} files={files} at={at} closing={closing} origin={origin} />
}

function TracePop10046({ doc, files, at, closing, origin }: { doc: TraceDoc; files?: FileInfo[]; at: { top: number; left: number }; closing?: boolean; origin?: TraceOrigin }) {
  // follows the file selection: the first context of the selected files, their wall-clock span, the name and size of the file(s)
  const selected = useStore((s) => s.files)
  const live = useStore((s) => s.live)
  const span = selectionInfo(doc, selected)
  const summary = useScopeResponse(doc)
  const path = doc.file.traceFile || doc.file.path
  const head = fileHeading(doc, selected, { name: path.split(/[\\/]/).pop() ?? path, title: path, bytes: doc.diag.bytes })
  const nFiles = fileCount(doc, files)
  const c0 = span.contexts[0]
  const switches = Math.max(0, span.contexts.length - 1)
  const { resp, segs } = summary
  return (
    <div className={'pop trace-pop' + (closing ? ' closing' : '')} role="dialog" aria-label="Trace" inert={closing} style={{ insetBlockStart: at.top, insetInlineStart: at.left }}>
      <h4 className="mono">{head.name} · {fmtBytes(head.bytes)}{nFiles > 1 && <> · {nFiles} files</>}</h4>
      <dl className="kv">
        {origin && <OriginRow origin={origin} />}
        {doc.file.version && <><dt>Oracle</dt><dd><b>{doc.file.version.replace(/\.0\.0\.0$/, '')}</b>{doc.file.instance && <> · instance <b>{doc.file.instance}</b>{doc.file.node && <> on {doc.file.node.split('.')[0]}</>}</>}</dd></>}
        {c0?.sessionId && <><dt>session</dt><dd><b>{c0.sessionId}</b>{c0.service && <> · service {c0.service}</>}{c0.clientDriver && <> · {c0.clientDriver}</>}</dd></>}
        {c0?.module && <><dt>module</dt><dd><b>{c0.module}</b>{switches > 0 && <> · {switches} context switch{switches === 1 ? '' : 'es'}</>}</dd></>}
        <dt>span</dt>
        <dd>
          {span.firstWallUs
            ? <><b>{fmtWall(span.firstWallUs, doc.tzOffsetMin, { date: true }).slice(0, 10)}</b> {fmtWall(span.firstWallUs, doc.tzOffsetMin)} → {fmtWall(span.lastWallUs, doc.tzOffsetMin)} {fmtTz(doc.tzOffsetMin)}</>
            : <>no wall clock</>}
        </dd>
        {/* the tab's badge is just the state and pause / resume; the snapshot's number and time are here */}
        {live && <><dt>live</dt><dd>snapshot <b>{live.rev}</b> · updated {clock(live.updated)}</dd></>}
      </dl>
      {segs.length > 0 && (
        <>
          <div className="track" role="img" aria-label={segs.map((s) => `${s.label} ${fmtPct(s.us, resp.responseUs, 0)}`).join(', ')}><Segs segs={segs} /></div>
          <div className="legend">
            {segs.map((s) => (
              <span key={s.role} className="k"><i className={'sw' + (s.role === 'unaccounted' ? ' unaccounted' : '')} style={s.role === 'unaccounted' ? undefined : { background: `var(--c-${s.role})` }} />{s.label} {fmtDur(s.us)}</span>
            ))}
          </div>
        </>
      )}
      <div className="foot">
        <FilesToggle doc={doc} />
        <span>response <b>{fmtDur(resp.responseUs)}</b>{resp.sessions > 1 && ` · ${resp.sessions} sessions, wall ${fmtDur(resp.wallUs)}`}</span>
      </div>
    </div>
  )
}
