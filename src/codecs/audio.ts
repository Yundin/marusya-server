import { getLogger } from '../logger'
import { parseOggFile } from './opus-processor'
import { WavStreamDecoder } from './wav-stream'

export interface DecodedAudio {
  sampleRate: number
  pcm: Buffer
}

export class AudioChunkDecoder {
  private wavDecoder: WavStreamDecoder | null = null
  private readonly logger = getLogger<AudioChunkDecoder>()

  feed (chunk: Buffer, format: string): DecodedAudio {
    if (format.startsWith('audio/wav') || (this.wavDecoder !== null && !format.startsWith('audio/ogg'))) {
      this.wavDecoder ??= new WavStreamDecoder()
      return this.wavDecoder.feed(chunk)
    }
    if (format.startsWith('audio/ogg')) {
      if (this.wavDecoder !== null) {
        this.logger.warn('audio format switched from audio/wav to audio/ogg mid-stream; resetting wav decoder')
        this.wavDecoder = null
      }
      const parsed = parseOggFile(chunk)
      if (parsed.head.channelCount !== 1 || parsed.head.sampleRate !== 16_000) {
        throw new Error(`invalid head: ${JSON.stringify(parsed.head)}`)
      }
      return { sampleRate: parsed.head.sampleRate, pcm: parsed.data.subarray(26) }
    }
    throw new Error(`invalid format: ${format}`)
  }
}
