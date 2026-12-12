import { useEffect } from 'react'

import { UpdaterProvider } from '@/updater-entry'

import { Layout } from '../components/Layout'
import { Theme } from '../components/Theme'
import { NotificationProvider } from '../components/ui/notification'
import { TooltipProvider } from '../components/ui/tooltip'
import { loadDevtoolsShortcutEnabled, toggleDevtools } from '../devtools'
import { isGlobalKeyboardShortcutBlocked } from '../keyboard'
import { LibraryPage } from '../library/LibraryPage'
import { loadSettings } from '../state'

function useDevtoolsShortcut() {
  useEffect(() => {
    const handleKeyDown = async (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return
      if (event.code !== 'KeyI' && event.key.toLowerCase() !== 'i') return
      if (isGlobalKeyboardShortcutBlocked(event)) return

      event.preventDefault()
      event.stopPropagation()

      await toggleDevtools()
    }

    let disposed = false
    let listening = false

    void loadDevtoolsShortcutEnabled().then((enabled) => {
      if (disposed || !enabled) return
      listening = true
      document.addEventListener('keydown', handleKeyDown, true)
    })

    return () => {
      disposed = true
      if (listening) {
        document.removeEventListener('keydown', handleKeyDown, true)
      }
    }
  }, [])
}

export function FlowReader() {
  useDevtoolsShortcut()
  useEffect(() => {
    // loadSettings logs each failure and clears the shared promise before this retry.
    void loadSettings().catch(() => {
      void loadSettings()
    })
  }, [])

  return (
    <>
      <Theme />
      <NotificationProvider>
        <UpdaterProvider>
          <TooltipProvider>
            <Layout>
              <LibraryPage />
            </Layout>
          </TooltipProvider>
        </UpdaterProvider>
      </NotificationProvider>
    </>
  )
}
