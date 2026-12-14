import type Section from './section'
import { BACKGROUND_EXPIRY_MS } from './image-resources'
import { documentSourceBytes } from './utils/request'

// Source bytes are a proxy for large documents, not an estimate of DOM heap size.
const HIGH_BYTES = 32 * 1024 * 1024
const LOW_BYTES = HIGH_BYTES / 2
const TRIM_DELAY_MS = 5_000

/** Retain the most recently used source documents independently of iframe lifetimes. */
export default class SectionCache {
  private entries = new Map<Section, number>()
  private bytes = 0
  private trimTimer?: ReturnType<typeof setTimeout>
  private expiryTimer?: ReturnType<typeof setTimeout>
  private backgroundSince?: number
  private expired = false
  private closed = false

  constructor(
    private protectedSections: () => Set<Section>,
    private updateImages: (foreground: boolean, now: number) => void,
    private onEvict?: (index: number) => void,
  ) {}

  touch = (section: Section) => {
    if (this.closed || !section.document) return
    this.bytes -= this.entries.get(section) ?? 0
    this.entries.delete(section)
    const bytes = documentSourceBytes.get(section.document) ?? 0
    this.entries.set(section, bytes)
    this.bytes += bytes
    if (this.trimTimer || !this.overBudget()) return
    this.trimTimer = setTimeout(() => {
      this.trimTimer = undefined
      if (this.overBudget()) this.trim()
    }, TRIM_DELAY_MS)
  }

  private overBudget() {
    return this.entries.size > (this.expired ? 4 : 48) || this.bytes > HIGH_BYTES
  }

  private trim() {
    const keep = this.protectedSections()
    for (const [section, bytes] of this.entries) {
      if (this.entries.size <= (this.expired ? 4 : 32) && this.bytes <= LOW_BYTES) break
      if (keep.has(section) || section.loading) continue
      this.entries.delete(section)
      this.bytes -= bytes
      section.unload()
      this.onEvict?.(section.index)
    }
  }

  updateActivity(foreground: boolean, now: number) {
    if (this.closed) return
    this.updateImages(foreground, now)
    if (foreground) {
      clearTimeout(this.expiryTimer)
      this.backgroundSince = undefined
      this.expired = false
    } else if (this.backgroundSince === undefined) {
      this.backgroundSince = now
      this.expiryTimer = setTimeout(this.expire, BACKGROUND_EXPIRY_MS + 1)
    }
  }

  private expire = () => {
    if (this.closed || this.backgroundSince === undefined) return
    const now = Date.now()
    const remaining = this.backgroundSince + BACKGROUND_EXPIRY_MS + 1 - now
    if (remaining > 0) {
      this.expiryTimer = setTimeout(this.expire, remaining)
      return
    }
    this.expired = true
    this.updateImages(false, now)
    this.trim()
  }

  destroy() {
    this.closed = true
    clearTimeout(this.trimTimer)
    clearTimeout(this.expiryTimer)
    this.entries.clear()
    this.bytes = 0
  }
}
