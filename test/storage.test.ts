import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

describe('DeviceStorage (sqlite; локально скипается — прогон в контейнере)', () => {
  it('round-trip: создание, сохранение, чтение конфига', async context => {
    let storageModule
    try {
      storageModule = await import('../src/storage/database')
    } catch {
      context.skip('better-sqlite3 недоступен локально')
      return
    }
    const { DeviceStorage } = storageModule as typeof import('../src/storage/database')
    const { getDefaultDeviceConfig } = await import('../src/storage/defaults')

    const DEVICE_ID = ':c:d:capsula_mini:test-storage'
    const directory = mkdtempSync(path.join(tmpdir(), 'marusya-storage-test-'))
    const storage = new DeviceStorage('', path.join(directory, 'test.sqlite3'))
    await storage.init()
    try {
      const created = await storage.getOrCreate(DEVICE_ID, getDefaultDeviceConfig())
      assert.strictEqual(created.id, DEVICE_ID)

      created.config.settings.general.masterVolume = 42
      await storage.saveConfig(created)

      const devices = await storage.getAll()
      const reread = devices.find(device => device.id === DEVICE_ID)
      assert.ok(reread)
      assert.strictEqual(reread.config.settings.general.masterVolume, 42)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })
})


const DEVICE_ID = ':c:d:capsula_mini:test-storage'

describe('DeviceStorage устойчивость', () => {
  it('битая строка конфига не роняет устройство — fallback на дефолты', async context => {
    let storageModule
    try {
      storageModule = await import('../src/storage/database')
    } catch {
      context.skip('better-sqlite3 недоступен локально')
      return
    }
    const { DeviceStorage } = storageModule as typeof import('../src/storage/database')
    const { getDefaultDeviceConfig } = await import('../src/storage/defaults')
    const require = createRequire(import.meta.url)
    const Database = require('better-sqlite3') as new (p: string) => { prepare: (q: string) => { run: (...a: unknown[]) => void }, close: () => void }

    const directory = mkdtempSync(path.join(tmpdir(), 'marusya-storage-broken-'))
    const storage = new DeviceStorage('', path.join(directory, 'broken.sqlite3'))
    await storage.init()
    try {
      await storage.getOrCreate(DEVICE_ID, getDefaultDeviceConfig())
      const raw = new Database(path.join(directory, 'broken.sqlite3'))
      raw.prepare('UPDATE device SET config = ? WHERE id = ?').run('{broken-json', DEVICE_ID)
      raw.close()

      const parsed = await storage.getOrCreate(DEVICE_ID, getDefaultDeviceConfig())
      assert.strictEqual(parsed.config.settings.general.masterVolume, 50)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  it('100 параллельных операций не роняют сторедж (mutex транзакций)', async context => {
    let storageModule
    try {
      storageModule = await import('../src/storage/database')
    } catch {
      context.skip('better-sqlite3 недоступен локально')
      return
    }
    const { DeviceStorage } = storageModule as typeof import('../src/storage/database')
    const { getDefaultDeviceConfig } = await import('../src/storage/defaults')

    const directory = mkdtempSync(path.join(tmpdir(), 'marusya-storage-par-'))
    const storage = new DeviceStorage('', path.join(directory, 'par.sqlite3'))
    await storage.init()
    try {
      const base = await storage.getOrCreate(DEVICE_ID, getDefaultDeviceConfig())
      const jobs: Array<Promise<unknown>> = []
      for (let i = 0; i < 50; i++) {
        const mutated = structuredClone(base)
        mutated.config.settings.general.masterVolume = i % 101
        jobs.push(storage.saveConfig(mutated))
        jobs.push(storage.getOrCreate(DEVICE_ID, getDefaultDeviceConfig()))
        jobs.push(storage.getAll())
      }
      await Promise.all(jobs)
      const devices = await storage.getAll()
      assert.strictEqual(devices.length, 1)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })
})
