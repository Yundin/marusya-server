import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { dayDiff, describeDate, describeDuration, formatClock, formatRemaining, localEpoch, nextOccurrence, zonedTime } from '../src/skills/time'

const TZ = 'Asia/Yerevan' // UTC+4, без перевода часов

function yerevan (isoUtc: string): Date {
  return new Date(isoUtc)
}

describe('zonedTime', () => {
  it('разбирает_wall_time_и_weekday_0_=_воскресенье', () => {
    // 2026-11-26 23:15:40 Yerevan = 19:15:40 UTC, четверг
    const zoned = zonedTime(yerevan('2026-11-26T19:15:40Z'), TZ)
    assert.deepStrictEqual(zoned, {
      day: 26,
      hour: 23,
      minute: 15,
      month: 11,
      second: 40,
      weekday: 4, // четверг
      year: 2026
    })
  })

  it('воскресенье — weekday 0', () => {
    // 2026-11-29 — воскресенье
    const zoned = zonedTime(yerevan('2026-11-29T10:00:00Z'), TZ) // 14:00 local
    assert.strictEqual(zoned.weekday, 0)
  })
})

describe('localEpoch', () => {
  it('обратим к zonedTime', () => {
    const epoch = localEpoch(TZ, 2026, 11, 26, 23, 15, 40)
    assert.strictEqual(epoch, Date.UTC(2026, 10, 26, 19, 15, 40) / 1000)
    assert.deepStrictEqual(zonedTime(new Date(epoch * 1000), TZ), {
      day: 26,
      hour: 23,
      minute: 15,
      month: 11,
      second: 40,
      weekday: 4,
      year: 2026
    })
  })

  it('не падает на дне перевода часов (America/New_York)', () => {
    // 2026-03-08 02:30 local не существует (перевод на 03:00)
    const epoch = localEpoch('America/New_York', 2026, 3, 8, 2, 30, 0)
    const zoned = zonedTime(new Date(epoch * 1000), 'America/New_York')
    assert.strictEqual(typeof epoch, 'number')
    assert.strictEqual(Number.isFinite(epoch), true)
    // кандидат «сдвинут», но остаётся 8 марта ~утра local
    assert.strictEqual(zoned.month, 3)
    assert.strictEqual(zoned.day, 8)
  })
})

describe('nextOccurrence', () => {
  it('15:33 → будильник 10:00 даёт завтра', () => {
    const now = yerevan('2026-11-26T11:33:00Z') // 15:33 local
    const next = nextOccurrence(TZ, 10 * 3600, [], now)
    assert.strictEqual(next, Date.UTC(2026, 10, 27, 6, 0, 0) / 1000) // завтра 10:00 = 06:00 UTC
  })

  it('15:56 → будильник 16:00 даёт сегодня', () => {
    const now = yerevan('2026-11-26T11:56:00Z')
    const next = nextOccurrence(TZ, 16 * 3600, [], now)
    assert.strictEqual(next, Date.UTC(2026, 10, 26, 12, 0, 0) / 1000)
  })

  it('будни: пятница 23:00, будильник 07:00 → понедельник', () => {
    // 2026-11-27 — пятница
    const now = yerevan('2026-11-27T19:00:00Z') // 23:00 local
    const next = nextOccurrence(TZ, 7 * 3600, [1, 2, 3, 4, 5], now)
    // понедельник 2026-11-30 07:00 local = 03:00 UTC
    assert.strictEqual(next, Date.UTC(2026, 10, 30, 3, 0, 0) / 1000)
  })

  it('будни: пятница 06:00, будильник 07:00 → та же пятница', () => {
    const now = yerevan('2026-11-27T02:00:00Z') // 06:00 local
    const next = nextOccurrence(TZ, 7 * 3600, [1, 2, 3, 4, 5], now)
    assert.strictEqual(next, Date.UTC(2026, 10, 27, 3, 0, 0) / 1000)
  })

  it('выходные [0,6]: четверг → суббота', () => {
    // 2026-11-26 — четверг
    const now = yerevan('2026-11-26T07:30:00Z') // 11:30 local
    const next = nextOccurrence(TZ, 7.5 * 3600, [0, 6], now)
    // суббота 2026-11-28 07:30 local = 03:30 UTC
    assert.strictEqual(next, Date.UTC(2026, 10, 28, 3, 30, 0) / 1000)
  })
})

describe('форматирование', () => {
  it('formatClock', () => {
    assert.strictEqual(formatClock(7.5 * 3600), '07:30')
    assert.strictEqual(formatClock(0), '00:00')
    assert.strictEqual(formatClock(86_399), '23:59')
  })

  it('formatRemaining', () => {
    assert.strictEqual(formatRemaining(40), 'меньше минуты')
    assert.strictEqual(formatRemaining(100), '1:40')
    assert.strictEqual(formatRemaining(3900), '1:05:00')
    assert.strictEqual(formatRemaining(-5), 'меньше минуты')
  })

  it('describeDuration', () => {
    assert.strictEqual(describeDuration(20), '20 с')
    assert.strictEqual(describeDuration(120), '2 мин')
    assert.strictEqual(describeDuration(5400), '1 ч 30 мин')
    assert.strictEqual(describeDuration(3600), '1 ч')
  })

  it('describeDate', () => {
    const now = yerevan('2026-11-26T15:33:00Z') // 19:33 local, 26 ноября
    assert.strictEqual(describeDate(Date.UTC(2026, 10, 26, 12) / 1000, TZ, now), 'сегодня')
    assert.strictEqual(describeDate(Date.UTC(2026, 10, 27, 6) / 1000, TZ, now), 'завтра')
    assert.strictEqual(describeDate(Date.UTC(2026, 10, 28, 6) / 1000, TZ, now), 'послезавтра')
    assert.strictEqual(describeDate(Date.UTC(2026, 11, 5, 12) / 1000, TZ, now), '5 декабря')
    assert.strictEqual(describeDate(Date.UTC(2027, 0, 5, 12) / 1000, TZ, now), '5 января 2027')
  })

  it('dayDiff по локальным датам', () => {
    const now = yerevan('2026-11-26T20:00:00Z') // 2026-11-27 00:00 local!
    assert.strictEqual(dayDiff(TZ, Date.UTC(2026, 10, 26, 12) / 1000, now), -1)
    assert.strictEqual(dayDiff(TZ, Date.UTC(2026, 10, 27, 0) / 1000, now), 0)
  })
})
