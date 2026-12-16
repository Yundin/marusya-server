import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AudioChunkDecoder } from '../src/codecs/audio'
import { WavStreamDecoder } from '../src/codecs/wav-stream'

function buildWav (opts: {
  formatId?: number
  channels?: number
  sampleRate?: number
  bitDepth?: number
  floatingPoint?: boolean
  samples?: number[]
  headerOnly?: boolean
  declareDataSize?: number
  extraChunks?: Array<[string, Buffer]>
}): Buffer {
  const {
    formatId = 1,
    channels = 1,
    sampleRate = 16000,
    bitDepth = 16,
    floatingPoint = false,
    samples = [],
    headerOnly = false,
    declareDataSize,
    extraChunks = []
  } = opts

  const bytesPerSample = bitDepth / 8
  const payload = Buffer.alloc(samples.length * bytesPerSample)
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  let pos = 0
  for (const s of samples) {
    if (bitDepth === 16 && !floatingPoint) {
        view.setInt16(pos, Math.round(s * (s < 0 ? 32768 : 32767)), true)
        pos += 2
      } else if (bitDepth === 8) {
        view.setUint8(pos, Math.max(0, Math.min(255, Math.round((s + 1) * 127.5))))
        pos += 1
      } else if (bitDepth === 24) {
        const x = Math.round(s * (s < 0 ? 8388608 : 8388607))
        const u = s < 0 ? x + 0x1000000 : x
        view.setUint8(pos, u & 0xFF)
        view.setUint8(pos + 1, (u >> 8) & 0xFF)
        view.setUint8(pos + 2, (u >> 16) & 0xFF)
        pos += 3
      } else if (bitDepth === 32 && floatingPoint) {
        view.setFloat32(pos, s, true)
        pos += 4
      } else {
        throw new Error('test builder: unsupported combo')
      }
  }

  const extensible = formatId === 0xFFFE
  const fmtPayload = Buffer.alloc(extensible ? 40 : 16)
  const fmtView = new DataView(fmtPayload.buffer)
  const actualFormatId = extensible ? 1 : formatId
  fmtView.setUint16(0, extensible ? 0xFFFE : actualFormatId, true)
  fmtView.setUint16(2, channels, true)
  fmtView.setUint32(4, sampleRate, true)
  fmtView.setUint32(8, sampleRate * channels * bytesPerSample, true)
  fmtView.setUint16(12, channels * bytesPerSample, true)
  fmtView.setUint16(14, bitDepth, true)
  if (extensible) {
    fmtView.setUint16(16, 22, true) 
    fmtView.setUint16(18, bitDepth, true) 
    fmtView.setUint32(20, channels === 1 ? 0x4 : 0x3, true) 
    fmtView.setUint16(24, actualFormatId, true) 
    if (floatingPoint) fmtView.setUint16(24, 3, true)
  }

  const chunks: Buffer[] = []
  chunks.push(headerChunk('fmt ', fmtPayload))
  for (const [id, bytes] of extraChunks) {
    chunks.push(headerChunk(id, bytes))
  }
  if (!headerOnly) {
    const declared = declareDataSize ?? payload.length
    const dataHeader = Buffer.alloc(8)
    dataHeader.write('data', 0, 'latin1')
    dataHeader.writeUInt32LE(declared, 4)
    chunks.push(Buffer.concat([dataHeader, payload]))
  }

  const body = Buffer.concat(chunks)
  const header = Buffer.alloc(12)
  header.write('RIFF', 0, 'latin1')
  header.writeUInt32LE(4 + body.length, 4)
  header.write('WAVE', 8, 'latin1')
  return Buffer.concat([header, body])
}

function headerChunk (id: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.write(id, 0, 'latin1')
  head.writeUInt32LE(payload.length, 4)
  const pad = payload.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0)
  return Buffer.concat([head, payload, pad])
}

function toPcm16Values (pcm: Buffer): number[] {
  const out: number[] = []
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    out.push(pcm.readInt16LE(i))
  }
  return out
}

