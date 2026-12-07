import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@lib/styles/fonts.css'
import '@lib/styles/tokens.css'
import '@lib/styles/base.css'
import '@lib/styles/app.css'
import '@lib/styles/motion.css'
import { BUILTIN_PLAN_VIZ_PATH, PlanVizContext, SessionProvider, createClient, createSession, followLive, loadInitial, persistMarksLocally, probeLines, probeLinesApi, startUrlSync } from '@lib'
import { installSlidingPills } from '@lib/components/motion'
import { App } from './App'

const client = createClient('')
const session = createSession(client)
const { store } = session

// served by mtkprof (serve, follow -serve; or `pnpm dev` with ?doc= pointing at one): it serves the built-in plan visualizer too.
// A standalone HTML report carries its document inline and has no server.
const planViz = { builtin: builtinPlanViz() }
function builtinPlanViz(): string | undefined {
  if (document.getElementById('mtkprof-data')?.textContent || !/^https?:$/.test(location.protocol)) return undefined
  try {
    const doc = new URLSearchParams(location.search).get('doc')
    return new URL(BUILTIN_PLAN_VIZ_PATH, doc ? new URL(doc, location.href) : location.href).href
  } catch { return undefined }
}

installSlidingPills()
createRoot(document.getElementById('root')!).render(
  <StrictMode><SessionProvider session={session}><PlanVizContext.Provider value={planViz}><App /></PlanVizContext.Provider></SessionProvider></StrictMode>,
)

startUrlSync(store)
// the pinned and coloured statements come back on a reload (localStorage, per trace path)
persistMarksLocally(store)
void probeLines(client).then((linesAvailable) => store.setState({ linesAvailable }))
// the Lines tab needs the engine's line endpoints; probe before the document opens, so a #view=lines link restores
const linesApi = probeLinesApi(client).then((ok) => store.setState({ linesApi: ok }))

loadInitial(client)
  .then(async (l) => { await linesApi; return l })
  .then((l) => {
    if (!l) return store.setState({ doc: null, loading: false, error: null })
    store.setLoaded(l)
    // a live session (`mtkprof follow -serve`, an engine follow session): keep the document on the server's latest snapshot
    if (l.rev !== undefined && l.live === 'live') followLive({ store, client: l.client ?? client }, l.rev)
  })
  .catch((e) => store.setState({ loading: false, error: String(e) }))
