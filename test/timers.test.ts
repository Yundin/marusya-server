import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { activeTimers, addTimer, TIMER_LIMIT, timersDirective } from '../src/skills/timers'
import { cancelTimers, describeTimers, pruneExpired } from '../src/skills/timers'
import { getDefaultDeviceConfig } from '../src/storage/defaults'
import { DeviceConfig, Timer } from '../src/storage/types'

const TZ = 'Asia/Yerevan'

// база для «относительных» таймеров: nowSec = 1000
const T0 = '1970-01-01T00:16:40Z'

function at (isoUtc: string): Date {
  return new Date(isoUtc)
}

function emptyConfig (): DeviceConfig {
  const config = getDefaultDeviceConfig()
  config.settings.general.timezone = TZ
  config.timers.items = []
  return config
}

function timerWith (overrides: Partial<Timer>): Timer {
  return { durationSec: 60, endsAt: 0, id: 0, name: '', ...overrides }
}

describe('addTimer', () => {
  it('монотонный id даже при двух таймерах в одну секунду', () => {
    const config = emptyConfig()
    const now = at('2026-12-06T08:00:00Z')
    const first = addTimer(config, { minutes: 2 }, now)
    const second = addTimer(config, { minutes: 3 }, now)
    assert.ok(first.ok && second.ok)
    if (first.ok && second.ok) {
      assert.strictEqual(second.value.id, first.value.id + 1)
    }
  })

  it('id как у стока — unix-сек создания', () => {
    const config = emptyConfig()
    const result = addTimer(config, { minutes: 2 }, at('2026-12-06T08:00:00Z'))
    assert.ok(result.ok)
    if (result.ok) {
      assert.strictEqual(result.value.id, Date.UTC(2026, 11, 6, 8, 0, 0) / 1000)
      assert.strictEqual(result.value.endsAt, result.value.id + 120)
    }
  })

  it('полтора часа → 5400 с, имя сохраняется', () => {
    const config = emptyConfig()
    const result = addTimer(config, { minutes: 90, name: 'чай' }, at('2026-12-06T08:00:00Z'))
    assert.ok(result.ok)
    if (result.ok) {
      assert.strictEqual(result.value.durationSec, 5400)
      assert.strictEqual(result.value.name, 'чай')
    }
  })

  it('ноль секунд и больше суток → ошибка', () => {
    const config = emptyConfig()
    const zero = addTimer(config, {}, at('2026-12-06T08:00:00Z'))
    assert.ok(!zero.ok)
    const huge = addTimer(config, { minutes: 2000 }, at('2026-12-06T08:00:00Z'))
    assert.ok(!huge.ok)
  })
})

describe('лимит таймеров', () => {
  it('TIMER_LIMIT = 10 enforced снаружи (в applyDirectives), здесь — константа', () => {
    assert.strictEqual(TIMER_LIMIT, 10)
  })
})

describe('activeTimers и нумерация', () => {
  it('порядок по id, просроченные не входят', () => {
    const config = emptyConfig()
    config.timers.items = [
      timerWith({ durationSec: 300, endsAt: 1000, id: 10 }),
      timerWith({ durationSec: 300, endsAt: 500, id: 11 }),
      timerWith({ durationSec: 300, endsAt: 2000, id: 12 })
    ]
    const active = activeTimers(config, at(T0)) // nowSec = 1000
    assert.deepStrictEqual(active.map(timer => timer.id), [12])
  })
})

function configWithTwo (): DeviceConfig {
  const config = emptyConfig()
  config.timers.items = [
    timerWith({ durationSec: 120, endsAt: 1800, id: 100, name: '' }),
    timerWith({ durationSec: 600, endsAt: 3800, id: 200, name: 'чай' })
  ]
  return config
}

describe('cancelTimers', () => {
  const now = at(T0)

  it('по индексу (1-based)', () => {
    const config = configWithTwo()
    const result = cancelTimers(config, { index: 1 }, now)
    assert.ok(result.ok)
    if (result.ok) {
      assert.strictEqual(result.value.cancelled[0]?.id, 100)
      assert.deepStrictEqual(result.value.remaining.map(timer => timer.id), [200])
    }
    assert.deepStrictEqual(config.timers.items.map(timer => timer.id), [200])
  })

  it('все', () => {
    const config = configWithTwo()
    const result = cancelTimers(config, { all: true }, now)
    assert.ok(result.ok)
    assert.strictEqual(config.timers.items.length, 0)
  })

  it('без аргументов и один таймер — отменяет его', () => {
    const config = configWithTwo()
    config.timers.items = [timerWith({ endsAt: 3800, id: 200 })]
    const result = cancelTimers(config, {}, now)
    assert.ok(result.ok)
    assert.strictEqual(config.timers.items.length, 0)
  })

  it('без аргументов и несколько — whichTimer со списком', () => {
    const config = configWithTwo()
    const result = cancelTimers(config, {}, now)
    assert.ok(!result.ok)
    assert.match(result.text, /Какой таймер/)
    assert.match(result.text, /чай/)
  })

  it('без аргументов и ноль — noTimers', () => {
    const config = emptyConfig()
    const result = cancelTimers(config, {}, now)
    assert.ok(!result.ok)
    assert.match(result.text, /Активных таймеров нет/)
  })

  it('индекс вне диапазона — timerNotFound', () => {
    const config = configWithTwo()
    const result = cancelTimers(config, { index: 3 }, now)
    assert.ok(!result.ok)
    assert.match(result.text, /не нашла/i)
  })
})

describe('pruneExpired', () => {
  it('удаляет только просроченные и возвращает их', () => {
    const config = emptyConfig()
    config.timers.items = [
      timerWith({ endsAt: 500, id: 1 }),
      timerWith({ endsAt: 1500, id: 2 })
    ]
    const removed = pruneExpired(config, at(T0))
    assert.deepStrictEqual(removed.map(timer => timer.id), [1])
    assert.deepStrictEqual(config.timers.items.map(timer => timer.id), [2])
  })

  it('на пустом — пустой список, без мутаций', () => {
    const config = emptyConfig()
    const removed = pruneExpired(config, at(T0))
    assert.strictEqual(removed.length, 0)
  })
})

describe('describeTimers и timersDirective', () => {
  it('нумерованный список с именем и остатком', () => {
    const items = [
      timerWith({ durationSec: 120, endsAt: 2000, id: 1 }),
      timerWith({ durationSec: 600, endsAt: 3985, id: 2, name: 'чай' })
    ]
    const text = describeTimers(items, at(T0)) // nowSec = 1000
    assert.match(text, /^1\)/)
    assert.match(text, /осталось 16:40/)
    assert.match(text, /«чай»/)
    assert.match(text, /осталось 49:45/)
  })

  it('пустой список', () => {
    assert.match(describeTimers([], at(T0)), /нет активных таймеров/)
  })

  it('timersDirective — форма провода как у стока', () => {
    const directive = timersDirective([timerWith({ durationSec: 120, endsAt: 1_795_088_163, id: 1_795_088_043, name: '' })])
    assert.strictEqual(directive.type, 'set_timers_table')
    assert.deepStrictEqual(directive.table, [
      { name: '', timer_id: 1_795_088_043, timestamp: 1_795_088_163, timestamp_delta: 120 }
    ])
  })
})
