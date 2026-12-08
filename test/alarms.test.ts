import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { alarmsDirective, createAlarm, disableAlarms, expireOneShotAlarms } from '../src/skills/alarms'
import { getDefaultDeviceConfig } from '../src/storage/defaults'
import { Alarm, DeviceConfig } from '../src/storage/types'

const TZ = 'Asia/Yerevan' // UTC+4

function at (isoUtc: string): Date {
  return new Date(isoUtc)
}

function configWithAlarms (alarms: Partial<Alarm>[], revision = 100): DeviceConfig {
  const config = getDefaultDeviceConfig()
  config.settings.general.timezone = TZ
  config.settings.alarms.revision = revision
  config.settings.alarms.items = alarms.map(alarm => ({
    alarmTime: 0,
    enabled: false,
    firstTime: 0,
    id: crypto.randomUUID(),
    revision: 0,
    weekdays: [],
    ...alarm
  }))
  return config
}

describe('createAlarm: счётчик ревизий', () => {
  it('изменённая запись получает max(revision)+1, счётчик общий', () => {
    const config = configWithAlarms([{ alarmTime: 36_000, enabled: true, revision: 58, weekdays: [1, 2, 3, 4, 5] }], 58)
    const result = createAlarm(config, { hour: 7, minute: 30 }, at('2026-11-26T11:33:00Z'))
    assert.ok(result.ok)
    assert.strictEqual(result.value.alarm.revision, 59)
    assert.strictEqual(config.settings.alarms.revision, 59)
    // старая запись не тронута
    assert.strictEqual(config.settings.alarms.items[0]?.revision, 58)
  })
})

describe('createAlarm: разовый', () => {
  it('15:33 → будильник 10:00 ставится на завтра, firstTime вычислен', () => {
    const config = configWithAlarms([])
    const result = createAlarm(config, { hour: 10, minute: 0 }, at('2026-11-26T11:33:00Z'))
    assert.ok(result.ok)
    assert.strictEqual(result.value.created, true)
    assert.deepStrictEqual(result.value.alarm.weekdays, [])
    assert.strictEqual(result.value.alarm.firstTime, Date.UTC(2026, 10, 27, 6, 0, 0) / 1000)
    assert.strictEqual(result.value.alarm.enabled, true)
  })

  it('day: today в прошлом → ошибка alarmTimePassed', () => {
    const config = configWithAlarms([])
    const result = createAlarm(config, { day: 'today', hour: 10, minute: 0 }, at('2026-11-26T11:33:00Z'))
    assert.ok(!result.ok)
    assert.match(result.text, /10:00/)
  })

  it('day: tomorrow → завтра 8:00 (now = уже 00:00 local 27-го, завтра = 28-е)', () => {
    const config = configWithAlarms([])
    const result = createAlarm(config, { day: 'tomorrow', hour: 8, minute: 0 }, at('2026-11-26T20:00:00Z'))
    assert.ok(result.ok)
    assert.strictEqual(result.value.alarm.firstTime, Date.UTC(2026, 10, 28, 4, 0, 0) / 1000)
  })

  it('дубликат по firstTime → created: false, новый не создан', () => {
    const firstTime = Date.UTC(2026, 10, 27, 6, 0, 0) / 1000
    const config = configWithAlarms([{ alarmTime: 36_000, enabled: true, firstTime }])
    const result = createAlarm(config, { hour: 10, minute: 0 }, at('2026-11-26T11:33:00Z'))
    assert.ok(result.ok)
    assert.strictEqual(result.value.created, false)
    assert.strictEqual(config.settings.alarms.items.length, 1)
  })
})

describe('createAlarm: повторяющийся', () => {
  it('ежедневный → weekdays 0..6, firstTime 0', () => {
    const config = configWithAlarms([])
    const result = createAlarm(config, { hour: 11, minute: 0, weekdays: [0, 1, 2, 3, 4, 5, 6] }, at('2026-12-06T06:00:00Z'))
    assert.ok(result.ok)
    assert.deepStrictEqual(result.value.alarm.weekdays, [0, 1, 2, 3, 4, 5, 6])
    assert.strictEqual(result.value.alarm.firstTime, 0)
  })

  it('по будням сортируются и дедуплицируются', () => {
    const config = configWithAlarms([])
    const result = createAlarm(config, { hour: 9, minute: 0, weekdays: [3, 1, 3, 5, 2, 4] }, at('2026-12-06T06:00:00Z'))
    assert.ok(result.ok)
    assert.deepStrictEqual(result.value.alarm.weekdays, [1, 2, 3, 4, 5])
  })

  it('дубликат по времени+дням → created: false', () => {
    const config = configWithAlarms([{ alarmTime: 39_600, enabled: true, weekdays: [1, 2, 3, 4, 5] }])
    const result = createAlarm(config, { hour: 11, minute: 0, weekdays: [5, 4, 3, 2, 1] }, at('2026-12-06T06:00:00Z'))
    assert.ok(result.ok)
    assert.strictEqual(result.value.created, false)
    assert.strictEqual(config.settings.alarms.items.length, 1)
  })
})

