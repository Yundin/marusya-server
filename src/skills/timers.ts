// Таймеры: чистая логика поверх DeviceConfig (specs/full-feature-set/02-implement.md §3.4).
// Тикает колонка локально; таблица в sqlite — источник для set_timers_table и стейта.

import { DeviceConfig, Timer } from '../storage/types'
import { SkillResult } from './alarms'
import { FALLBACK } from './speech'
import { describeDuration, formatRemaining } from './time'

export const TIMER_LIMIT = 10

const MAX_TIMER_DURATION_SEC = 86_400

export type TimerInput = {
  minutes?: number
  name?: string
  seconds?: number
}

export function activeTimers (config: DeviceConfig, now: Date): Timer[] {
  const nowSec = Math.floor(now.getTime() / 1000)
  // порядок создания = порядок номеров в стейте
  return config.timers.items
    .filter(timer => timer.endsAt > nowSec)
    .toSorted((left, right) => left.id - right.id)
}

export function addTimer (config: DeviceConfig, input: TimerInput, now: Date): SkillResult<Timer> {
  const minutes = input.minutes ?? 0
  const seconds = input.seconds ?? 0
  const durationSec = minutes * 60 + seconds
  if (durationSec <= 0 || durationSec > MAX_TIMER_DURATION_SEC) {
    return { ok: false, text: FALLBACK.timerDuration() }
  }

  if (activeTimers(config, now).length >= TIMER_LIMIT) {
    return { ok: false, text: FALLBACK.timerLimit() }
  }

  const nowSec = Math.floor(now.getTime() / 1000)
  let lastId = 0
  for (const existing of config.timers.items) {
    lastId = Math.max(lastId, existing.id)
  }
  const timer: Timer = {
    durationSec,
    endsAt: nowSec + durationSec,
    id: Math.max(nowSec, lastId + 1),
    name: input.name ?? ''
  }
  config.timers.items.push(timer)

  return { ok: true, value: timer }
}

export function cancelTimers (config: DeviceConfig, input: { all?: boolean, index?: number }, now: Date):
SkillResult<{ cancelled: Timer[], remaining: Timer[] }> {
  const active = activeTimers(config, now)

  let targets: Timer[]
  if (input.all === true) {
    targets = active
  } else if (input.index !== undefined) {
    const timer = input.index >= 1 && input.index <= active.length
      ? active[input.index - 1]
      : undefined
    if (!timer) {
      return {
        ok: false,
        text: FALLBACK.timerNotFound(describeTimers(active, now))
      }
    }
    targets = [timer]
  } else if (active.length === 1) {
    targets = [active[0] as Timer]
  } else if (active.length === 0) {
    return { ok: false, text: FALLBACK.noTimers() }
  } else {
    return { ok: false, text: FALLBACK.whichTimer(describeTimers(active, now)) }
  }

  const cancelledIds = new Set(targets.map(timer => timer.id))
  config.timers.items = config.timers.items.filter(timer => !cancelledIds.has(timer.id))

  return {
    ok: true,
    value: {
      cancelled: targets,
      remaining: activeTimers(config, now)
    }
  }
}

// «1) на 2 мин, осталось 1:40; 2) «чай» на 10 мин, осталось 8:05» (D11 —
// нумерованный список с остатками, как у стока, но без багов текстов)
export function describeTimers (items: Timer[], now: Date): string {
  if (items.length === 0) {
    return 'нет активных таймеров'
  }
  const nowSec = Math.floor(now.getTime() / 1000)
  return items.map((timer, index) => {
    const name = timer.name ? `«${timer.name}» ` : ''
    return `${index + 1}) ${name}на ${describeDuration(timer.durationSec)}, ` +
      `осталось ${formatRemaining(timer.endsAt - nowSec)}`
  }).join('; ')
}

// Удаляет просроченные из config и возвращает их (D2: просроченные не отдавать
// ни в таблице, ни в стейте; пропущенные звонки колонка не репортит).
export function pruneExpired (config: DeviceConfig, now: Date): Timer[] {
  const nowSec = Math.floor(now.getTime() / 1000)
  const expired = config.timers.items.filter(timer => timer.endsAt <= nowSec)
  if (expired.length === 0) {
    return []
  }
  const expiredIds = new Set(expired.map(timer => timer.id))
  config.timers.items = config.timers.items.filter(timer => !expiredIds.has(timer.id))
  return expired
}

export function timersDirective (items: Timer[]): { table: Record<string, unknown>[], type: 'set_timers_table' } {
  return {
    table: items.map(timer => ({
      name: timer.name,
      timer_id: timer.id,
      timestamp: timer.endsAt,
      timestamp_delta: timer.durationSec
    })),
    type: 'set_timers_table'
  }
}
