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
  sampleRate: number
  pcm: Buffer
}

const EMPTY: DecodedChunk = { sampleRate: OUTPUT_SAMPLE_RATE, pcm: Buffer.alloc(0) }

export class WavStreamDecoder {
  private fmt: WavFmt | null = null
  private headerBuf: Buffer | null = null
  private carry: Buffer = Buffer.alloc(0)
  private headerLogged = false
  private readonly logger = getLogger<WavStreamDecoder>()

  feed (chunk: Buffer): DecodedChunk {
    if (chunk.length === 0) {
      return EMPTY
    }
    if (this.headerBuf !== null) {
      this.headerBuf = Buffer.concat([this.headerBuf, chunk])
      return this.consumeHeader()
    }
    if (startsWithRiff(chunk)) {
      this.headerBuf = Buffer.alloc(0)
      this.carry = Buffer.alloc(0)
      this.headerBuf = Buffer.concat([this.headerBuf, chunk])
      return this.consumeHeader()
    }
    if (this.fmt === null) {
      if (chunk.length >= 12) {
        throw new Error('wav: not a RIFF/WAVE stream')
      }
      this.headerBuf = Buffer.alloc(0)
      this.headerBuf = Buffer.concat([this.headerBuf, chunk])
      return EMPTY
    }
    return this.feedPayload(chunk)
  }

  private consumeHeader (): DecodedChunk {
    const buf = this.headerBuf!
    if (buf.length < 12) {
      return EMPTY
    }
    if (!startsWithRiff(buf)) {
      throw new Error('wav: not a RIFF/WAVE stream')
    }
    const riffSize = buf.readUInt32LE(4)
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    let pos = 12
    while (true) {
      if (pos + 8 > buf.length) {
        return EMPTY
      }
      const type = buf.toString('latin1', pos, pos + 4)
      const size = view.getUint32(pos + 4, true)
      const body = pos + 8
      if (type === 'data') {
        if (this.fmt === null) {
          throw new Error('wav: data chunk before fmt chunk')
        }
        const payload = buf.subarray(body)
        this.headerBuf = null
        return this.feedPayload(payload)
      }
      if (type === 'fmt ') {
        if (size < 16) {
          throw new Error('wav: fmt chunk too small')
        }
        if (body + size > buf.length) {
          return EMPTY
        }
        const parsed = parseFmt(view, body, size)
        if (this.fmt === null) {
          this.fmt = parsed
        } else if (!sameFmt(this.fmt, parsed)) {
          throw new Error(`wav: fmt changed mid-stream: ${describeFmt(this.fmt)} -> ${describeFmt(parsed)}`)
        }
        if (!this.headerLogged) {
          this.headerLogged = true
          this.logger.debug(`wav stream header: ${describeFmt(this.fmt)}`)
        }
      }
      if (body + size > buf.length) {
        return EMPTY
      }
      pos = body + size + (size % 2)
      if (this.fmt !== null && pos >= 8 + riffSize) {
        this.headerBuf = null
        return EMPTY
      }
    }
  }

  private feedPayload (chunk: Buffer): DecodedChunk {
    if (startsWithRiff(chunk)) {
      this.headerBuf = Buffer.alloc(0)
      this.carry = Buffer.alloc(0)
      this.headerBuf = Buffer.concat([this.headerBuf, chunk])
      return this.consumeHeader()
    }
    const fmt = this.fmt!
    const blockSize = fmt.channels * (fmt.bitDepth / 8)
    const merged = this.carry.length === 0 ? chunk : Buffer.concat([this.carry, chunk])
    const frames = Math.floor(merged.length / blockSize)
    if (frames === 0) {
      this.carry = Buffer.from(merged)
      return EMPTY
    }
    const usable = merged.subarray(0, frames * blockSize)
    this.carry = Buffer.from(merged.subarray(usable.length))
    return this.decodePayload(usable)
  }

  private decodePayload (payload: Buffer): DecodedChunk {
    if (payload.length === 0) {
      return EMPTY
    }
    const fmt = this.fmt!
    const mono = decodeSamples(payload, fmt)
    const resampled = resampleTo16k(mono, fmt.sampleRate)
    return { sampleRate: OUTPUT_SAMPLE_RATE, pcm: floatToPcm16(resampled) }
  }
}

function startsWithRiff (chunk: Buffer): boolean {
  return chunk.length >= 12 &&
    chunk.toString('latin1', 0, 4) === 'RIFF' &&
    chunk.toString('latin1', 8, 12) === 'WAVE'
}

function parseFmt (view: DataView, body: number, size: number): WavFmt {
  let formatId = view.getUint16(body, true)
  if (formatId === EXTENSIBLE_FORMAT_ID) {
    if (size < 40) {
      throw new Error('wav: extensible fmt chunk too small')
    }
    formatId = view.getUint16(body + 24, true)
  }
  return {
    formatId,
    floatingPoint: formatId === FLOAT_FORMAT_ID,
    channels: view.getUint16(body + 2, true),
    sampleRate: view.getUint32(body + 4, true),
    bitDepth: view.getUint16(body + 14, true)
  }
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
