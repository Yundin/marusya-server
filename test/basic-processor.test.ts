import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { BasicProcessorSession } from '../src/backend/processors/basic'

function fakeWebSocket () {
  const sent: string[] = []
  return {
    sent,
    addEventListener: (_: string, __: () => void) => {},
    send: (data: string, callback?: (error?: Error) => void) => {
      sent.push(data)
      callback?.()
    }
  }
}

describe('BasicProcessorBackendSession.prepare', () => {
  it('шлёт directiveFunctions и autoClose: false по опции', async () => {
    const ws = fakeWebSocket()
    const session = new BasicProcessorSession(ws as unknown as import('ws').WebSocket)
    await session.prepare({}, { autoClose: false })
    assert.strictEqual(ws.sent.length, 1)
    const payload = JSON.parse(ws.sent[0]!)
    assert.strictEqual(payload.type, 'prepare')
    assert.deepEqual(payload.data.directiveFunctions, {})
    assert.strictEqual(payload.data.autoClose, false)
  })

  it('без опции autoClose поле не отправляется — сервер ведёт себя как раньше', async () => {
    const ws = fakeWebSocket()
    const session = new BasicProcessorSession(ws as unknown as import('ws').WebSocket)
    await session.prepare({})
    const payload = JSON.parse(ws.sent[0]!)
    assert.strictEqual(payload.type, 'prepare')
    assert.ok(!('autoClose' in payload.data))
  })
})
