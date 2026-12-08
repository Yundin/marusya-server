import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { applyDirectives } from '../src/device-commands'
import { DeviceInfo, DeviceStorage } from '../src/storage/database'
import { getDefaultDeviceConfig } from '../src/storage/defaults'

// Стаб хранилища: только getOrCreate/saveConfig (sqlite на Mac недоступен).
// Повторяет контракт реального DeviceStorage: getOrCreate каждый раз возвращает
// НОВУЮ копию (mapToDeviceInfo заново парсит строку БД) — иначе стейл-объекты
// снаружи applyDirectives не воспроизвести (регресс «громкость откатывается»).
function fakeStorage (): DeviceStorage & { saves: number } {
  const device: DeviceInfo = {
    config: getDefaultDeviceConfig(),
    id: ':c:d:test',
    name: 'Тест'
  }
  const storage = {
    async getOrCreate (): Promise<DeviceInfo> {
      return { config: structuredClone(device.config), id: device.id, name: device.name }
    },
    async saveConfig (fresh: DeviceInfo): Promise<void> {
      device.config = structuredClone(fresh.config)
      storage.saves++
    },
    saves: 0
  }
  return storage as unknown as DeviceStorage & { saves: number }
}

const NOW = new Date('2026-12-06T08:00:00Z') // 12:00 local Asia/Yerevan

