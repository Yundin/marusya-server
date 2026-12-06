// Чистая логика времени в поясе девайса — без внешних зависимостей.
// Все вычисления времени колонки идут через эти функции
// (specs/full-feature-set/02-implement.md §3.2).

export interface ZonedTime {
  day: number
  hour: number
  minute: number
  month: number
  second: number
  weekday: number // 0 = воскресенье … 6 = суббота
  year: number
}

// Для стейта и описаний: именительный падеж (четверг), родительный для дат (26 ноября)
export const MONTHS_GENITIVE = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря'
]

export const WEEKDAYS_NOMINATIVE = [
  'воскресенье',
  'понедельник',
  'вторник',
  'среда',
  'четверг',
  'пятница',
  'суббота'
]

export const WEEKDAYS_SHORT = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб']

const WEEKDAY_CODES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

const wallFormatterCache = new Map<string, Intl.DateTimeFormat>()

export function dayDiff (timeZone: string, epochSec: number, now: Date): number {
  const target = zonedTime(new Date(epochSec * 1000), timeZone)
  const current = zonedTime(now, timeZone)
  return Math.round((utcEpoch(target.year, target.month, target.day) -
    utcEpoch(current.year, current.month, current.day)) / 86_400)
}

// «сегодня» | «завтра» | «послезавтра» | «26 ноября» (+ год, если не текущий)
export function describeDate (epochSec: number, timeZone: string, now: Date): string {
  const target = zonedTime(new Date(epochSec * 1000), timeZone)
  const currentYear = zonedTime(now, timeZone).year
  const diff = dayDiff(timeZone, epochSec, now)

  if (diff === 0) {
    return 'сегодня'
  }
  if (diff === 1) {
    return 'завтра'
  }
  if (diff === 2) {
    return 'послезавтра'
  }

  const date = `${target.day} ${MONTHS_GENITIVE[target.month - 1] ?? ''}`.trim()
  return target.year === currentYear ? date : `${date} ${target.year}`
}

// «20 с» | «2 мин» | «1 ч 30 мин»
export function describeDuration (seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  if (total < 60) {
    return `${total} с`
  }
  const hour = Math.floor(total / 3600)
  const minute = Math.floor((total % 3600) / 60)
  if (hour > 0) {
    return minute > 0 ? `${hour} ч ${minute} мин` : `${hour} ч`
  }
  return `${minute} мин`
}

export function formatClock (secondsFromMidnight: number): string {
  const hour = Math.floor(secondsFromMidnight / 3600) % 24
  const minute = Math.floor(secondsFromMidnight / 60) % 60
  return `${pad2(hour)}:${pad2(minute)}`
}

// «1:40» | «1:05:00» | «меньше минуты»
export function formatRemaining (seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  if (total < 60) {
    return 'меньше минуты'
  }
  const hour = Math.floor(total / 3600)
  const minute = Math.floor((total % 3600) / 60)
  const second = total % 60
  if (hour > 0) {
    return `${hour}:${pad2(minute)}:${pad2(second)}`
  }
  return `${minute}:${pad2(second)}`
}

// Наивный Date.UTC + итерации коррекции смещения пояса; переживает перевод часов
// (для несуществующего времени кандидат получается «сдвинутым» — допустимо).
export function localEpoch (timeZone: string, year: number, month: number, day: number,
  hour: number, minute: number, second: number): number {
  const wall = utcEpoch(year, month, day, hour, minute, second)
  let guess = wall

  for (let iteration = 0; iteration < 3; iteration++) {
    const zoned = zonedTime(new Date(guess * 1000), timeZone)
    const offset = utcEpoch(zoned.year, zoned.month, zoned.day, zoned.hour, zoned.minute, zoned.second) - guess
    const candidate = wall - offset
    if (candidate === guess) {
      break
    }
    guess = candidate
  }

  return guess
}

// Следующий unix-момент срабатывания будильника: weekdays [] = разовый
// (сегодня либо завтра), иначе ближайший день из списка. Дни прибавляются
// через локальную дату, не через +86_400 (перевод часов).
export function nextOccurrence (timeZone: string, alarmTimeSec: number, weekdays: number[], now: Date): number {
  const hour = Math.floor(alarmTimeSec / 3600)
  const minute = Math.floor(alarmTimeSec / 60) % 60
  const second = alarmTimeSec % 60
  const nowSec = Math.floor(now.getTime() / 1000)
  const today = zonedTime(now, timeZone)

  if (weekdays.length === 0) {
    for (let offset = 0; offset <= 1; offset++) {
      const candidate = localEpoch(timeZone, today.year, today.month, today.day + offset, hour, minute, second)
      if (candidate > nowSec) {
        return candidate
      }
    }
    return localEpoch(timeZone, today.year, today.month, today.day + 2, hour, minute, second)
  }

  for (let offset = 0; offset <= 7; offset++) {
    const day = addLocalDays(today, offset)
    const candidate = localEpoch(timeZone, day.year, day.month, day.day, hour, minute, second)
    if (candidate > nowSec && weekdays.includes(day.weekday)) {
      return candidate
    }
  }

  // недостижимо (среди 8 подряд дней есть любой день недели), страховка для типизации
  return nowSec + 86_400
}

export function zonedTime (date: Date, timeZone: string): ZonedTime {
  const parts = wallFormatter(timeZone).formatToParts(date)
  const values = new Map<string, string>()
  for (const part of parts) {
    values.set(part.type, part.value)
  }

  const weekdayCode = values.get('weekday') ?? 'Sun'
  const weekday = Math.max(0, WEEKDAY_CODES.indexOf(weekdayCode as (typeof WEEKDAY_CODES)[number]))

  return {
    day: Number(values.get('day')),
    hour: Number(values.get('hour')),
    minute: Number(values.get('minute')),
    month: Number(values.get('month')),
    second: Number(values.get('second')),
    weekday,
    year: Number(values.get('year'))
  }
}

function addLocalDays (date: ZonedTime, days: number): ZonedTime {
  const shifted = new Date(utcEpoch(date.year, date.month, date.day + days) * 1000)
  return {
    day: shifted.getUTCDate(),
    hour: date.hour,
    minute: date.minute,
    month: shifted.getUTCMonth() + 1,
    second: date.second,
    // будний день сдвигается ровно на days, независимо от перевода часов
    weekday: ((date.weekday + ((days % 7) + 7)) % 7),
    year: shifted.getUTCFullYear()
  }
}

function pad2 (value: number): string {
  return String(value).padStart(2, '0')
}

function utcEpoch (year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  return Date.UTC(year, month - 1, day, hour, minute, second) / 1000
}

function wallFormatter (timeZone: string): Intl.DateTimeFormat {
  let formatter = wallFormatterCache.get(timeZone)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      hour: 'numeric',
      hourCycle: 'h23',
      minute: 'numeric',
      month: 'numeric',
      second: 'numeric',
      timeZone,
      weekday: 'short',
      year: 'numeric'
    })
    wallFormatterCache.set(timeZone, formatter)
  }
  return formatter
}
