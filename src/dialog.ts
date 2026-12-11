import { Sema } from 'async-sema'

import { AudioMetadataBackend, AudioMetadataBackendSession, ProcessorBackend, ProcessorSession, STTBackend, STTBackendSession, TTSBackend } from './backend/backend'
import { applyDirectives } from './device-commands'
import { buildReadyToUseState, DeviceRuntime } from './device-state'
import { MARUSYA_DIRECTIVE_FUNCTIONS } from './directive-functions'
import { Directive, directiveCallToDirective } from './directives'
import { getLogger } from './logger'
import { Notifier } from './notifier'
import { expireOneShotAlarms } from './skills/alarms'
import { findStopPhrase, matchVolumeDirective, normalizePhrase, stripWakeWord, volumeSpeech } from './skills/phrases'
import { FALLBACK } from './skills/speech'
import { pruneExpired } from './skills/timers'
import { DeviceInfo, DeviceStorage } from './storage/database'
import { getDefaultDeviceConfig } from './storage/defaults'
import { withDeviceLock } from './storage/locks'

export enum DialogState {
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
  // директивы-контролы уровня протокола (напр. pause_control для стоп-фраз);
  // обычно отсутствуют — ответ и так собирается из commands/text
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

  private lastChunkFailureLogAt = 0

  private openSessionPromise: Promise<ProcessorSession> | undefined

  private processorSesssion: ProcessorSession | undefined

  // specs/always-listen D12: процессор закрывает WS-сессию сразу после ответа
  // с continue_dialog:false («диалог закончен»). Пока флаг always-listen
  // держит диалог живым, close-событие этой сессии НЕ должно пушить
  // заглушку «text: ""» — иначе она обгоняет настоящий ответ (resultChain
  // ещё ждёт silero) и уходит в /phrase/result пустым tts (красное кольцо,
  // приёмка E4 11.12.2026). True с момента доставки finished-ответа.
  private processorAnswerFinished = false

  private responsesQueue: DialogResult[] = []