function assertClose (actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message ?? 'value'}: expected ~${expected}, got ${actual} (tolerance ${tolerance})`
  )
}

describe('WavStreamDecoder', () => {
  it('полный wav в одном чанке декодируется в PCM16', () => {
    const decoder = new WavStreamDecoder()
    const chunk = buildWav({ samples: [0, 0.5, -0.5, 1, -1] })
    const { sampleRate, pcm } = decoder.feed(chunk)
    assert.equal(sampleRate, 16000)
    const values = toPcm16Values(pcm)
    assert.equal(values.length, 5)
    assert.equal(values[0], 0)
    assertClose(values[1]!, 16384, 1)
    assertClose(values[2]!, -16384, 1)
    assertClose(values[3]!, 32767, 1)
    assertClose(values[4]!, -32768, 1)
  })

  it('заголовок без data-чанка → пусто; продолжение (сырой PCM) декодируется с теми же параметрами', () => {
    const decoder = new WavStreamDecoder()
    const header = buildWav({ samples: [], headerOnly: true })
    const first = decoder.feed(header)
    assert.equal(first.pcm.length, 0)

    const continuation = Buffer.alloc(3 * 2)
    continuation.writeInt16LE(16384, 0)
    continuation.writeInt16LE(-16384, 2)
    continuation.writeInt16LE(0, 4)
    const second = decoder.feed(continuation)
    const values = toPcm16Values(second.pcm)
    assert.deepEqual(values, [16384, -16384, 0])
  })

  it('data-чанк с declared size больше факта — режется по факту, хвост дочитывается из продолжения', () => {
    const decoder = new WavStreamDecoder()
    const samples = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 0.25 : -0.25))
    const chunk0 = buildWav({ samples: samples.slice(0, 60), declareDataSize: samples.length })
    const first = decoder.feed(chunk0)
    assert.equal(toPcm16Values(first.pcm).length, 60)

    const rest = Buffer.alloc((samples.length - 60) * 2)
    samples.slice(60).forEach((s, i) => rest.writeInt16LE(Math.round(s * 32767), i * 2))
    const second = decoder.feed(rest)
    assert.equal(toPcm16Values(second.pcm).length, samples.length - 60)
  })

  it('WAVE_FORMAT_EXTENSIBLE (0xFFFE, subFormat PCM) декодируется', () => {
    const decoder = new WavStreamDecoder()
    const chunk = buildWav({ formatId: 0xFFFE, samples: [0.5, -0.5] })
    const { pcm } = decoder.feed(chunk)
    const values = toPcm16Values(pcm)
    assert.equal(values.length, 2)
    assertClose(values[0]!, 16384, 1)
    assertClose(values[1]!, -16384, 1)
  })

  it('48 кГц stereo → downmix + ресемпл до 16 кГц', () => {
    const decoder = new WavStreamDecoder()
    const frames = 480 
    const samples = Array.from({ length: frames * 2 }, () => 0.5)
    const chunk = buildWav({ channels: 2, sampleRate: 48000, samples })
    const { sampleRate, pcm } = decoder.feed(chunk)
    assert.equal(sampleRate, 16000)
    const values = toPcm16Values(pcm)
    assert.equal(values.length, 160) 
    for (const v of values) assertClose(v, 16384, 1)
  })

  it('float32 wav декодируется', () => {
    const decoder = new WavStreamDecoder()
    const chunk = buildWav({ formatId: 3, floatingPoint: true, bitDepth: 32, samples: [0.25, -0.25] })
    const { pcm } = decoder.feed(chunk)
    const values = toPcm16Values(pcm)
    assertClose(values[0]!, 8192, 1)
    assertClose(values[1]!, -8192, 1)
  })

  it('второй RIFF-заголовок с другим fmt → ошибка', () => {
    const decoder = new WavStreamDecoder()
    decoder.feed(buildWav({ samples: [0.5] }))
    assert.throws(() => decoder.feed(buildWav({ channels: 2, sampleRate: 48000, samples: [0.5, 0.5] })), /fmt changed/)
  })

  it('мусор ≥12 байт без RIFF до заголовка → ошибка', () => {
    const decoder = new WavStreamDecoder()
    const raw = Buffer.alloc(16)
    assert.throws(() => decoder.feed(raw), /not a RIFF|continuation|garbage/i)
  })

  it('24-bit декодируется', () => {
    const decoder = new WavStreamDecoder()
    const chunk = buildWav({ bitDepth: 24, samples: [0.5, -0.5] })
    const { pcm } = decoder.feed(chunk)
    const values = toPcm16Values(pcm)
    assertClose(values[0]!, 16384, 1)
    assertClose(values[1]!, -16384, 1)
  })
})


describe('WavStreamDecoder: разрезанный заголовок и выравнивание фреймов', () => {
  it('заголовок и данные, разрезанные по одному байту, декодируются без потерь', () => {
    const wav = buildWav({ samples: [0.1, -0.2, 0.3, -0.4, 0.5] })
    const reference = new WavStreamDecoder().feed(wav).pcm
    const decoder = new WavStreamDecoder()
    const collected: Buffer[] = []
    for (let i = 0; i < wav.length; i++) {
      collected.push(decoder.feed(wav.subarray(i, i + 1)).pcm)
    }
    assert.deepEqual(Buffer.concat(collected), reference)
    assert.equal(toPcm16Values(reference).length, 5)
  })

  it('fmt-чанк, разрезанный ровно посередине, декодируется', () => {
    const wav = buildWav({ samples: [0.25, -0.25] })
    const reference = new WavStreamDecoder().feed(wav).pcm
    const decoder = new WavStreamDecoder()
    const cut = 8 + 12 + 4
    const a = decoder.feed(wav.subarray(0, cut)).pcm
    const b = decoder.feed(wav.subarray(cut)).pcm
    assert.deepEqual(Buffer.concat([a, b]), reference)
  })

  it('хвост чанка не кратен фрейму — carry переносится, десинка нет', () => {
    const decoder = new WavStreamDecoder()
    const full = buildWav({ samples: [60 / 32768, 70 / 32768, 80 / 32768] })
    const payloadStart = full.length - 6
    const first = Buffer.concat([full.subarray(0, payloadStart), full.subarray(payloadStart, payloadStart + 3)])
    const collected: Buffer[] = [decoder.feed(first).pcm]
    collected.push(decoder.feed(full.subarray(payloadStart + 3)).pcm)
    const values = toPcm16Values(Buffer.concat(collected))
    assert.deepEqual(values, [60, 70, 80])
  })

  it('заниженный declared data size — данные после него не теряются', () => {
    const wav = buildWav({ samples: [0.1, -0.1, 0.2, -0.2], declareDataSize: 2 })
    const { pcm } = new WavStreamDecoder().feed(wav)
    assert.equal(toPcm16Values(pcm).length, 4)
  })
})

describe('AudioChunkDecoder', () => {
  it('роутит audio/wav в стримовый декодер', () => {
    const decoder = new AudioChunkDecoder()
    const { pcm } = decoder.feed(buildWav({ samples: [0.5, -0.5] }), 'audio/wav')
    assert.equal(toPcm16Values(pcm).length, 2)
  })

  it('после входа в wav-режим чанки без явного wav-format трактуются как продолжение', () => {
    const decoder = new AudioChunkDecoder()
    decoder.feed(buildWav({ samples: [], headerOnly: true }), 'audio/wav')
    const continuation = Buffer.alloc(2)
    continuation.writeInt16LE(16384, 0)
    const { pcm } = decoder.feed(continuation, 'audio/wav; codecs=opus') 
    assert.equal(toPcm16Values(pcm).length, 1)
  })

  it('audio/ogg маршрутизируется мимо wav-декодера (мусорный чанк → ошибка парсера, не TypeError)', () => {
    const decoder = new AudioChunkDecoder()
    assert.throws(() => decoder.feed(Buffer.from('not an ogg file at all'), 'audio/ogg; codecs=opus'))
  })

  it('неизвестный формат → ошибка', () => {
    const decoder = new AudioChunkDecoder()
    assert.throws(() => decoder.feed(Buffer.alloc(10), 'audio/mp3'), /invalid format/)
  })
})
