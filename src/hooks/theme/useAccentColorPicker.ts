import { useAppStore } from '@/state'
import { defaultAccentColor, normalizePaletteColor } from '@/styles/theme'

export function useAccentColorPicker(onClose: () => void) {
  const configuredAccent = useAppStore((state) => state.settings.theme?.accent ?? state.settings.theme?.source)
  const setSettings = useAppStore((state) => state.setSettings)

  const setAccentColor = (accent: string) => {
    setSettings((prev) => ({
      ...prev,
      theme: {
        ...prev.theme,
        accent,
      },
    }))
  }

  return {
    value: normalizePaletteColor(configuredAccent) ?? defaultAccentColor,
    defaultValue: defaultAccentColor,
    onPreview: setAccentColor,
    onApply: (accent: string) => {
      setAccentColor(accent)
      onClose()
    },
    onCancel: onClose,
  }
}