  // применение директив + TTS + постановка в очередь — по цепочке, чтобы два
  // partialResponse не переставились (§4.4 02-implement.md)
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
    // будим waiters: при закрытии диалога его очередь чанков должна
    // выброситься, а не копиться в памяти навсегда (шторм B3 — 6701 корутина)
    this.indexUpdatedNotifier.notifyAll()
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
    // будим застрявших в очереди прошлого произнесения (listen-цепочки):
    // увидят state != PROCESSING_VOICE и выбросятся
    this.indexUpdatedNotifier.notifyAll()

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
      await session.prepare(MARUSYA_DIRECTIVE_FUNCTIONS)
      return session
    })
  }

  async processChunk (chunk: Buffer, format: string, index: number): Promise<void> {
    if (!this.audioMetadataSession || !this.sttSession) {
      throw new Error('not in a state to handle voice chunk')
    }

    while (index !== this.lastProcessedChunk + 1) {
      // фраза закончилась (EOU / close / новый вызов handleStartVoice) — чанк
      // принадлежит ей и больше не нужен: без выхода очередь копится навсегда
      // (specs/chunk-storm §4/§6; шторм B3 оставил 6701 висящих корутин)
      if (this.state !== DialogState.PROCESSING_VOICE) {
        this.logger.debug(`Chunk ${index} dropped: utterance ended while waiting for index ${this.lastProcessedChunk + 1}`)
        return
      }
      this.logger.debug(`Waiting for new index: ${index} != ${this.lastProcessedChunk + 1}`)
      await this.indexUpdatedNotifier.wait()
    }

    await this.chunkProcessingLock.acquire()
    try {
      await Promise.all([this.audioMetadataSession.processChunk(chunk, format),
        this.sttSession.transcribeChunk(chunk, format)])
      this.logger.debug(`Processed chunk ${index}`)
      this.lastProcessedChunk = index
    } catch (error) {
      // один битый чанк не должен замораживать конвейер (кейс B): теряем только
      // его аудио (~80 мс), индекс продвигаем. Продвигаем ТОЛЬКО пока фраза жива:
      // processText сбрасывает счётчик в -1 для следующей фразы, и поздний advance
      // после сброса отравил бы её (вечный Waiting != 0)
      const message = error instanceof Error ? error.message : String(error)
      if (this.state === DialogState.PROCESSING_VOICE) {
        if (Date.now() - this.lastChunkFailureLogAt > 5000) {
          this.lastChunkFailureLogAt = Date.now()
          this.logger.warn(`Chunk ${index} failed, skipping (pipeline continues): ${message}`)
        }
        this.lastProcessedChunk = index
      } else {
        this.logger.debug(`Chunk ${index} failed after utterance end — ignoring: ${message}`)
      }
    } finally {
      this.chunkProcessingLock.release()
      this.indexUpdatedNotifier.notifyAll()
    }
  }

  // Чтение девайса под мьютексом; лениво отключаем просроченные разовые
  // будильники (D6) и просроченные таймеры (D2/D3); сохраняем при изменениях.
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

  // Локальная громкость: применяем директиву через applyDirectives (та же
  // логика, что у вызовов LLM-функций: мьютекс, перечитывание, saveConfig),
  // озвучиваем уровень — он играется уже на новой громкости (volume_control
  // идёт в commands раньше tts). Контракт завершения — как partialResponse
  // с finished+!shouldListen: CLOSED, close, результат в очередь для /phrase/result.
  private async processLocalVolume (directive: Directive): Promise<void> {
    this.logger.info(`local volume phrase: ${directive.type}`)

    let commands: unknown[] = []
    let text = FALLBACK.storageUnavailable()
    try {
      const applied = await applyDirectives(this.properties.storage, this.device, [directive])
      commands = applied.commands
      text = applied.textOverride !== null
        ? applied.textOverride
        : volumeSpeech((await this.properties.storage.getOrCreate(this.properties.deviceId,
          getDefaultDeviceConfig())).config.settings.general.masterVolume)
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
    // будим waiters старого произнесения: они увидят state != PROCESSING_VOICE
    // и выбросятся, а не будут вечно ждать уже неактуальный индекс
    this.indexUpdatedNotifier.notifyAll()

    // Локальные фразы без LLM (запрос владельца 08.12.2026): стоп-фразы и
    // громкость. Стоп — молча, формат стока из дампов 06.12:
    // controls=[{type:"pause_control"}], commands:[], без tts.
    // Стоп матчится после wake-слова в любом месте текста (второй запрос
    // владельца): «ой, маруся, стоп», «маруся, расскажи историю… ладно,
    // маруся, stop» — глушим сразу.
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

    // specs/always-listen D5: тишина после wake / голый wake («маруся» после
    // no_speech-таймаута) — не скармливаем пустоту LLM, закрываемся молча
    // (как стоп-фраза, но без pause_control: ничего не играет). ДО loadDevice
    // — девайс не нужен.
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

    // types 1.0.15: metadata процессора строго {internal, readyToUse};
    // readyToUse — состояние колонки для LLM (значения строками).
    const readyToUse = this.device
      ? buildReadyToUseState(this.device, this.properties.runtime.get(this.properties.deviceId), new Date())
      : {}

    let processorSession = this.processorSesssion

    if (!processorSession) {
      // сессии нет: первая фраза диалога (openSessionPromise из init) либо
      // прошлая умерла (процессор рвёт WS после continue_dialog:false — D12),
      // тогда открываем свежую. Контекст LLM живёт в сессии: после мёртвой
      // сессии follow-up продолжается уже без истории — это цена жизни
      // диалога поверх continue_dialog:false, осознанный трейд-офф флага.
      if (!this.openSessionPromise) {
        this.openSessionPromise = this.properties.processor.openSession().then(async session => {
          await session.prepare(MARUSYA_DIRECTIVE_FUNCTIONS)
          return session
        })
      }
      processorSession = await this.openSessionPromise

      processorSession.addListener('close', () => {
        // сессия умерла: если это закрытие после нашего ответа (процессор
        // рвёт WS после continue_dialog:false), мы не пушим заглушку —
        // настоящий результат уже в очереди/в полёте (D12); поле сессии
        // чистим, чтобы следующая фраза диалога открыла живую сессию
        if (this.processorSesssion === processorSession) {
          this.processorSesssion = undefined
          this.openSessionPromise = undefined
        }
        if (this.state !== DialogState.CLOSED && !this.processorAnswerFinished) {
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
        // specs/always-listen D8: флаг «всегда слушать» — после каждого
        // ответа микрофон открывается снова, даже если модель не вернула
        // continue_dialog. Стоп-фраза и локальная громкость идут мимо
        // partialResponse (локальные пути processText) — не задеваются.
        // this.device может быть undefined при ошибке загрузки → ?? false;
        // читается на каждый partialResponse (конфиг мог смениться голосом).
        const listenAlways = this.device?.config.settings.listen.enabled ?? false
        // shouldListen в типах процессора доступен только при finished:true —
        // сужаем тернарником
        const shouldListen = partialResponse.finished
          ? partialResponse.shouldListen || listenAlways
          : false

        if (partialResponse.finished) {
          this.processorAnswerFinished = true
        }

        // processor (types 1.0.15) присылает directives как вызовы функций
        // {name, arguments} — конвертируем в device-директивы.
        const directives = partialResponse.directives
          .map(call => directiveCallToDirective(call))
          .filter((directive): directive is Directive => directive !== null)

        // Синхронную смену state (READY_TO_START_VOICE/CLOSED) оставляем здесь,
        // асинхронную часть (применение → TTS → очередь) — в цепочке.
        if (partialResponse.finished) {
          if (shouldListen) {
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
              shouldListen,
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
              shouldListen,
              speech: Buffer.from(result.voiceOutput),
              text
            })
          } catch (error) {
            this.logger.error('failed to synthesize: ', error)
            this.responsesQueue.push({
              commands,
              finished: partialResponse.finished,
              shouldListen,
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
    this.processorAnswerFinished = false

    // specs/spotify-functions: our-deviceId в metadata.internal — spotify-functions
    // выбирает, на какой колонке играть; processor передаёт internal как есть.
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
