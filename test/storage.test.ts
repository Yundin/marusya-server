import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { DeviceConfig } from '../src/storage/types'

const DEVICE_ID = ':c:d:capsula_mini:test-storage'

describe('DeviceStorage (sqlite; локально скипается — прогон в контейнере, A3)', () => {
  it('новый девайс получает дефолты, старый конфиг без новых ключей парсится', async context => {
    let storageModule
    try {
      storageModule = await import('../src/storage/database')
    } catch {
      // better-sqlite3 — нативный модуль, на Mac не собран (02-implement.md §0)
      context.skip('better-sqlite3 недоступен локально')
      return
    }
    const { DeviceStorage } = storageModule as typeof import('../src/storage/database')
    const { getDefaultDeviceConfig } = await import('../src/storage/defaults')

    const directory = mkdtempSync(path.join(tmpdir(), 'marusya-storage-test-'))
    const storage = new DeviceStorage('', path.join(directory, 'test.sqlite3'))
    await storage.init()
    try {
      // новый девайс: все новые ключи с дефолтами
      const created = await storage.getOrCreate(DEVICE_ID, getDefaultDeviceConfig())
      assert.strictEqual(created.config.settings.alarms.items.length, 0)
      assert.strictEqual(created.config.timers.items.length, 0)
      assert.ok(created.config.settings.nightLight.id.length > 0)
      assert.strictEqual(created.config.settings.nightLight.enabled, false)

      // имитация СТАРОГО конфига (до фич): без alarms/nightLight/timers —
      // deviceConfig.parse при чтении обязан дополнить дефолты, не упасть
      const stripped = structuredClone(getDefaultDeviceConfig()) as unknown as Record<string, unknown>
      const strippedSettings = stripped['settings'] as Record<string, unknown>
      delete strippedSettings['alarms']
      delete strippedSettings['nightLight']
      delete stripped['timers']
      await storage.updateNameAndConfig(DEVICE_ID, 'Старая колонка',
        stripped as unknown as DeviceConfig)

      const devices = await storage.getAll()
      const parsed = devices.find(device => device.id === DEVICE_ID)
      assert.ok(parsed)
      assert.strictEqual(parsed.config.settings.alarms.items.length, 0)
      assert.strictEqual(parsed.config.timers.items.length, 0)
      assert.strictEqual(parsed.config.settings.nightLight.enabled, false)
      assert.ok(parsed.config.settings.nightLight.id.length > 0)

      // round-trip: сохранение будильника и таймера
      parsed.config.settings.alarms.items.push({
        alarmTime: 27_000,
        enabled: true,
        firstTime: 0,
        id: '11111111-1111-4111-8111-111111111111',
        revision: 1,
        weekdays: [1, 2, 3, 4, 5]
      })
      parsed.config.timers.items.push({
        durationSec: 120,
        endsAt: 1_796_542_198,
        id: 1_796_542_078,
        name: ''
      })
      await storage.saveConfig(parsed)

      const reread = await storage.getOrCreate(DEVICE_ID, getDefaultDeviceConfig())
      assert.strictEqual(reread.config.settings.alarms.items.length, 1)
      assert.strictEqual(reread.config.settings.alarms.items[0]?.alarmTime, 27_000)
      assert.strictEqual(reread.config.timers.items.length, 1)
      assert.strictEqual(reread.config.timers.items[0]?.durationSec, 120)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })
})
