import { Sema } from 'async-sema'

import { AudioMetadataBackend, AudioMetadataBackendSession, ProcessorBackend, ProcessorSession, STTBackend, STTBackendSession, TTSBackend } from './backend/backend'
import { applyDirectives, applyVolumeDirective } from './device-commands'
import { buildReadyToUseState, DeviceRuntime } from './device-state'
import { MARUSYA_DIRECTIVE_FUNCTIONS } from './directive-functions'
import { Directive, directiveCallToDirective } from './directives'
import { getLogger } from './logger'
import { Notifier } from './notifier'
import { expireOneShotAlarms } from './skills/alarms'
import { findStopPhrase, matchVolumeDirective, normalizePhrase, stripWakeWord } from './skills/phrases'
import { FALLBACK } from './skills/speech'
import { pruneExpired } from './skills/timers'
import { DeviceInfo, DeviceStorage } from './storage/database'
import { getDefaultDeviceConfig } from './storage/defaults'
import { withDeviceLock } from './storage/locks'

enum DialogState {
  READY_TO_START_VOICE,
  STARTING_VOICE_PROCESSING,
  PROCESSING_VOICE,
  PROCESSING_TEXT,
  CLOSED
}

export interface DialogProperties {
  audioMetadata: AudioMetadataBackend
  deviceId: string
  processor: ProcessorBackend,
  runtime: DeviceRuntime,
  storage: DeviceStorage,
  stt: STTBackend,
  tts: TTSBackend
}

export type DialogResult = {
  commands: unknown[]
  controls?: unknown[]
  speech: Buffer
  text: null | string,
} & ({
  finished: false
} | {
  finished: true,
  shouldListen: boolean
})

export class Dialog {
  private audioMetadataSession: AudioMetadataBackendSession | undefined

  private readonly chunkProcessingLock = new Sema(1)

  private device: DeviceInfo | undefined

  private readonly indexUpdatedNotifier = new Notifier()

  private lastProcessedChunk: number = -1

  private lastText: string = ''

  private readonly logger = getLogger<Dialog>()

  private openSessionPromise: Promise<ProcessorSession> | undefined

  private processorSesssion: ProcessorSession | undefined

  private responsesQueue: DialogResult[] = []

  private resultChain: Promise<void> = Promise.resolve()

  private state: DialogState = DialogState.READY_TO_START_VOICE

  private sttSession: STTBackendSession | undefined

  private voiceChunks: [Buffer, string, number][] = []

  private voiceFinished: boolean = false

  constructor (private properties: DialogProperties) {}

  close (): void {
    this.sttSession?.close()
    this.audioMetadataSession?.close()
    this.processorSesssion?.close()
    this.lastProcessedChunk = -1
    this.state = DialogState.CLOSED
  }

  getLastAsrResult (): string {
    return this.lastText
  }

  getNextResult (): DialogResult | null {
    if (this.responsesQueue.length === 0) {
      return null
    }
    const item = this.responsesQueue[0]
    this.responsesQueue = this.responsesQueue.slice(1)
    return item ?? null
  }

  async handleEventText (eventText: string): Promise<void> {
    await this.processText(eventText)
  }

  async handleStartVoice (): Promise<void> {
    if (this.state !== DialogState.READY_TO_START_VOICE) {
      throw new Error('not in a state to start voice')
    }
    this.state = DialogState.STARTING_VOICE_PROCESSING

    this.voiceFinished = false

    const [audioMetadataSession, sttSession] = await Promise.all([
      this.properties.audioMetadata.startCapturing(),
      this.properties.stt.startTranscribing()
    ])

    this.audioMetadataSession = audioMetadataSession
    this.sttSession = sttSession

    this.sttSession.setCallback(result => {
      if (result.text) {
        this.lastText = result.text
      }
      if (result.endOfUtt) {
        this.processText(result.text).catch(error => {
          this.logger.warn('failed to process text: ', error)
        })
      }
    })

    for (const [chunk, format, index] of this.voiceChunks) {
      this.processChunk(chunk, format, index).catch(error => {
        this.logger.error('failed to process audio chunk: ', error)
      })
    }
    this.voiceChunks = []

    this.state = DialogState.PROCESSING_VOICE
  }

  handleVoiceChunk (chunk: Buffer, format: string, index: number): boolean {
    if (this.state === DialogState.STARTING_VOICE_PROCESSING) {
      this.voiceChunks.push([chunk, format, index])
      return false
    }

    if (this.state === DialogState.PROCESSING_TEXT) {
      return true
    }

    if (this.state !== DialogState.PROCESSING_VOICE || !this.audioMetadataSession || !this.sttSession) {
      throw new Error('not in a state to handle voice chunk')
    }

    this.processChunk(chunk, format, index).catch(error => {
      this.logger.error('failed to process audio chunk: ', error)
    })

    return this.voiceFinished
  }

  init (): void {
    this.openSessionPromise = this.properties.processor.openSession().then(async session => {
      await session.prepare(MARUSYA_DIRECTIVE_FUNCTIONS, { autoClose: false })
      return session
    })
  }

  async processChunk (chunk: Buffer, format: string, index: number): Promise<void> {
    if (!this.audioMetadataSession || !this.sttSession) {
      throw new Error('not in a state to handle voice chunk')
    }

    while (index !== this.lastProcessedChunk + 1) {
      this.logger.debug(`Waiting for new index: ${index} != ${this.lastProcessedChunk + 1}`)
      await this.indexUpdatedNotifier.wait()
    }

    await this.chunkProcessingLock.acquire()
    try {
      await Promise.all([this.audioMetadataSession.processChunk(chunk, format),
        this.sttSession.transcribeChunk(chunk, format)])
      this.logger.debug(`Processed chunk ${index}`)
      this.lastProcessedChunk = index
      this.indexUpdatedNotifier.notifyAll()
    } finally {
      this.chunkProcessingLock.release()
    }
  }

