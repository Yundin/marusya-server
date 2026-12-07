// Будильники: чистая логика поверх DeviceConfig (specs/full-feature-set/02-implement.md §3.3
// с поправками 1–2 из DECISIONS.md: без enableAlarm (D9), с postponeAlarm (D5)).
// Все вычисления времени — в поясе девайса.

import { randomUUID } from 'node:crypto'

import { Alarm, DeviceConfig } from '../storage/types'
import { FALLBACK } from './speech'
import { describeDate, formatClock, localEpoch, nextOccurrence, WEEKDAYS_SHORT, zonedTime } from './time'

export interface AlarmInput {
  day?: 'today' | 'tomorrow'
  hour?: number
  minute?: number
  weekdays?: number[]
}

export type SkillResult<T> = { ok: false, text: string } | { ok: true, value: T }

export const MAX_ENABLED_ALARMS = 25

// «История» выключенных записей, как у стока, но не более 20 (§3.3)
const MAX_DISABLED_RECORDS = 20

// Отложить будильник на (D5, решение владельца)
export const ALARM_SNOOZE_SEC = 540

const ALARM_RECENT_WINDOW_SEC = 15 * 60

// Директива всегда несёт ПОЛНЫЙ список (00-context.md §6.2); updated одинаковый
// у всех записей, как у стока.
export function alarmsDirective (config: DeviceConfig, now: Date): { alarms: Record<string, unknown>[], type: 'alarms_settings_v1' } {
  const updatedSec = Math.floor(now.getTime() / 1000)
  return {
    alarms: config.settings.alarms.items.map(alarm => alarmToWire(alarm, updatedSec)),
    type: 'alarms_settings_v1'
  }
}

export function alarmToWire (alarm: Alarm, updatedSec?: number): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    alarm_time: alarm.alarmTime,
    enabled: alarm.enabled,
    first_time: alarm.firstTime,
    id: alarm.id,
    revision: alarm.revision,
    weekdays: alarm.weekdays
  }
  if (updatedSec !== undefined) {
    wire['updated'] = updatedSec
  }
  return wire
}

// Повторяющийся (weekdays непустой): firstTime = 0. Разовый: день из input.day
// либо ближайшее будущее наступление. Дубликат среди включённых — created: false.
export function createAlarm (config: DeviceConfig, input: AlarmInput, now: Date):
SkillResult<{ alarm: Alarm, created: boolean }> {
  if (input.hour === undefined || input.minute === undefined) {
    // Валидация директивы пропускает вызов без времени — отвечаем честным
    // вопросом вместо отброса директивы с ложным «Ставлю будильник»
    return { ok: false, text: FALLBACK.alarmTimeMissing() }
  }
  const hour = input.hour
  const minute = input.minute
  const counter = revisionCounter(config)
  const tz = config.settings.general.timezone
  const alarmTime = enabledAlarmTimeSec(hour, minute)
  const nowSec = Math.floor(now.getTime() / 1000)
  const weekdays = input.weekdays === undefined || input.weekdays.length === 0
    ? []
    : [...new Set(input.weekdays)].toSorted((left, right) => left - right)

  const enabledItems = config.settings.alarms.items.filter(alarm => alarm.enabled)

  let firstTime = 0

  if (weekdays.length === 0) {
    const today = zonedTime(now, tz)
    if (input.day === 'today') {
      firstTime = localEpoch(tz, today.year, today.month, today.day, hour, minute, 0)
      if (firstTime <= nowSec) {
        return {
          ok: false,
          text: FALLBACK.alarmTimePassed(formatClock(alarmTime))
        }
      }
    } else if (input.day === 'tomorrow') {
      firstTime = localEpoch(tz, today.year, today.month, today.day + 1, hour, minute, 0)
    } else {
      firstTime = nextOccurrence(tz, alarmTime, [], now)
    }

    const duplicate = enabledItems.find(alarm =>
      alarm.weekdays.length === 0 && alarm.firstTime === firstTime)
    if (duplicate) {
      return { ok: true, value: { alarm: duplicate, created: false } }
    }
  } else {
    const duplicate = enabledItems.find(alarm =>
      alarm.alarmTime === alarmTime && alarm.weekdays.length > 0 && sameWeekdays(alarm.weekdays, weekdays))
    if (duplicate) {
      return { ok: true, value: { alarm: duplicate, created: false } }
    }
  }

  if (enabledItems.length >= MAX_ENABLED_ALARMS) {
    return { ok: false, text: FALLBACK.alarmLimit() }
  }

  const alarm: Alarm = {
    alarmTime,
    enabled: true,
    firstTime,
    id: randomUUID(),
    revision: counter(),
    weekdays
  }
  config.settings.alarms.items.push(alarm)
  pruneDisabledHistory(config)

  return { ok: true, value: { alarm, created: true } }
}

