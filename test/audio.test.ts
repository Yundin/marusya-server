import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AudioChunkDecoder } from '../src/codecs/audio'
import { WavStreamDecoder } from '../src/codecs/wav-stream'

/** Собирает RIFF/WAVE буфер по спецификации (с pad-байтами, extensible и т.п.) */
function buildWav (opts: {
  formatId?: number
  channels?: number
  sampleRate?: number
  bitDepth?: number
  floatingPoint?: boolean
  /** PCM16 mono значения (0..1 / -1..1); конвертируются согласно bitDepth/float */
  samples?: number[]
  /** убрать data-чанк полностью (как в barge-in чанке 0) */
  headerOnly?: boolean
  /** объявить в data-чанке size больше фактического payload */
  declareDataSize?: number
  /** extra-чанки перед data: [id, bytes] */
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
  // samples — уже interleaved (channels учтены вызывающим)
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
    fmtView.setUint16(16, 22, true) // cbSize
    fmtView.setUint16(18, bitDepth, true) // validBits
    fmtView.setUint32(20, channels === 1 ? 0x4 : 0x3, true) // channelMask
    fmtView.setUint16(24, actualFormatId, true) // SubFormat GUID[0..1]
    // остальное — нули (GUID-хвост для PCM/float совпадает с каноническим)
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

    // продолжение — сырой PCM16 без заголовков (как в barge-in шторме)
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
    const frames = 480 // 0.01 s
    const samples = Array.from({ length: frames * 2 }, () => 0.5)
    const chunk = buildWav({ channels: 2, sampleRate: 48000, samples })
    const { sampleRate, pcm } = decoder.feed(chunk)
    assert.equal(sampleRate, 16000)
    const values = toPcm16Values(pcm)
    assert.equal(values.length, 160) // 480 * 16000/48000 / 1 канал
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

  it('continuation до заголовка → ошибка', () => {
    const decoder = new WavStreamDecoder()
    const raw = Buffer.alloc(10)
    assert.throws(() => decoder.feed(raw), /continuation chunk before header/)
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
    const { pcm } = decoder.feed(continuation, 'audio/wav; codecs=opus') // кривой content-type не роняет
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