  private async loadDevice (): Promise<DeviceInfo | undefined> {
    try {
      return await withDeviceLock(this.properties.deviceId, async () => {
        const device = await this.properties.storage.getOrCreate(this.properties.deviceId,
          getDefaultDeviceConfig())
        const now = new Date()
        const expiredAlarms = expireOneShotAlarms(device.config, now)
        const prunedTimers = pruneExpired(device.config, now)
        if (expiredAlarms.length > 0 || prunedTimers.length > 0) {
          await this.properties.storage.saveConfig(device)
        }
        return device
      })
    } catch (error) {
      this.logger.error('failed to load device: ', error)
      return undefined
    }
  }

  private async processLocalVolume (directive: Directive): Promise<void> {
    this.logger.info(`local volume phrase: ${directive.type}`)

    let commands: unknown[] = []
    let text = FALLBACK.storageUnavailable()
    try {
      const applied = await applyVolumeDirective(this.properties.storage, this.device!, [directive])
      commands = applied.commands
      text = applied.text
      this.properties.runtime.set(this.properties.deviceId, { volume: applied.volume })
    } catch (error) {
      this.logger.error('failed to apply local volume directive: ', error)
    }

    let speech = Buffer.from([])
    try {
      const result = await this.properties.tts.synthesize({ text })
      speech = Buffer.from(result.voiceOutput)
    } catch (error) {
      this.logger.error('failed to synthesize local volume speech: ', error)
    }

    this.state = DialogState.CLOSED
    this.responsesQueue.push({
      commands,
      finished: true,
      shouldListen: false,
      speech,
      text
    })
    this.close()
  }

  private async processText (text: string): Promise<void> {
    this.state = DialogState.PROCESSING_TEXT
    this.sttSession?.close()
    this.sttSession = undefined
    const audioMetadata = await this.audioMetadataSession?.finish() ?? {}
    this.audioMetadataSession = undefined
    this.lastProcessedChunk = -1

    const normalized = normalizePhrase(text)
    const stopSegment = findStopPhrase(normalized)
    if (stopSegment !== null) {
      this.logger.info(`local stop phrase: "${text}" (segment "${stopSegment}")`)
      this.state = DialogState.CLOSED
      this.responsesQueue.push({
        commands: [],
        controls: [{ type: 'pause_control' }],
        finished: true,
        shouldListen: false,
        speech: Buffer.from([]),
        text: null
      })
      this.close()
      return
    }

    if (stripWakeWord(normalized) === '') {
      this.logger.info(`empty text after wake strip, closing quietly: "${text}"`)
      this.state = DialogState.CLOSED
      this.responsesQueue.push({
        commands: [],
        finished: true,
        shouldListen: false,
        speech: Buffer.from([]),
        text: null
      })
      this.close()
      return
    }

    this.device = await this.loadDevice()

    const volumeDirective = matchVolumeDirective(stripWakeWord(normalized))
    if (volumeDirective) {
      await this.processLocalVolume(volumeDirective)
      return
    }

    const readyToUse = this.device
      ? buildReadyToUseState(this.device, this.properties.runtime.get(this.properties.deviceId), new Date())
      : {}

    let processorSession = this.processorSesssion

    if (!processorSession) {
      if (!this.openSessionPromise) {
        throw new Error('no processor session created?')
      }

      processorSession = await this.openSessionPromise

      processorSession.addListener('close', () => {
        if (this.state !== DialogState.CLOSED) {
          this.state = DialogState.CLOSED
          this.responsesQueue.push({
            commands: [],
            finished: true,
            shouldListen: false,
            speech: Buffer.from([]),
            text: ''
          })
        }
      })

      processorSession.addListener('partialResponse', partialResponse => {
        const directives = partialResponse.directives
          .map(call => directiveCallToDirective(call))
          .filter((directive): directive is Directive => directive !== null)

        if (partialResponse.finished) {
          if (partialResponse.shouldListen) {
            this.state = DialogState.READY_TO_START_VOICE
          } else {
            this.state = DialogState.CLOSED
            this.close()
          }
        }

        this.resultChain = this.resultChain.then(async () => {
          let commands: unknown[] = []
          let text = partialResponse.text

          if (directives.length > 0) {
            try {
              const applied = await applyDirectives(this.properties.storage, this.device, directives)
              commands = applied.commands
              if (applied.textOverride !== null) {
                text = applied.textOverride
              }
            } catch (error) {
              this.logger.error('failed to apply directives: ', error)
            }
          }

          if (!text) {
            this.responsesQueue.push({
              commands,
              finished: partialResponse.finished,
              shouldListen: partialResponse.finished ? partialResponse.shouldListen : false,
              speech: Buffer.from([]),
              text: null
            })
            return
          }

          try {
            const result = await this.properties.tts.synthesize({
              text
            })
            this.responsesQueue.push({
              commands,
              finished: partialResponse.finished,
              shouldListen: partialResponse.finished ? partialResponse.shouldListen : false,
              speech: Buffer.from(result.voiceOutput),
              text
            })
          } catch (error) {
            this.logger.error('failed to synthesize: ', error)
            this.responsesQueue.push({
              commands,
              finished: partialResponse.finished,
              shouldListen: partialResponse.finished ? partialResponse.shouldListen : false,
              speech: Buffer.from([]),
              text
            })
          }
        }).catch(error => {
          this.logger.error('result chain failed: ', error)
        })
      })
    }

    this.processorSesssion = processorSession

    await processorSession.process({
      metadata: {
        internal: {
          ...audioMetadata,
          deviceId: this.properties.deviceId
        },
        readyToUse
      },
      text
    })
  }
}