// Строка для стейта, только включённые (D9: как у стока в list_alarm);
// выключенные в LLM не светятся вовсе (решение владельца — счётчик убран)
export function describeAlarms (config: DeviceConfig, now: Date): string {
  const tz = config.settings.general.timezone
  const enabled = config.settings.alarms.items.filter(alarm => alarm.enabled)

  if (enabled.length === 0) {
    return 'нет будильников'
  }

  const parts = enabled.map(alarm => {
    const hhmm = formatClock(alarm.alarmTime)
    if (alarm.weekdays.length === 0) {
      return `${hhmm} ${describeDate(alarm.firstTime, tz, now)} (разовый)`
    }
    return `${hhmm} ${describeWeekdays(alarm.weekdays)}`
  })

  return parts.join('; ')
}

export function disableAlarms (config: DeviceConfig, input: { all?: boolean, hour?: number, minute?: number },
  now = new Date()): SkillResult<{ disabled: Alarm[] }> {
  const counter = revisionCounter(config)
  const enabledItems = config.settings.alarms.items.filter(alarm => alarm.enabled)

  let targets: Alarm[]
  if (input.all === true) {
    targets = enabledItems
  } else if (input.hour !== undefined && input.minute !== undefined) {
    const alarmTime = enabledAlarmTimeSec(input.hour, input.minute)
    targets = enabledItems.filter(alarm => alarm.alarmTime === alarmTime)
  } else if (enabledItems.length === 1) {
    // «Выключи будильник» без времени при ровно одном включённом — выключаем
    // его (симметрично single-timer фолбэку в cancelTimers); LLM-подтверждение
    // остаётся правдой вместо ложного при отброшенной директиве
    targets = enabledItems
  } else {
    targets = []
  }

  if (targets.length === 0) {
    if (input.hour !== undefined && input.minute !== undefined) {
      const hhmm = formatClock(enabledAlarmTimeSec(input.hour, input.minute))
      return { ok: false, text: FALLBACK.alarmNotFound(hhmm) }
    }
    if (enabledItems.length === 0) {
      return { ok: false, text: FALLBACK.noAlarms() }
    }
    return { ok: false, text: FALLBACK.whichAlarm(describeAlarms(config, now)) }
  }

  for (const alarm of targets) {
    alarm.enabled = false
    alarm.revision = counter()
  }
  pruneDisabledHistory(config)

  return { ok: true, value: { disabled: targets } }
}

// «Ленивое» отключение просроченных разовых (D6, страховка: колонка обычно
// сама шлёт PUT enabled:false). Вызывается при каждом чтении девайса;
// если вернулся непустой список — конфиг нужно сохранить.
export function expireOneShotAlarms (config: DeviceConfig, now: Date): Alarm[] {
  const counter = revisionCounter(config)
  const nowSec = Math.floor(now.getTime() / 1000)
  const expired = config.settings.alarms.items.filter(alarm =>
    alarm.enabled && alarm.weekdays.length === 0 && alarm.firstTime > 0 && alarm.firstTime <= nowSec - 60)

  for (const alarm of expired) {
    alarm.enabled = false
    alarm.revision = counter()
  }
  if (expired.length > 0) {
    pruneDisabledHistory(config)
  }

  return expired
}