describe('disableAlarms', () => {
  it('по времени выключает все включённые на это время', () => {
    const config = configWithAlarms([
      { alarmTime: 27_000, enabled: true },
      { alarmTime: 27_000, enabled: false },
      { alarmTime: 27_000, enabled: true },
      { alarmTime: 36_000, enabled: true }
    ])
    const result = disableAlarms(config, { hour: 7, minute: 30 })
    assert.ok(result.ok)
    assert.strictEqual(result.value.disabled.length, 2)
    const enabledLeft = config.settings.alarms.items.filter(alarm => alarm.enabled)
    assert.strictEqual(enabledLeft.length, 1)
    assert.strictEqual(enabledLeft[0]?.alarmTime, 36_000)
  })

  it('all — все включённые', () => {
    const config = configWithAlarms([
      { alarmTime: 27_000, enabled: true },
      { alarmTime: 36_000, enabled: true }
    ])
    const result = disableAlarms(config, { all: true })
    assert.ok(result.ok)
    assert.strictEqual(result.value.disabled.length, 2)
    assert.strictEqual(config.settings.alarms.items.filter(alarm => alarm.enabled).length, 0)
  })

  it('не найдено → alarmNotFound с временем', () => {
    const config = configWithAlarms([{ alarmTime: 27_000, enabled: true }])
    const result = disableAlarms(config, { hour: 12, minute: 0 })
    assert.ok(!result.ok)
    assert.match(result.text, /12:00/)
  })

  it('all при пустом списке → noAlarms', () => {
    const config = configWithAlarms([])
    const result = disableAlarms(config, { all: true })
    assert.ok(!result.ok)
    assert.ok(result.text.length > 0)
  })

  it('{} при ровно одном включённом — выключает его (честный фолбэк)', () => {
    const config = configWithAlarms([
      { alarmTime: 27_000, enabled: true },
      { alarmTime: 36_000, enabled: false }
    ])
    const result = disableAlarms(config, {})
    assert.ok(result.ok)
    assert.strictEqual(result.value.disabled.length, 1)
    assert.strictEqual(config.settings.alarms.items.filter(alarm => alarm.enabled).length, 0)
  })

  it('{} при нескольких — whichAlarm со списком', () => {
    const config = configWithAlarms([
      { alarmTime: 27_000, enabled: true },
      { alarmTime: 36_000, enabled: true }
    ])
    const result = disableAlarms(config, {})
    assert.ok(!result.ok)
    assert.match(result.text, /Какой будильник выключить/)
  })

  it('{} при пустом списке — noAlarms', () => {
    const result = disableAlarms(configWithAlarms([]), {})
    assert.ok(!result.ok)
    assert.match(result.text, /Включённых будильников нет/)
  })
})

describe('createAlarm без времени: честный вопрос', () => {
  it('{} — alarmTimeMissing, конфиг не меняется', () => {
    const config = configWithAlarms([])
    const result = createAlarm(config, {}, at('2026-11-26T11:33:00Z'))
    assert.ok(!result.ok)
    assert.match(result.text, /на какое время/)
    assert.strictEqual(config.settings.alarms.items.length, 0)
  })
})

describe('expireOneShotAlarms', () => {
  it('разовый с firstTime <= now-60 отключается', () => {
    const config = configWithAlarms([
      { alarmTime: 36_000, enabled: true, firstTime: at('2026-11-26T05:00:00Z').getTime() / 1000 },
      { alarmTime: 36_000, enabled: true, firstTime: at('2026-11-26T05:02:30Z').getTime() / 1000 }, // меньше минуты назад — живёт
      { alarmTime: 36_000, enabled: true, firstTime: at('2026-11-26T06:00:00Z').getTime() / 1000 },
      { alarmTime: 36_000, enabled: false, firstTime: at('2026-11-26T03:00:00Z').getTime() / 1000 }
    ])
    const expired = expireOneShotAlarms(config, at('2026-11-26T05:03:00Z'))
    assert.strictEqual(expired.length, 1)
    assert.strictEqual(config.settings.alarms.items[0]?.enabled, false)
    assert.strictEqual(config.settings.alarms.items[1]?.enabled, true)
    assert.strictEqual(config.settings.alarms.items[2]?.enabled, true)
  })

  it('повторяющиеся не отключаются', () => {
    const config = configWithAlarms([{ alarmTime: 36_000, enabled: true, weekdays: [1, 2, 3, 4, 5] }])
    const expired = expireOneShotAlarms(config, at('2026-11-26T05:03:00Z'))
    assert.strictEqual(expired.length, 0)
    assert.strictEqual(config.settings.alarms.items[0]?.enabled, true)
  })
})

describe('alarmsDirective и alarmToWire', () => {
  it('полный список с updated у всех записей и snake_case', () => {
    const config = configWithAlarms([
      { alarmTime: 27_000, enabled: true, revision: 5, weekdays: [1, 2, 3, 4, 5] },
      { alarmTime: 36_000, enabled: false, firstTime: 100, revision: 6 }
    ])
    const directive = alarmsDirective(config, at('2026-11-26T11:33:00Z'))
    assert.strictEqual(directive.type, 'alarms_settings_v1')
    assert.strictEqual(directive.alarms.length, 2)
    for (const alarm of directive.alarms) {
      assert.strictEqual(alarm['updated'], Math.floor(Date.UTC(2026, 10, 26, 11, 33, 0) / 1000))
      assert.ok('alarm_time' in alarm && 'first_time' in alarm && 'weekdays' in alarm)
    }
  })
})
