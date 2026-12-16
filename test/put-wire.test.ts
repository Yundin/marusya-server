import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { alarmWireType, generalConfigType, nightLightPutType } from '../src/vc-api'
import { getDefaultDeviceConfig } from '../src/storage/defaults'
import { deviceConfig } from '../src/storage/types'

describe('PUT wire schemas', () => {
  it('alarm_time клампится в инварианты storage: float/neg/out-of-range', () => {
    const cases: Array<[number, number]> = [[86_400, 86_399], [-5, 0], [123.7, 124], [25_200, 25_200]]
    for (const [input, expected] of cases) {
      const parsed = alarmWireType.parse({
        alarm_time: input,
        enabled: true,
        first_time: 0,
        id: '11111111-1111-4111-8111-111111111111',
        revision: 1,
        weekdays: []
      })
      assert.strictEqual(parsed.alarm_time, expected, String(input))
    }
  })

  it('first_time/revision округляются до int', () => {
    const parsed = alarmWireType.parse({
      alarm_time: 0,
      enabled: true,
      first_time: -17.9,
      id: '11111111-1111-4111-8111-111111111111',
      revision: 3.2,
      weekdays: []
    })
    assert.strictEqual(parsed.first_time, 0)
    assert.strictEqual(parsed.revision, 3)
  })

  it('first_time живёт до 2100 года: кламп 4102444800, не 2^31', () => {
    const parsed = alarmWireType.parse({
      alarm_time: 0,
      enabled: true,
      first_time: 5_000_000_000,
      id: '11111111-1111-4111-8111-111111111111',
      revision: 1,
      weekdays: []
    })
    assert.strictEqual(parsed.first_time, 4_102_444_800)
  })

  it('nightLight speed клампится в 0..100, revision становится int', () => {
    const parsed = nightLightPutType.parse({ speed: 101, revision: 2.5 })
    assert.strictEqual(parsed.speed, 100)
    assert.strictEqual(parsed.revision, 3)
    const low = nightLightPutType.parse({ speed: -3 })
    assert.strictEqual(low.speed, 0)
  })

  it('master_volume клампится в 0..100', () => {
    assert.strictEqual(generalConfigType.parse({ master_volume: 250 }).master_volume, 100)
    assert.strictEqual(generalConfigType.parse({ master_volume: -1 }).master_volume, 0)
    assert.strictEqual(generalConfigType.parse({ master_volume: 42.6 }).master_volume, 43)
  })

  it('Infinity в PUT отклоняется схемой, а не доезжает до jsonb', () => {
    assert.strictEqual(alarmWireType.safeParse({
      alarm_time: Number.POSITIVE_INFINITY,
      enabled: true,
      first_time: 0,
      id: '11111111-1111-4111-8111-111111111111',
      revision: 1,
      weekdays: []
    }).success, false)
    assert.strictEqual(generalConfigType.safeParse({ master_volume: Number.POSITIVE_INFINITY }).success, false)
    assert.strictEqual(nightLightPutType.safeParse({ speed: Number.NaN }).success, false)
  })

  it('разобранный PUT-конфиг проходит storage-схему deviceConfig.parse', () => {
    const alarm = alarmWireType.parse({
      alarm_time: 1e9,
      enabled: true,
      first_time: 1e300,
      id: '11111111-1111-4111-8111-111111111111',
      revision: 2.9,
      weekdays: [1]
    })
    const config = getDefaultDeviceConfig()
    config.settings.alarms.items.push({
      alarmTime: alarm.alarm_time,
      enabled: alarm.enabled,
      firstTime: alarm.first_time,
      id: alarm.id,
      revision: alarm.revision,
      weekdays: alarm.weekdays
    })
    const volume = generalConfigType.parse({ master_volume: 250 })
    config.settings.general.masterVolume = volume.master_volume ?? config.settings.general.masterVolume
    const night = nightLightPutType.parse({ speed: 55.5, revision: 9.1 })
    config.settings.nightLight.speed = night.speed ?? config.settings.nightLight.speed
    config.settings.nightLight.revision = night.revision ?? config.settings.nightLight.revision
    const parsed = deviceConfig.parse(config)
    assert.strictEqual(parsed.settings.alarms.items[0]?.alarmTime, 86_399)
    assert.strictEqual(parsed.settings.general.masterVolume, 100)
    assert.strictEqual(parsed.settings.nightLight.speed, 56)
  })
})
