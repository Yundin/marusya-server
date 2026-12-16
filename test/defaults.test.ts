import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { getDefaultDeviceConfig } from '../src/storage/defaults'
import { deviceConfig } from '../src/storage/types'

describe('deviceConfig (миграция старых конфигов)', () => {
  it('новый конфиг содержит секции фич с дефолтами', () => {
    const config = getDefaultDeviceConfig()
    assert.strictEqual(config.settings.alarms.items.length, 0)
    assert.strictEqual(config.timers.items.length, 0)
    assert.ok(config.settings.nightLight.id.length > 0)
    assert.strictEqual(config.settings.nightLight.enabled, false)
  })

  it('старый конфиг без новых ключей дополняется дефолтами, не падает', () => {
    const stripped = getDefaultDeviceConfig() as unknown as Record<string, unknown>
    const settings = stripped['settings'] as Record<string, unknown>
    delete settings['alarms']
    delete settings['nightLight']
    delete stripped['timers']

    const parsed = deviceConfig.parse(stripped)
    assert.strictEqual(parsed.settings.alarms.items.length, 0)
    assert.strictEqual(parsed.timers.items.length, 0)
    assert.strictEqual(parsed.settings.nightLight.enabled, false)
    assert.ok(parsed.settings.nightLight.id.length > 0)
  })

  it('round-trip: будильник и таймер валидируются schema-ой', () => {
    const config = getDefaultDeviceConfig()
    config.settings.alarms.items.push({
      alarmTime: 27_000,
      enabled: true,
      firstTime: 0,
      id: '11111111-1111-4111-8111-111111111111',
      revision: 1,
      weekdays: [1, 2, 3, 4, 5]
    })
    config.timers.items.push({
      durationSec: 120,
      endsAt: 1_796_542_198,
      id: 1_796_542_078,
      name: ''
    })
    const parsed = deviceConfig.parse(config)
    assert.strictEqual(parsed.settings.alarms.items[0]?.alarmTime, 27_000)
    assert.strictEqual(parsed.timers.items[0]?.durationSec, 120)
  })
})