// «Отложи будильник» (D5): ищет звенящий/только что звеневший — разовый
// с firstTime в окне [now − 15 мин, now + 1 мин] (включая уже отключённый
// колонкой по PUT — D4), либо повторяющийся, чьё срабатывание в этом окне.
// Разовый сдвигается на ALARM_SNOOZE_SEC, для повторяющегося создаётся
// временная разовая запись; сама повторяющаяся не трогается.
export function postponeAlarm (config: DeviceConfig, now: Date): SkillResult<{ alarm: Alarm, snoozedUntil: number }> {
  const counter = revisionCounter(config)
  const tz = config.settings.general.timezone
  const nowSec = Math.floor(now.getTime() / 1000)
  const windowStart = nowSec - ALARM_RECENT_WINDOW_SEC
  const windowEnd = nowSec + 60

  const inWindow = (epochSec: number): boolean => epochSec > windowStart && epochSec <= windowEnd

  const oneShots = config.settings.alarms.items
    .filter(alarm => alarm.weekdays.length === 0 && alarm.firstTime > 0 && inWindow(alarm.firstTime))
    .toSorted((left, right) => right.firstTime - left.firstTime)
  const oneShot = oneShots.find(alarm => alarm.enabled) ?? oneShots[0]

  const today = zonedTime(now, tz)

  const repeating = config.settings.alarms.items.find(alarm => {
    if (alarm.weekdays.length === 0 || !alarm.enabled) {
      return false
    }
    const todayRing = localEpoch(tz, today.year, today.month, today.day,
      Math.floor(alarm.alarmTime / 3600), Math.floor(alarm.alarmTime / 60) % 60, alarm.alarmTime % 60)
    return inWindow(todayRing) || nextOccurrence(tz, alarm.alarmTime, alarm.weekdays, now) <= windowEnd
  })

  if (!oneShot && !repeating) {
    return { ok: false, text: FALLBACK.noRingingAlarm() }
  }

  if (oneShot) {
    const snoozedUntil = nowSec + ALARM_SNOOZE_SEC
    oneShot.firstTime = snoozedUntil
    oneShot.enabled = true
    oneShot.revision = counter()
    pruneDisabledHistory(config)
    return { ok: true, value: { alarm: oneShot, snoozedUntil } }
  }

  const snoozedUntil = nowSec + ALARM_SNOOZE_SEC
  const ringTime = zonedTime(new Date(snoozedUntil * 1000), tz)
  const snoozeAlarm: Alarm = {
    alarmTime: ringTime.hour * 3600 + ringTime.minute * 60 + ringTime.second,
    enabled: true,
    firstTime: snoozedUntil,
    id: randomUUID(),
    revision: counter(),
    weekdays: []
  }
  config.settings.alarms.items.push(snoozeAlarm)
  pruneDisabledHistory(config)

  return { ok: true, value: { alarm: snoozeAlarm, snoozedUntil } }
}

function describeWeekdays (weekdays: number[]): string {
  const set = [...new Set(weekdays)].toSorted((left, right) => left - right)
  if (sameWeekdays(set, [0, 1, 2, 3, 4, 5, 6])) {
    return 'ежедневно'
  }
  if (sameWeekdays(set, [1, 2, 3, 4, 5])) {
    return 'по будням'
  }
  if (sameWeekdays(set, [0, 6])) {
    return 'по выходным'
  }
  // порядок «с головы недели»: пн … вс
  const ordered = [1, 2, 3, 4, 5, 6, 0].filter(day => set.includes(day))
  return ordered.map(day => WEEKDAYS_SHORT[day]).join(', ')
}

function enabledAlarmTimeSec (hour: number, minute: number): number {
  return hour * 3600 + minute * 60
}

function pruneDisabledHistory (config: DeviceConfig): void {
  const items = config.settings.alarms.items
  const disabled = items.filter(alarm => !alarm.enabled)
    .toSorted((left, right) => left.revision - right.revision)
  const excess = disabled.length - MAX_DISABLED_RECORDS
  if (excess <= 0) {
    return
  }
  const removable = new Set(disabled.slice(0, excess).map(alarm => alarm.id))
  config.settings.alarms.items = items.filter(alarm => !removable.has(alarm.id))
}

function revisionCounter (config: DeviceConfig): () => number {
  return () => ++config.settings.alarms.revision
}

function sameWeekdays (left: number[], right: number[]): boolean {
  const leftSet = [...new Set(left)].toSorted((a, b) => a - b)
  const rightSet = [...new Set(right)].toSorted((a, b) => a - b)
  return leftSet.length === rightSet.length && leftSet.every((day, index) => day === rightSet[index])
}
