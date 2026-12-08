// Локальные фразы без LLM: стоп-фразы и громкость (запрос владельца 08.12.2026).
// Перехват — в Dialog.processText до процессора: экономим задержку и токены.
// Матч ТОЛЬКО на фразу целиком после нормализации и срезки wake-слова:
// «хватит шутить» или «стоп-кадр» в LLM не попадают — уходят как раньше.

import { Directive } from '../directives'

// lowercase, ё→е, пунктуация/цифры-разделители → пробелы, схлопывание пробелов
export function normalizePhrase (text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// ASR обычно пишет wake-слово вместе с командой: «маруся стоп» → «стоп»
export function stripWakeWord (normalized: string): string {
  return normalized.replace(/^маруся\s+/, '').trim()
}

const STOP_PHRASES = new Set([
  'стоп',
  // GigaAM иногда транслитерирует «стоп» латиницей (слышано в боевых логах:
  // «маруся, стоп» → ASR «Маруся, stop.»)
  'stop',
  'хватит',
  'замолчи',
  'молчи',
  'отмена',
  'прервать'
])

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

// Громкость → device-директива (soundLouder/soundQuieter/soundSetLevel),
// применится через applyDirectives как вызовы LLM-функций. Не матчится — null
// (фраза уходит в LLM как раньше, напр. «громкость 50»).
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

// Подтверждение уровня в шкале soundSetLevel 0-10 (masterVolume = level*10;
// колонка PUT-ом может записать промежуточное значение — округляем).
export function volumeSpeech (masterVolume: number): string {
  const level = Math.max(0, Math.min(10, Math.round(masterVolume / 10)))
  return `Громкость ${level}`
}
