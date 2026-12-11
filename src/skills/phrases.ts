// Локальные фразы без LLM: стоп-фразы и громкость (запрос владельца 08.12.2026).
// Перехват — в Dialog.processText до процессора: экономим задержку и токены.
// Матч точный после нормализации, но текст режется по wake-слову «маруся» на
// сегменты, и каждый сегмент матчится как отдельная команда (запрос владельца
// 08.12.2026): «ой, маруся, стоп» и «…ладно, маруся, stop» ловятся, а «стоп»
// внутри сегмента без wake-слова («стоп-кадр», «хватит шутить») — нет, уходит
// в LLM как раньше.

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

// Слышимые вариации wake-слова у GigaAM (боевые логи приёмки 10–11.12.2026:
// «Марюся, стоп.» не глушало, «Варуся?» уходило в LLM). Хардкод по решению
// владельца — нечёткий матч отклонён (дешёвого фикса нет). «Маруська» и
// прочие продолжения не задеваются: после варианта требуется пробел или
// конец строки.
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

// Wake-слово может звучать в любом месте фразы, причём несколько раз
// («ой, маруся, стоп»; «маруся, расскажи историю… ладно, маруся, stop»).
// Режем нормализованный текст по вариациям wake и матчем каждый кусок
// отдельно: «ой маруся стоп» → [«ой», «стоп»]. Сегмент без wake — вся
// строка целиком.
export function splitByWakeWord (normalized: string): string[] {
  return normalized
    .split(wakeSeparatorRe)
    .map(segment => segment.trim())
    .filter(segment => segment !== '')
}

// ASR обычно пишет wake-слово вместе с командой: «маруся стоп» → «стоп»
export function stripWakeWord (normalized: string): string {
  // (\s+|$): голый wake («маруся» одним словом, specs/always-listen D5) —
  // тоже срезается; раньше требовался пробел после, и голый «маруся»
  // проходил в LLM (боевой лог приёмки E1 10.12.2026: «Маруся.» → LLM
  // «Чем могу помочь?» + follow-up цикл)
  return normalized.replace(leadingWakeRe, '').trim()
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

// Стоп-фраза после wake-слова в любой части текста. Возвращает сматченный
// сегмент (для лога) или null — тогда фраза идёт дальше (громкость/LLM).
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
