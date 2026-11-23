import { useColorSchemeSetting } from '@/state'

export function useColorScheme() {
  return useColorSchemeSetting() === 'dark'
}
