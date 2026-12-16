
import { Directive } from '../directives'

export function normalizePhrase (text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const WAKE_WORDS = [
  'маруся',
  'марюся',
  'марусь',
  'марюсь',
  'варуся',
  'варюся',
  'варусь',
  'варюсь'
] as const

const leadingWakeRe = new RegExp(`^(?:${WAKE_WORDS.join('|')})(\\s+|$)`)
const wakeSeparatorRe = new RegExp(`(?:^|\\s)(?:${WAKE_WORDS.join('|')})(?:\\s|$)`)

export function splitByWakeWord (normalized: string): string[] {
  return normalized
    .split(wakeSeparatorRe)
    .map(segment => segment.trim())
    .filter(segment => segment !== '')
}

export function stripWakeWord (normalized: string): string {
  return normalized.replace(leadingWakeRe, '').trim()
}

const STOP_PHRASES = new Set([
  'стоп',
  'stop',
  'хватит',
  'замолчи',
  'молчи',
  'отмена',
  'прервать'
])

export function findStopPhrase (normalized: string): null | string {
  for (const segment of splitByWakeWord(normalized)) {
    if (isStopPhrase(segment)) {
      return segment
    }
  }
  return null
}

export function isStopPhrase (phrase: string): boolean {
  return STOP_PHRASES.has(phrase)
}

const LEVEL_WORDS: Record<string, number> = {
  ноль: 0,
  один: 1,
  два: 2,
  три: 3,
  четыре: 4,
  пять: 5,
  шесть: 6,
  семь: 7,
  восемь: 8,
  девять: 9,
  десять: 10
}

const LEVEL_RE = /^(?:(?:сделай|поставь|установи)\s+)?громкость(?:\s+на)?\s+(\S+)$/

const LOUDER_PHRASES = new Set([
  'громче',
  'погромче',
  'сделай громче',
  'сделай погромче',
  'громкость выше',
  'громкость больше'
])

const QUIETER_PHRASES = new Set([
  'тише',
  'потише',
  'сделай тише',
  'сделай потише',
  'громкость ниже',
  'громкость меньше'
])

export function matchVolumeDirective (phrase: string): Directive | null {
  if (LOUDER_PHRASES.has(phrase)) {
    return { type: 'soundLouder' }
  }
  if (QUIETER_PHRASES.has(phrase)) {
    return { type: 'soundQuieter' }
  }
  if (phrase === 'максимальная громкость' || phrase === 'громкость максимум' ||
    phrase === 'громкость на максимум') {
    return { type: 'soundSetLevel', level: 10 }
  }
  if (phrase === 'выключи звук') {
    return { type: 'soundSetLevel', level: 0 }
  }

  const match = LEVEL_RE.exec(phrase)
  if (!match) {
    return null
  }
  const word = match[1]
  if (word === undefined) {
    return null
  }
  const level = LEVEL_WORDS[word] ?? (/^\d{1,2}$/.test(word) ? parseInt(word, 10) : NaN)
  if (!Number.isInteger(level) || level < 0 || level > 10) {
    return null
  }
  return { type: 'soundSetLevel', level }
}

export function volumeSpeech (masterVolume: number): string {
  const level = Math.max(0, Math.min(10, Math.round(masterVolume / 10)))
  return `Громкость ${level}`
}
