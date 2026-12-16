import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Dialog, DialogState } from '../src/dialog'

/** Диалог с подменёнными приватными полями: PROCESSING_VOICE + фейковые сессии */
function makeVoiceDialog (transcribe: (chunk: Buffer, format: string, call: number) => Promise<void>): {
  dialog: Dialog
  calls: Buffer[]
} {
  const dialog = new Dialog({} as unknown as ConstructorParameters<typeof Dialog>[0])
  const calls: Buffer[] = []
  ;(dialog as unknown as { state: DialogState }).state = DialogState.PROCESSING_VOICE
  ;(dialog as unknown as { audioMetadataSession: unknown }).audioMetadataSession = {
    processChunk: async () => {},
    close: () => {},
    finish: async () => ({})
  }
  let call = 0
  ;(dialog as unknown as { sttSession: unknown }).sttSession = {
    transcribeChunk: async (chunk: Buffer, format: string) => {
      call++
      calls.push(chunk)
      await transcribe(chunk, format, call)
    },
    close: () => {},
    setCallback: () => {}
  }
  ;(dialog as unknown as { lastProcessedChunk: number }).lastProcessedChunk = -1
  return { dialog, calls }
}

async function withTimeout<T> (promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

const tick = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 20)) }

describe('processChunk sequencing (§4)', () => {
  it('упавший чанк не замораживает конвейер: индекс продвигается, следующие обрабатываются', async () => {
    let call = 0
    const { dialog } = makeVoiceDialog(async (_chunk, _format, n) => {
      call = n
      if (n === 2) throw new Error('boom: fake parse failure')
    })

    const d = dialog as unknown as { processChunk: (c: Buffer, f: string, i: number) => Promise<void>, lastProcessedChunk: number }
    await withTimeout(d.processChunk(Buffer.from('a'), 'audio/wav', 0), 1000, 'chunk 0')
    await withTimeout(d.processChunk(Buffer.from('b'), 'audio/wav', 1), 1000, 'chunk 1 (failing)')
    assert.equal(call, 2)
    await withTimeout(d.processChunk(Buffer.from('c'), 'audio/wav', 2), 1000, 'chunk 2 — не должен виснуть')
    assert.equal(call, 3)
    assert.equal(d.lastProcessedChunk, 2)
  })

  it('поздний advance после сброса счётчика (EOU) не отравляет следующую фразу', async () => {
    let call = 0
    const { dialog } = makeVoiceDialog(async () => {
      call++
      throw new Error('boom')
    })
    const d = dialog as unknown as {
      processChunk: (c: Buffer, f: string, i: number) => Promise<void>
      lastProcessedChunk: number
      state: DialogState
    }
    d.lastProcessedChunk = 2 // chunk 3 — следующий по порядку

    const p = d.processChunk(Buffer.from('x'), 'audio/wav', 3)
    // EOU прилетает до отработки catch: счётчик сброшен для следующей фразы
    d.state = DialogState.PROCESSING_TEXT
    d.lastProcessedChunk = -1
    await withTimeout(p, 1000, 'failing chunk 3 after utterance end')
    // advance НЕ должен был перезаписать сброс: иначе chunk 0 новой фразы
    // вечно ждал бы index 4 (сценарий «отравленного индекса»)
    assert.equal(d.lastProcessedChunk, -1)
    assert.equal(call, 1)
  })

  it('успешный чанк продвигает индекс (регрессия базового пути)', async () => {
    const { dialog } = makeVoiceDialog(async () => {})
    const d = dialog as unknown as { processChunk: (c: Buffer, f: string, i: number) => Promise<void>, lastProcessedChunk: number }
    await withTimeout(d.processChunk(Buffer.from('a'), 'audio/ogg; codecs=opus', 0), 1000, 'chunk 0')
    assert.equal(d.lastProcessedChunk, 0)
  })
})

describe('wait-loop exit (§4/§6)', () => {
  it('waiter выбрасывается, когда фраза закончилась во время ожидания (EOU)', async () => {
    const { dialog } = makeVoiceDialog(async () => {})
    const d = dialog as unknown as {
      processChunk: (c: Buffer, f: string, i: number) => Promise<void>
      lastProcessedChunk: number
      state: DialogState
      indexUpdatedNotifier: { notifyAll: () => void }
    }
    d.lastProcessedChunk = 5
    const p = withTimeout(d.processChunk(Buffer.from('late'), 'audio/wav', 7), 1000, 'stale chunk 7')
    await tick() // корутина входит в wait-цикл
    d.state = DialogState.PROCESSING_TEXT
    d.lastProcessedChunk = -1
    d.indexUpdatedNotifier.notifyAll() // processText будит waiters
    await p // должен выйти (дропнуть чанк), не зависнуть
  })

  it('close() будит waiting-корутины (§6: очередь не копится в памяти)', async () => {
    const dialog = new Dialog({} as unknown as ConstructorParameters<typeof Dialog>[0])
    let woken = false
    const waiter = (dialog as unknown as { indexUpdatedNotifier: { wait: () => Promise<void> } })
      .indexUpdatedNotifier.wait().then(() => { woken = true })
    assert.equal(woken, false)
    dialog.close()
    await withTimeout(waiter, 500, 'waiter after close')
    assert.equal(woken, true)
  })

  it('stale чанк выбрасывается и при закрытии диалога', async () => {
    const { dialog } = makeVoiceDialog(async () => {})
    const d = dialog as unknown as {
      processChunk: (c: Buffer, f: string, i: number) => Promise<void>
      lastProcessedChunk: number
      state: DialogState
      indexUpdatedNotifier: { notifyAll: () => void }
    }
    d.lastProcessedChunk = 5
    const p = withTimeout(d.processChunk(Buffer.from('late'), 'audio/wav', 7), 1000, 'stale chunk 7 on close')
    await tick()
    dialog.close() // внутри: state=CLOSED + notifyAll
    await p
    assert.equal(d.state, DialogState.CLOSED)
  })
})
