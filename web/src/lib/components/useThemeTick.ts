import { useEffect, useState } from 'react'
import { useStore } from '../state/session'

/** Changes on a theme change: the store's toggle (standalone), `data-theme` (the desktop's setting) or the system scheme; for what reads resolved colours. */
export function useThemeTick(): string {
  const theme = useStore((s) => s.theme)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const bump = () => setTick((n) => n + 1)
    const mq = matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', bump)
    const mo = new MutationObserver(bump)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => { mq.removeEventListener('change', bump); mo.disconnect() }
  }, [])
  return `${theme}:${tick}`
}
