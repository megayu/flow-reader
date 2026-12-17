import type { BookTab } from './model'
import { hydrateReflowableSpread } from './pagination'

interface LayoutChange {
  size?: { width: number; height: number }
  relayout?: { target?: string }
}

export class BookLayoutTransactionController {
  private pending?: LayoutChange
  private operation?: Promise<void>

  invalidate() {
    this.pending = undefined
    this.operation = undefined
  }

  waitForPending() {
    if (this.operation) return this.waitForPendingOperations()
  }

  private async waitForPendingOperations() {
    while (this.operation) await this.operation
  }

  private track(operation: Promise<void>) {
    // Errors belong to the initiating caller. Later operations only wait for completion.
    const settled = operation.then(
      () => undefined,
      () => undefined,
    )
    this.operation = settled
    void settled.then(() => {
      if (this.operation === settled) this.operation = undefined
    })
    return operation
  }

  resize(tab: BookTab, width: number, height: number) {
    void this.enqueue(tab, { size: { width, height } })
  }

  relayout(tab: BookTab, target?: string) {
    return this.enqueue(tab, { relayout: { target } })
  }

  private enqueue(tab: BookTab, change: LayoutChange) {
    // Size and typography are independent inputs to the same display.
    if (this.pending && this.operation) {
      Object.assign(this.pending, change)
      return this.operation
    }
    this.pending = change
    const previous = this.operation
    return this.track(Promise.resolve(previous).then(() => this.apply(tab, change)))
  }

  private async apply(tab: BookTab, change: LayoutChange) {
    await tab.waitForPendingNavigation()
    if (this.pending !== change) return
    this.pending = undefined

    const { size, relayout } = change
    const session = tab.rendition?.session
    const target = tab.resolveDisplayTarget(relayout?.target)
    if (!session || !target) return

    const generation = tab.renderGeneration
    try {
      if (relayout) tab.resetLayoutPageState()
      if (!size) {
        await tab.commitReaderOperation(session.display(target), { updateAnchor: false })
        return
      }

      const { width, height } = size
      if (!relayout) tab.rememberCurrentLayoutSpread()
      const layoutKey = tab.layoutAnchorKey(width, height)
      // Typography changes and explicit targets must resolve their own pages.
      const spread = relayout
        ? undefined
        : (tab.storedSpreadForLayout(width, height) ??
          (tab.runtimeSpreadAnchor?.endsAtSectionEnd
            ? hydrateReflowableSpread(tab.runtimeSpreadAnchor, tab.sections, tab.layoutStyleSignature)
            : undefined))
      await tab.commitReaderOperation(session.resize(width, height, target, spread), {
        layoutKey,
        updateAnchor: false,
      })
    } catch (error) {
      if (generation === tab.renderGeneration) console.error(error)
    }
  }

  displayInitialPosition(tab: BookTab) {
    return this.track(this.runInitialPosition(tab))
  }

  private async runInitialPosition(tab: BookTab) {
    const deepLinkTarget = tab.takePendingDeepLinkTarget()
    const contentReloadTarget = tab.contentReloadTarget
    tab.contentReloadTarget = undefined
    const session = tab.rendition?.session
    const spread =
      deepLinkTarget || contentReloadTarget
        ? undefined
        : hydrateReflowableSpread(tab.book.configuration?.spread, tab.sections, tab.layoutStyleSignature)

    if (spread && session?.supportsSpreadNavigation()) {
      await tab.commitReaderOperation(session.restoreSpread(spread), { updateAnchor: true })
      return
    }

    const requestedInitialTarget = contentReloadTarget ?? tab.location?.start.cfi ?? tab.book.cfi ?? undefined
    const initialTarget = tab.resolveDisplayTarget(requestedInitialTarget, 'initial')
    const initialSpread = tab.book.configuration?.spread
    const target = tab.resolveDisplayTarget(deepLinkTarget ?? initialTarget, 'initial')
    await tab.commitReaderOperation(tab.rendition?.session.display(target), {
      anchorTarget: target,
      updateAnchor: true,
      userNavigation: !!deepLinkTarget,
    })
    if (deepLinkTarget && initialTarget && !tab.targetIsInCurrentLocation(initialTarget)) {
      tab.showPrevLocation(initialTarget, initialSpread)
    }
  }
}