describe('applyDirectives', () => {
  it('alarmSet: конфиг изменён, команда — полный список alarms_settings_v1, saveConfig await', async () => {
    const storage = fakeStorage()
    const device = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    const applied = await applyDirectives(storage, device, [
      { hour: 7, minute: 30, type: 'alarmSet' }
    ], NOW)

    assert.strictEqual(applied.textOverride, null)
    assert.strictEqual(applied.commands.length, 1)
    const command = applied.commands[0] as Record<string, unknown>
    assert.strictEqual(command['type'], 'alarms_settings_v1')
    assert.ok(Array.isArray(command['alarms']) && command['alarms'].length === 1)
    assert.ok(storage.saves > 0)
    const saved = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    assert.strictEqual(saved.config.settings.alarms.items.length, 1)
    assert.strictEqual(saved.config.settings.alarms.items[0]?.alarmTime, 27_000)
  })

  it('дубликат будильника не создаёт запись, но команду шлёт', async () => {
    const storage = fakeStorage()
    const device = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    await applyDirectives(storage, device, [{ hour: 7, minute: 30, type: 'alarmSet' }], NOW)
    const savesAfterFirst = storage.saves
    const applied = await applyDirectives(storage, device, [
      { hour: 7, minute: 30, type: 'alarmSet' }
    ], NOW)
    assert.strictEqual(applied.textOverride, null)
    const saved = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    assert.strictEqual(saved.config.settings.alarms.items.length, 1)
    assert.ok(storage.saves >= savesAfterFirst)
  })

  it('alarmDelete несуществующего → textOverride с фолбэком, команд нет', async () => {
    const storage = fakeStorage()
    const device = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    const applied = await applyDirectives(storage, device, [
      { hour: 12, minute: 0, type: 'alarmDelete' }
    ], NOW)
    assert.match(applied.textOverride ?? '', /12:00/)
    assert.strictEqual(applied.commands.length, 0)
  })

  it('timerSet: set_timers_table с полной таблицей; timerCancel — тоже', async () => {
    const storage = fakeStorage()
    const device = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    const set = await applyDirectives(storage, device, [
      { minutes: 2, name: '', type: 'timerSet' }
    ], NOW)
    assert.strictEqual(set.textOverride, null)
    const table = set.commands[0] as Record<string, unknown>
    assert.strictEqual(table['type'], 'set_timers_table')
    assert.strictEqual((table['table'] as unknown[]).length, 1)

    const cancel = await applyDirectives(storage, device, [{ all: true, type: 'timerCancel' }], NOW)
    const emptyTable = cancel.commands[0] as Record<string, unknown>
    assert.strictEqual(emptyTable['type'], 'set_timers_table')
    assert.strictEqual((emptyTable['table'] as unknown[]).length, 0)
    const saved = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    assert.strictEqual(saved.config.timers.items.length, 0)
  })

  it('displayOn: general_settings_v1 (action_text) + pretty_mode, clockEnabled', async () => {
    const storage = fakeStorage()
    const device = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    const applied = await applyDirectives(storage, device, [{ type: 'displayOn' }], NOW)
    assert.strictEqual(applied.commands.length, 2)
    assert.deepStrictEqual(applied.commands[1], { turn_on: false, type: 'pretty_mode' })
    const general = applied.commands[0] as Record<string, unknown>
    assert.strictEqual(general['type'], 'general_settings_v1')
    assert.strictEqual(general['action_text'], '')
    const saved = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    assert.strictEqual(saved.config.settings.general.clockEnabled, true)
  })

  it('nightLightEnable: команда с settings, enabled=true; дубль в wsCommands (WS-пуш)', async () => {
    const storage = fakeStorage()
    const device = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    const applied = await applyDirectives(storage, device, [{ type: 'nightLightEnable' }], NOW)
    const command = applied.commands[0] as { settings: Record<string, unknown>, type: string }
    assert.strictEqual(command['type'], 'night_light_settings_v1')
    assert.strictEqual(command.settings['enabled'], true)
    const saved = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    assert.strictEqual(saved.config.settings.nightLight.enabled, true)
    // прошивка 44.90 применяет ночник только из WS-пуша COMMAND_CONTROL:
    // в командах /phrase/result её игнорирует даже от стока (MITM-эксперимент
    // 08.12.2026) — applyDirectives помечает команду для дублирования в WS
    assert.strictEqual(applied.wsCommands.length, 1)
    assert.strictEqual((applied.wsCommands[0] as Record<string, unknown>)['type'],
      'night_light_settings_v1')
  })

  it('soundSetLevel: volume_control + general_settings_v1 в конце, saveConfig await', async () => {
    const storage = fakeStorage()
    const device = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    const applied = await applyDirectives(storage, device, [{ level: 5, type: 'soundSetLevel' }], NOW)
    assert.strictEqual(applied.commands.length, 2)
    assert.deepStrictEqual(applied.commands[0], { level: 50, type: 'volume_control' })
    assert.strictEqual((applied.commands[1] as Record<string, unknown>)['type'], 'general_settings_v1')
    const saved = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    assert.strictEqual(saved.config.settings.general.masterVolume, 50)
    assert.ok(storage.saves > 0)
  })

  // Регресс: внешний device applyDirectives — стейл (загружен до мьютекса),
  // громкость мутуется в перечитанном fresh. Раньше финальная general_settings_v1
  // собиралась из стейла: колонка получала volume_control(70), следом
  // general_settings_v1(master_volume: 30) и откатывала громкость (баг
  // «громкость 7 — говорит на 3, дисплей 3, в базе 7», 08.12.2026).
  it('soundSetLevel при стейл-device: general_settings_v1 с НОВОЙ громкостью', async () => {
    const storage = fakeStorage()
    const stale = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    stale.config.settings.general.masterVolume = 30
    await storage.saveConfig(stale)

    // «dialog» держит стейл-копию (master 30), applyDirectives перечитывает под
    // мьютексом, меняет громкость — финальная general должна быть с 70
    const staleCopy = structuredClone(stale)
    const applied = await applyDirectives(storage, staleCopy, [{ level: 7, type: 'soundSetLevel' }], NOW)

    assert.deepStrictEqual(applied.commands[0], { level: 70, type: 'volume_control' })
    const general = applied.commands[1] as { settings: Record<string, unknown>, type: string }
    assert.strictEqual(general['type'], 'general_settings_v1')
    assert.strictEqual(general.settings['master_volume'], 70)
    const fresh = await storage.getOrCreate(':c:d:test', getDefaultDeviceConfig())
    assert.strictEqual(fresh.config.settings.general.masterVolume, 70)
  })

  it('без device: bluetooth проходит, конфиг-директивы — фолбэк', async () => {
    const storage = fakeStorage()
    const applied = await applyDirectives(storage, undefined, [
      { type: 'bluetoothEnable' },
      { hour: 7, minute: 30, type: 'alarmSet' }
    ], NOW)
    assert.deepStrictEqual(applied.commands, [{ turn_on: true, type: 'bluetooth_pair' }])
    assert.ok((applied.textOverride ?? '').length > 0)
  })
})
