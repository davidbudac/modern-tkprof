import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { TraceDoc } from '../data/doc'
import { copyText } from '../data/clipboard'
import { fmtInt } from '../data/format'
import {
  LINK_LIMITS, SHARE_WARN_CHARS, canGzip, planVizFragment, planVizOverride, resolvePlanViz, setPlanVizOverride, subscribePlanVizOverride, withFragment,
  type PlanRow, type PlanVizTarget,
} from '../data/planviz'

/**
 * What the shell tells the plan blocks about the plan visualizer. The desktop decides (its Settings) and gives the `target` itself,
 * with its own way of opening; the CLI's UI tells where mtkprof serves the built-in visualizer (`builtin`); a standalone HTML file
 * gives nothing. Without a `target`, the plan's ⚙ sets this browser's choice (see `resolvePlanViz`).
 */
export interface PlanVizShell {
  target?: PlanVizTarget
  builtin?: string
}

export const PlanVizContext = createContext<PlanVizShell>({})

/** The target in effect for this document, and this browser's choice when the shell leaves it to the page (`choice` is then defined). */
export function usePlanVizTarget(doc: Pick<TraceDoc, 'planViz'>): { target: PlanVizTarget; builtin?: string; choice?: string; setChoice(v: string): void } {
  const shell = useContext(PlanVizContext)
  const choice = useSyncExternalStore(subscribePlanVizOverride, planVizOverride, () => '')
  const target = useMemo(() => shell.target ?? resolvePlanViz(doc, { builtin: shell.builtin, choice }), [shell.target, shell.builtin, doc.planViz, choice]) // eslint-disable-line react-hooks/exhaustive-deps
  return { target, builtin: shell.builtin, choice: shell.target ? undefined : choice, setChoice: setPlanVizOverride }
}

/**
 * The link of one plan for a target:
 * - `ok`: it opens (`url`); `share` is the link "Copy link" copies (the hosted one when the target's own works only in this app);
 * - `long`: longer than the target takes (`target.maxLink`): it does not open, but copying it still works (a browser takes it);
 * - `big`: longer than any browser takes: no link, the JSON only;
 * - `nogzip`: this browser cannot compress (no CompressionStream); `failed`: building it threw.
 */
export type PlanVizLink =
  | { state: 'pending' }
  | { state: 'ok' | 'long'; url: string; share: string }
  | { state: 'big'; chars: number }
  | { state: 'nogzip' }
  | { state: 'failed'; message: string }

/** The link of a plan for a target, from the plan's fragment (`planVizFragment`). */
export function linkOf(target: Pick<PlanVizTarget, 'base' | 'shareBase' | 'maxLink'>, fragment: string): PlanVizLink {
  const url = withFragment(target.base, fragment)
  const share = withFragment(target.shareBase ?? target.base, fragment)
  if (url.length <= target.maxLink) return { state: 'ok', url, share }
  if (share.length <= LINK_LIMITS.appWindow) return { state: 'long', url, share }
  return { state: 'big', chars: url.length }
}

export function usePlanVizLink(target: PlanVizTarget, rows: PlanRow[] | null): PlanVizLink {
  const [link, setLink] = useState<PlanVizLink>({ state: 'pending' })
  const { base, shareBase, maxLink } = target
  useEffect(() => {
    if (!rows) { setLink({ state: 'pending' }); return }
    if (!canGzip) { setLink({ state: 'nogzip' }); return }
    let live = true
    setLink({ state: 'pending' })
    planVizFragment(rows).then(
      (frag) => { if (live) setLink(linkOf({ base, shareBase, maxLink }, frag)) },
      (e: unknown) => { if (live) setLink({ state: 'failed', message: e instanceof Error ? e.message : String(e) }) },
    )
    return () => { live = false }
  }, [base, shareBase, maxLink, rows])
  return link
}

/** `short`: the same in a few words, for a one-line place (the 10053 plan band); `json`: offer Copy JSON with it. */
export interface PlanVizMessage { tone: 'ok' | 'warn' | 'bad'; text: string; short: string; json?: boolean }

/** The plan's link, its actions and what to tell the user about them (the shared part of the statement plan and the 10053 plan). */
export interface PlanVizUi {
  target: PlanVizTarget
  link: PlanVizLink
  /** why "Open in plan viz" is off; undefined when it works */
  openOff?: string
  /** why "Copy link" is off; undefined when it works */
  copyOff?: string
  /** what to show next to the buttons: the state of the link, or the outcome of the last action */
  message: PlanVizMessage | null
  open(): void
  copyLink(): void
  copyJson(): void
}

const JSON_HINT = 'Copy JSON and paste the plan into the visualizer instead.'
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

