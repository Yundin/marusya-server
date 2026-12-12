/**
 * Стримовый декодер audio/wav для фраз, приходящих потоком PCM-чанков
 * (barge-in: пользователь говорит поверх играющего TTS/звона).
 *
 * Наблюдаемый формат колонки: чанк 0 несёт RIFF-заголовок (иногда вместе с
 * первыми данными), последующие чанки — сырой PCM без заголовков.
 * node-wav decode() на таких чанках возвращает undefined / бросает
 * 'Invalid WAV file' и читает за пределами буфера (объявленный size vs факт) —
 * поэтому парсер свой и строго ограничен фактической длиной чанка.
 *
 * Выход всегда PCM16 mono 16 kHz (стерео микшируется, частота ресемплится
 * линейно) — gigam принимает только 16 кГц (base_sample_rate).
 */

import { getLogger } from '../logger'

const OUTPUT_SAMPLE_RATE = 16_000
const FLOAT_FORMAT_ID = 0x0003
const EXTENSIBLE_FORMAT_ID = 0xFFFE

export interface WavFmt {
  formatId: number
  floatingPoint: boolean
  channels: number
  sampleRate: number
  bitDepth: number
}

export interface DecodedChunk {
  /** всегда OUTPUT_SAMPLE_RATE после конвертации */
  sampleRate: number
  /** PCM16 mono 16 kHz; пустой буфер — данных в этом чанке не было */
  pcm: Buffer
}

interface WavHeaderParseResult {
  fmt: WavFmt | null
  dataOffset: number | null
  declaredDataSize: number | null
}

export class WavStreamDecoder {
  private fmt: WavFmt | null = null
  private headerLogged = false
  private readonly logger = getLogger<WavStreamDecoder>()

  feed (chunk: Buffer): DecodedChunk {
    if (chunk.length === 0) {
      return { sampleRate: OUTPUT_SAMPLE_RATE, pcm: Buffer.alloc(0) }
    }

    if (isWavHeaderStart(chunk)) {
      const parsed = parseWavHeader(chunk)
      if (parsed.fmt === null) {
        throw new Error('wav: RIFF header without fmt chunk')
      }
      if (this.fmt === null) {
        this.fmt = parsed.fmt
      } else if (!sameFmt(this.fmt, parsed.fmt)) {
        throw new Error(`wav: fmt changed mid-stream: ${describeFmt(this.fmt)} -> ${describeFmt(parsed.fmt)}`)
      }
      if (!this.headerLogged) {
        this.headerLogged = true
        this.logger.debug(`wav stream header: ${describeFmt(parsed.fmt)}`)
      }
      if (parsed.dataOffset === null) {
        // заголовок без data-чанка — данные пойдут в следующих чанках
        return { sampleRate: OUTPUT_SAMPLE_RATE, pcm: Buffer.alloc(0) }
      }
      // строго по фактической длине чанка: declared size может врать
      const payload = chunk.subarray(
        parsed.dataOffset,
        Math.min(parsed.dataOffset + parsed.declaredDataSize!, chunk.length)
      )
      return this.decodePayload(payload)
    }

    if (this.fmt === null) {
      throw new Error('wav: continuation chunk before header')
    }
    return this.decodePayload(chunk)
  }

  private decodePayload (payload: Buffer): DecodedChunk {
    if (payload.length === 0) {
      return { sampleRate: OUTPUT_SAMPLE_RATE, pcm: Buffer.alloc(0) }
    }
    const fmt = this.fmt!
    const mono = decodeSamples(payload, fmt)
    const resampled = resampleTo16k(mono, fmt.sampleRate)
    return { sampleRate: OUTPUT_SAMPLE_RATE, pcm: floatToPcm16(resampled) }
  }
}

function isWavHeaderStart (chunk: Buffer): boolean {
  return chunk.length >= 12 &&
    chunk.toString('latin1', 0, 4) === 'RIFF' &&
    chunk.toString('latin1', 8, 12) === 'WAVE'
}

