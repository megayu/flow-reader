import { cancelDictionarySession } from './native'

let nextSessionId = 1

export function beginDictionarySession(signal: AbortSignal) {
  const id = nextSessionId++
  const cancel = () => {
    void cancelDictionarySession(id).catch(() => undefined)
  }
  const throwIfCancelled = () => {
    if (signal.aborted) throw new DOMException('Request cancelled', 'AbortError')
  }

  if (signal.aborted) {
    cancel()
    throwIfCancelled()
  }
  signal.addEventListener('abort', cancel, { once: true })

  return {
    id,
    throwIfCancelled,
    // Only a displayed MDict document needs native resources after lookup.
    release() {
      signal.removeEventListener('abort', cancel)
      cancel()
    },
    detachCancellation() {
      signal.removeEventListener('abort', cancel)
    },
  }
}