/** Why each action is off and what to say about the link, from its state. */
export function linkStatus(target: Pick<PlanVizTarget, 'maxLink' | 'limitWhy'>, link: PlanVizLink): { openOff?: string; copyOff?: string; message: PlanVizMessage | null } {
  switch (link.state) {
    case 'pending':
      return { openOff: 'encoding the plan…', copyOff: 'encoding the plan…', message: null }
    case 'ok':
      return { message: null }
    case 'long': {
      const n = fmtInt(link.url.length)
      return {
        openOff: `${n} characters: ${target.limitWhy} takes at most ${fmtInt(target.maxLink)}`,
        message: {
          tone: 'warn', json: true, short: `link too long to open here (${n} chars): copy it, or the JSON`,
          text: `This plan's link is ${n} characters, too long to open here (${target.limitWhy} takes at most ${fmtInt(target.maxLink)}). Copy the link and paste it into a browser's address bar, or ${lower(JSON_HINT)}`,
        },
      }
    }
    case 'big': {
      const off = `${fmtInt(link.chars)} characters: too long for a link`
      return { openOff: off, copyOff: off, message: { tone: 'warn', json: true, short: 'too big for a link: copy the JSON', text: `This plan is too big for a link (${fmtInt(link.chars)} characters). ${JSON_HINT}` } }
    }
    case 'nogzip': {
      const off = 'this browser cannot compress the plan (no CompressionStream)'
      return { openOff: off, copyOff: off, message: { tone: 'warn', json: true, short: 'no link in this browser (no CompressionStream): copy the JSON', text: `This browser cannot compress the plan into a link (no CompressionStream). ${JSON_HINT}` } }
    }
    case 'failed': {
      const off = `the link could not be made: ${link.message}`
      return { openOff: off, copyOff: off, message: { tone: 'bad', json: true, short: 'no link: copy the JSON', text: `The link could not be made: ${link.message}. ${JSON_HINT}` } }
    }
  }
}

/** After "Copy link": how long the link is, where it points when that is not where "Open" goes, and a warning above SHARE_WARN_CHARS. */
export function copiedMessage(copied: string, opened: string): PlanVizMessage {
  const long = copied.length > SHARE_WARN_CHARS
  const notes = [`Link copied (${fmtInt(copied.length)} characters).`]
  if (copied !== opened) notes.push('It points at the hosted visualizer: the built-in one opens only inside this app.')
  if (long) notes.push(`Links over ${fmtInt(SHARE_WARN_CHARS)} characters often break in mail and chat; share the JSON there.`)
  return { tone: long ? 'warn' : 'ok', text: notes.join(' '), json: long, short: long ? `link copied; ${fmtInt(copied.length)} chars may break in mail and chat` : 'link copied' }
}

export const openFailedMessage = (why: string): PlanVizMessage =>
  ({ tone: 'bad', json: true, short: `did not open: ${why}`, text: `The visualizer did not open: ${why}. Copy the link, or ${lower(JSON_HINT)}` })

export function usePlanVizUi(target: PlanVizTarget, rows: PlanRow[] | null): PlanVizUi {
  const link = usePlanVizLink(target, rows)
  const [flash, setFlash] = useState<PlanVizMessage | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  // a new plan or target forgets the last action's outcome
  useEffect(() => { setFlash(null) }, [link])
  useEffect(() => () => clearTimeout(timer.current), [])
  const say = useCallback((m: PlanVizMessage | null, ms = 0) => {
    clearTimeout(timer.current)
    setFlash(m)
    if (m && ms) timer.current = setTimeout(() => setFlash(null), ms)
  }, [])

  const { openOff, copyOff, message: state } = linkStatus(target, link)

  const open = useCallback(() => {
    if (link.state !== 'ok') return
    if (!target.open) { window.open(link.url, '_blank', 'noopener'); return }
    say(null)
    target.open(link.url).catch((e: unknown) => say(openFailedMessage(e instanceof Error ? e.message : String(e))))
  }, [link, target, say])

  const copyLink = useCallback(() => {
    if (link.state !== 'ok' && link.state !== 'long') return
    const url = link.share
    void copyText(url).then((ok) => {
      if (!ok) { say({ tone: 'bad', json: true, short: 'could not copy the link', text: 'The link could not be copied to the clipboard.' }); return }
      const m = copiedMessage(url, link.url)
      say(m, m.tone === 'ok' ? 4000 : 8000)
    })
  }, [link, say])

  const copyJson = useCallback(() => {
    if (!rows) return
    void copyText(JSON.stringify(rows, null, 1)).then((ok) => {
      say(ok
        ? { tone: 'ok', short: 'JSON copied', text: 'Plan JSON copied: paste it into the visualizer\'s input.' }
        : { tone: 'bad', short: 'could not copy the JSON', text: 'The JSON could not be copied to the clipboard.' }, ok ? 4000 : 0)
    })
  }, [rows, say])

  const message = flash ?? state
  return useMemo(() => ({ target, link, openOff, copyOff, message, open, copyLink, copyJson }), [target, link, openOff, copyOff, message, open, copyLink, copyJson])
}
