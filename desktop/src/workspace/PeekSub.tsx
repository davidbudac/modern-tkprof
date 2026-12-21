import { dumpsLabel, kindLabel, kindTitle } from './optTabs'
import { baseName } from './traceSet'
import { noTrace, partialTitle, type Peek } from './folderPick'

/**
 * What a peek found beside the file's name, as the small line under it: the instance, process and version, then tags (the error, "partial", the kind
 * of file, "no SQL trace", where the trace continues, truncated). The folder picker's rows and the remote file lists draw it.
 */
export function PeekSub({ p }: { p: Peek | null }) {
  // the row names the file already: an error that starts with its path ("/u01/…/x.trc: permission denied") is cut to the reason
  const error = p?.error && p.error.startsWith(p.path + ': ') ? p.error.slice(p.path.length + 2) : p?.error
  const facts = p && !p.error ? [p.instance, p.process && `pid ${p.process}`, p.version].filter(Boolean).join(' · ') : ''
  return (
    <>
      {facts}
      {error && <span className="fp-tag err" title={p?.error}>{error}</span>}
      {p?.partial && <span className="fp-tag" title={partialTitle(p)}>partial</span>}
      {p && !p.error && kindLabel(p) && <span className="fp-tag fp-kind" title={kindTitle(p)}>{kindLabel(p)}{dumpsLabel(p) && <> · {dumpsLabel(p)}</>}</span>}
      {noTrace(p) && <span className="fp-tag">no SQL trace</span>}
      {p?.continuedFrom && <span className="fp-tag" title={p.continuedFrom}>continued from {baseName(p.continuedFrom)}</span>}
      {p?.continuesIn && <span className="fp-tag" title={p.continuesIn}>continues in {baseName(p.continuesIn)}</span>}
      {p?.truncated && <span className="fp-tag">truncated</span>}
    </>
  )
}
