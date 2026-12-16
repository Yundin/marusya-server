import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DeviceRuntime, DeviceSnapshot } from '../src/device-state'

describe('DeviceRuntime.set', () => {
  it('частичное событие стирает остальные ключи снапшота (регресс: звон таймера убирал bluetooth из стейта LLM)', () => {
    const runtime = new DeviceRuntime()
    runtime.set('d1', { bluetoothConnected: true, volume: 40 })
    runtime.set('d1', {})
    const snapshot = runtime.get('d1')
    assert.strictEqual(snapshot?.bluetoothConnected, true)
    assert.strictEqual(snapshot?.volume, 40)
  })

  it('частичное обновление перезаписывает только переданные ключи', () => {
    const runtime = new DeviceRuntime()
    runtime.set('d1', { bluetoothConnected: true, micOn: true, volume: 40 })
    runtime.set('d1', { volume: 10 })
    const snapshot = runtime.get('d1')
    assert.strictEqual(snapshot?.bluetoothConnected, true)
    assert.strictEqual(snapshot?.micOn, true)
    assert.strictEqual(snapshot?.volume, 10)
  })

  it('undefined-ключи не затирают прежние значения', () => {
    const runtime = new DeviceRuntime()
    runtime.set('d1', { bluetoothConnected: true })
    runtime.set('d1', { bluetoothConnected: undefined } as unknown as Omit<DeviceSnapshot, 'updatedAt'>)
    assert.strictEqual(runtime.get('d1')?.bluetoothConnected, true)
  })

  it('updatedAt обновляется при каждом set', () => {
    const runtime = new DeviceRuntime()
    runtime.set('d1', { volume: 1 })
    const first = runtime.get('d1')?.updatedAt
    runtime.set('d1', { volume: 2 })
    const second = runtime.get('d1')?.updatedAt
    assert.ok(second! >= first!)
  })

  it('снапшоты разных девайсов независимы', () => {
    const runtime = new DeviceRuntime()
    runtime.set('d1', { volume: 10 })
    runtime.set('d2', { volume: 20 })
    assert.strictEqual(runtime.get('d1')?.volume, 10)
    assert.strictEqual(runtime.get('d2')?.volume, 20)
  })
})
