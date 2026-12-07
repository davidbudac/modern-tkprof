import { useState } from 'react'
import { CheckIcon, CopyIcon } from '../components/icons'
import { DEFAULT_PLAN_VIZ, planVizKindLabel, planVizUrlProblem, type PlanVizTarget } from '../data/planviz'
import type { PlanVizUi } from '../shell/planviz'

/** "hosted · https://…" for titles and the ⚙ form. */
export const planVizDesc = (t: PlanVizTarget): string => `${planVizKindLabel(t.kind)} · ${t.base}${t.from === 'default' ? '' : ` (${t.from})`}`

/**
 * "Open in plan viz", "Copy link", Copy JSON and ⚙ of a statement's plan. Opening is a plain link where the browser opens it, a
 * button where the shell does (the desktop: its window or the system browser, with a message when that fails).
 */
export function PlanVizActions({ ui, cfgOpen, onCfg }: { ui: PlanVizUi; cfgOpen: boolean; onCfg(): void }) {
  const { link, target } = ui
  const title = `${planVizDesc(target)} — the plan travels in the link's fragment only`
  const [jsonDone, setJsonDone] = useState(false)
  return (
    <>
      {link.state === 'ok' && !target.open
        ? <a className="btn" href={link.url} target="_blank" rel="noopener" title={title}>Open in plan viz ↗</a>
        : <button disabled={link.state !== 'ok'} onClick={ui.open} title={ui.openOff ? `Cannot open: ${ui.openOff}` : title}>Open in plan viz ↗</button>}
      <button disabled={!!ui.copyOff} onClick={ui.copyLink} title={ui.copyOff ? `Cannot copy the link: ${ui.copyOff}` : 'Copy the link (to open it elsewhere or share it)'}>Copy link</button>
      <button className="icon-btn" onClick={() => { ui.copyJson(); setJsonDone(true); setTimeout(() => setJsonDone(false), 1200) }} aria-label={jsonDone ? 'Copied' : 'Copy JSON'}
        title="Copy JSON (the visualizer's rows, to paste into its input)">{jsonDone ? <CheckIcon /> : <CopyIcon />}</button>
      <button className={`quiet${cfgOpen ? ' on' : ''}`} aria-label="Plan visualizer" aria-expanded={target.configure ? undefined : cfgOpen}
        title={`Plan visualizer: ${planVizDesc(target)}${target.configure ? ' — change it in Settings' : ''}`} onClick={target.configure ?? onCfg}>⚙</button>
    </>
  )
}

/** What happened or what is wrong with the link, in words, next to the buttons (never only a disabled button's tooltip). */
export function PlanVizNote({ ui }: { ui: PlanVizUi }) {
  const m = ui.message
  if (!m) return null
  return (
    <p className={`small plan-note tone-${m.tone}`} role={m.tone === 'bad' ? 'alert' : 'status'}>
      {m.text}
      {m.json && <> <button type="button" className="link" onClick={ui.copyJson}>Copy JSON</button></>}
    </p>
  )
}

type Mode = 'default' | 'builtin' | 'hosted' | 'custom'

/**
 * This browser's choice of visualizer (the CLI's UI, a standalone HTML file): the server's or file's default, the built-in one (when
 * mtkprof served the page), the hosted one, or a URL. Every plan of the page follows it at once.
 */
export function PlanVizConfig({ id, target, builtin, choice, setChoice, onDone }: {
  id: string; target: PlanVizTarget; builtin?: string; choice: string; setChoice(v: string): void; onDone(): void
}) {
  const initial: Mode = choice === '' ? 'default' : choice === 'builtin' ? (builtin ? 'builtin' : 'default') : choice === 'hosted' ? 'hosted' : 'custom'
  const [mode, setMode] = useState<Mode>(initial)
  const [url, setUrl] = useState(initial === 'custom' ? choice : '')
  const problem = mode === 'custom' ? planVizUrlProblem(url) : null
  const save = () => {
    if (problem) return
    setChoice(mode === 'default' ? '' : mode === 'custom' ? url.trim() : mode)
    onDone()
  }
  const modes: { id: Mode; label: string; title: string }[] = [
    { id: 'default', label: 'Default', title: builtin ? 'the server\'s choice (-plan-viz-url), else the built-in one' : 'the file\'s choice (-plan-viz-url), else the hosted one' },
    ...(builtin ? [{ id: 'builtin' as Mode, label: 'Built-in', title: `the visualizer this mtkprof serves: ${builtin}` }] : []),
    { id: 'hosted', label: 'Hosted', title: DEFAULT_PLAN_VIZ },
    { id: 'custom', label: 'Custom URL', title: 'another copy, e.g. a local `npm run dev` of the visualizer at http://localhost:5173/' },
  ]
  return (
    <form className="plan-cfg" onSubmit={(e) => { e.preventDefault(); save() }}>
      <span className="small muted">In use: <span className="mono">{planVizDesc(target)}</span></span>
      <span className="seg" role="group" aria-label="Plan visualizer">
        {modes.map((m) => <button key={m.id} type="button" aria-pressed={mode === m.id} title={m.title} onClick={() => setMode(m.id)}>{m.label}</button>)}
      </span>
      {mode === 'custom' && (
        <input id={id} type="url" value={url} placeholder="http://localhost:5173/" aria-label="Plan visualizer URL" aria-invalid={!!problem && url !== ''}
          onChange={(e) => setUrl(e.target.value)} spellCheck={false} autoFocus />
      )}
      <button type="submit" disabled={!!problem}>Apply</button>
      <button type="button" onClick={onDone}>Cancel</button>
      {mode === 'custom' && problem && url !== '' && <span className="small plan-note tone-bad">{problem}</span>}
      <span className="small muted">Stored in this browser; every plan of this page uses it. The plan travels in the link's fragment only.</span>
    </form>
  )
}
