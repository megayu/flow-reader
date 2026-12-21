import {
  type DictionaryQuery,
  type DictionaryQueryLanguage,
  type SupportedDictionaryLanguage,
  supportedDictionaryLanguages,
} from './types'

export const MAX_DICTIONARY_QUERY_LENGTH = 24
export const MAX_DICTIONARY_QUERY_LETTER_LENGTH = 16

const ignoredLanguageCharacter = /^[\p{M}\p{N}\p{P}\p{Z}\s]$/u
const scriptPatterns = {
  cyrillic: /^\p{Script=Cyrillic}$/u,
  han: /^\p{Script=Han}$/u,
  hangul: /^\p{Script=Hangul}$/u,
  hiragana: /^\p{Script=Hiragana}$/u,
  katakana: /^\p{Script=Katakana}$/u,
  latin: /^\p{Script=Latin}$/u,
  prolongedSoundMark: /^[ーｰ]$/u,
} as const
type QueryScript = keyof typeof scriptPatterns

const languageAliases: Record<SupportedDictionaryLanguage, readonly string[]> = {
  zh: ['zho', 'chi', 'chinese', '中文', '汉语', '漢語'],
  en: ['eng', 'english', '英文', '英语', '英語'],
  ru: ['rus', 'russian', 'русский'],
  fr: ['fra', 'fre', 'french', 'français'],
  de: ['deu', 'ger', 'german', 'deutsch'],
  es: ['spa', 'spanish', 'español'],
  pt: ['por', 'portuguese', 'português'],
  it: ['ita', 'italian', 'italiano'],
  pl: ['pol', 'polish', 'polski'],
  nl: ['nld', 'dut', 'dutch', 'nederlands'],
  ja: ['jpn', 'japanese', '日本語'],
  ko: ['kor', 'korean', '한국어'],
}

export function normalizeDictionaryLanguage(language?: string): SupportedDictionaryLanguage | undefined {
  const normalized = language?.trim().toLowerCase()
  if (!normalized) return
  const [primary] = normalized.split(/[-_]/, 1)
  return supportedDictionaryLanguages.find((code) => code === primary || languageAliases[code].includes(normalized))
}

export function classifyDictionaryQuery(text: string, metadataLanguage?: string): DictionaryQueryLanguage {
  const scripts = queryScripts(text)
  if (scripts.size === 0) return 'unknown'

  const candidate = normalizeDictionaryLanguage(metadataLanguage)
  if (candidate && scriptsMatchLanguage(scripts, candidate)) return candidate

  if (isExactScriptSet(scripts, ['latin'])) return 'en'
  if (isExactScriptSet(scripts, ['cyrillic'])) return 'ru'
  if (isExactScriptSet(scripts, ['han'])) return 'zh'
  if (isJapaneseScriptSet(scripts)) return 'ja'
  if (isKoreanScriptSet(scripts)) return 'ko'

  return scripts.has('other') ? 'unknown' : 'mixed'
}

export function normalizeDictionaryQuery(rawText: string, metadataLanguage?: string): DictionaryQuery | null {
  const text = rawText.trim()
  if (!text || /\p{Cc}/u.test(text)) return null

  const characters = Array.from(text)
  if (characters.length > MAX_DICTIONARY_QUERY_LENGTH) return null

  const meaningfulLength = characters.filter((character) => !ignoredLanguageCharacter.test(character)).length
  if (meaningfulLength === 0 || meaningfulLength > MAX_DICTIONARY_QUERY_LETTER_LENGTH) {
    return null
  }

  const language = classifyDictionaryQuery(text, metadataLanguage)
  if (language === 'mixed' || language === 'unknown') return null

  return {
    language,
    text,
  }
}

function queryScripts(text: string) {
  const scripts = new Set<QueryScript | 'other'>()
  for (const character of text) {
    if (ignoredLanguageCharacter.test(character)) continue
    const script = Object.entries(scriptPatterns).find(([, pattern]) => pattern.test(character))?.[0] as
      | QueryScript
      | undefined
    scripts.add(script ?? 'other')
  }
  return scripts
}

function scriptsMatchLanguage(scripts: ReadonlySet<QueryScript | 'other'>, language: SupportedDictionaryLanguage) {
  if (language === 'zh') return isExactScriptSet(scripts, ['han'])
  if (language === 'ja') return isJapaneseScriptSet(scripts)
  if (language === 'ko') return isKoreanScriptSet(scripts)
  if (language === 'ru') return isExactScriptSet(scripts, ['cyrillic'])
  return isExactScriptSet(scripts, ['latin'])
}

function isJapaneseScriptSet(scripts: ReadonlySet<string>) {
  if (isExactScriptSet(scripts, ['han'])) return true
  return (
    (scripts.has('hiragana') || scripts.has('katakana')) &&
    hasOnlyScripts(scripts, ['han', 'hiragana', 'katakana', 'prolongedSoundMark'])
  )
}

function isKoreanScriptSet(scripts: ReadonlySet<string>) {
  return hasOnlyScripts(scripts, ['han', 'hangul']) && (scripts.has('han') || scripts.has('hangul'))
}

function isExactScriptSet(scripts: ReadonlySet<string>, expected: readonly string[]) {
  return scripts.size === expected.length && hasOnlyScripts(scripts, expected)
}

function hasOnlyScripts(scripts: ReadonlySet<string>, expected: readonly string[]) {
  return [...scripts].every((script) => expected.includes(script))
}
