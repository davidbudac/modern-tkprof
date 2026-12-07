import { useCallback, useLayoutEffect, useMemo, useState } from 'react'

let canvas: CanvasRenderingContext2D | null = null

/** The width of a text in px in a CSS font (a 7 px a character guess where there is no canvas). */
function textWidth(font: string, text: string): number {
  canvas ??= document.createElement('canvas').getContext('2d')
  if (!canvas || !font) return 7 * text.length
  canvas.font = font
  return canvas.measureText(text).width
}

/**
 * The width of an axis element and a measure of its labels' text in its font, followed (resize, font load): what `fitTicks` needs.
 * The callback ref goes on the axis element.
 */
export function useAxisFit<T extends HTMLElement>(): { ref: (el: T | null) => void; width: number; measure: (text: string) => number } {
  const [el, setEl] = useState<T | null>(null)
  const [width, setWidth] = useState(0)
  const [font, setFont] = useState('')
  useLayoutEffect(() => {
    if (!el) return
    let live = true
    const read = () => { if (!live) return; setWidth(el.clientWidth); setFont(getComputedStyle(el).font) }
    read()
    const ro = new ResizeObserver(read)
    ro.observe(el)
    void document.fonts?.ready.then(read) // the labels' font may come after the first layout
    return () => { live = false; ro.disconnect() }
  }, [el])
  const measure = useMemo(() => {
    const cache = new Map<string, number>()
    return (text: string) => { let w = cache.get(text); if (w === undefined) cache.set(text, (w = textWidth(font, text))); return w }
  }, [font])
  return { ref: useCallback((e: T | null) => setEl(e), []), width, measure }
}