function parseWavHeader (chunk: Buffer): WavHeaderParseResult {
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  let pos = 12 // 'RIFF' + size + 'WAVE'
  let fmt: WavFmt | null = null
  let dataOffset: number | null = null
  let declaredDataSize: number | null = null

  while (pos + 8 <= chunk.length) {
    const type = chunk.toString('latin1', pos, pos + 4)
    const size = view.getUint32(pos + 4, true)
    const body = pos + 8
    if (type === 'fmt ') {
      if (size < 16 || body + 16 > chunk.length) {
        throw new Error('wav: fmt chunk too small')
      }
      let formatId = view.getUint16(body, true)
      if (formatId === EXTENSIBLE_FORMAT_ID) {
        // WAVE_FORMAT_EXTENSIBLE: реальный формат — первые 2 байта SubFormat GUID
        if (size < 40 || body + 40 > chunk.length) {
          throw new Error('wav: extensible fmt chunk too small')
        }
        formatId = view.getUint16(body + 24, true)
      }
      fmt = {
        formatId,
        floatingPoint: formatId === FLOAT_FORMAT_ID,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitDepth: view.getUint16(body + 14, true)
      }
    } else if (type === 'data') {
      if (fmt === null) {
        throw new Error('wav: data chunk before fmt chunk')
      }
      dataOffset = body
      declaredDataSize = size
      break
    }
    // RIFF-чанки выровнены по слову: нечётный size — pad-байт
    pos = body + size + (size % 2)
  }

  return { fmt, dataOffset, declaredDataSize }
}

function decodeSamples (payload: Buffer, fmt: WavFmt): Float32Array {
  const bytesPerSample = fmt.bitDepth / 8
  const blockSize = fmt.channels * bytesPerSample
  const samples = Math.floor(payload.length / blockSize)
  const out = new Float32Array(samples)
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  let pos = 0
  for (let i = 0; i < samples; i++) {
    let acc = 0
    for (let ch = 0; ch < fmt.channels; ch++) {
      acc += readSample(view, pos, fmt)
      pos += bytesPerSample
    }
    out[i] = acc / fmt.channels
  }
  return out
}

function readSample (view: DataView, pos: number, fmt: WavFmt): number {
  switch (fmt.bitDepth) {
    case 8:
      return (view.getUint8(pos) - 128) / 128
    case 16:
      return view.getInt16(pos, true) / 32_768
    case 24: {
      const x = view.getUint8(pos) | (view.getUint8(pos + 1) << 8) | (view.getUint8(pos + 2) << 16)
      const signed = x > 0x800000 ? x - 0x1000000 : x
      return signed / 8_388_608
    }
    case 32:
      return fmt.floatingPoint
        ? view.getFloat32(pos, true)
        : view.getInt32(pos, true) / 2_147_483_648
    default:
      throw new Error(`wav: unsupported bitDepth ${fmt.bitDepth}`)
  }
}

function resampleTo16k (input: Float32Array, srcRate: number): Float32Array {
  if (srcRate === OUTPUT_SAMPLE_RATE) {
    return input
  }
  const outLength = Math.floor(input.length * OUTPUT_SAMPLE_RATE / srcRate)
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i++) {
    const srcPos = i * srcRate / OUTPUT_SAMPLE_RATE
    const i0 = Math.floor(srcPos)
    const i1 = Math.min(i0 + 1, input.length - 1)
    const frac = srcPos - i0
    out[i] = input[i0]! * (1 - frac) + input[i1]! * frac
  }
  return out
}

function floatToPcm16 (input: Float32Array): Buffer {
  const out = Buffer.alloc(input.length * 2)
  for (let i = 0; i < input.length; i++) {
    const v = Math.max(-1, Math.min(1, input[i]!))
    out.writeInt16LE(Math.round(v * (v < 0 ? 32_768 : 32_767)), i * 2)
  }
  return out
}

function sameFmt (a: WavFmt, b: WavFmt): boolean {
  return a.formatId === b.formatId &&
    a.channels === b.channels &&
    a.sampleRate === b.sampleRate &&
    a.bitDepth === b.bitDepth
}

function describeFmt (fmt: WavFmt): string {
  return `formatId=0x${fmt.formatId.toString(16)} channels=${fmt.channels} ` +
    `sampleRate=${fmt.sampleRate} bitDepth=${fmt.bitDepth}` +
    (fmt.floatingPoint ? ' (float)' : '')
}
