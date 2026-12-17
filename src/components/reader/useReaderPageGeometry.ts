import { type RefObject, useEffect, useRef } from 'react'

import { getReaderPageGeometry } from '../../reader/layoutGeometry'

interface ReaderPageGeometryOptions {
  active: boolean
  containerRef: RefObject<HTMLDivElement | null>
  paginationVersion: number
  rendered: boolean
  rendition: unknown
}

export function useReaderPageGeometry({
  active,
  containerRef,
  paginationVersion,
  rendered,
  rendition,
}: ReaderPageGeometryOptions) {
  const sync = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    const container = containerRef.current
    if (!active || !container) return

    const update = () => {
      const geometry = getReaderPageGeometry(rendition, container)
      if (!geometry) return
      const { width, spreadWidth, divisor, columnWidth, gap } = geometry
      document.documentElement.style.setProperty('--flow-reader-page-width', `${width}px`)
      if (spreadWidth) {
        document.documentElement.style.setProperty('--flow-reader-spread-width', `${spreadWidth}px`)
      }
      container.dataset.flowReaderSpread = divisor > 1 ? 'double' : 'single'
      container.style.setProperty('--flow-reader-column-width', `${columnWidth}px`)
      container.style.setProperty('--flow-reader-page-gap', `${gap}px`)
      container.style.setProperty('--flow-reader-page-half-gap', `${gap / 2}px`)
    }

    let frame: number | undefined
    let timer: number | undefined
    const schedule = () => {
      update()
      if (frame === undefined) {
        frame = requestAnimationFrame(() => {
          frame = undefined
          update()
        })
      }
      window.clearTimeout(timer)
      timer = window.setTimeout(update, 100)
    }

    sync.current = schedule
    const observer = new ResizeObserver(schedule)
    observer.observe(container)
    const mutationObserver = new MutationObserver(schedule)
    mutationObserver.observe(container, { childList: true, subtree: true })

    return () => {
      sync.current = undefined
      observer.disconnect()
      mutationObserver.disconnect()
      if (frame !== undefined) cancelAnimationFrame(frame)
      window.clearTimeout(timer)
    }
  }, [active, containerRef, rendered, rendition])

  // A pagination commit can change column geometry without resizing the container.
  useEffect(() => {
    sync.current?.()
  }, [active, containerRef, paginationVersion, rendered, rendition])
}
