import { Application, Request, Response } from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import z from 'zod'

import type { Alarm } from './storage/types'

import { AudioMetadataBackend, ProcessorBackend, STTBackend, TTSBackend } from './backend/backend'
import { convertContentPrivacyConfig, convertGeneralConfig, convertNightLightConfig, convertNightModeConfig, convertSafeModeConfig, convertSpotifyConfig, convertStereoConfig, convertTelegramConfig, convertVkCallsConfig } from './config'
import { DeviceRuntime } from './device-state'
import { Dialog, DialogResult } from './dialog'
import { getEnvironment } from './environment'
import { getLogger } from './logger'
import { getBoundary, parse } from './multipart'
import { alarmToWire, expireOneShotAlarms } from './skills/alarms'
import { FALLBACK } from './skills/speech'
import { pruneExpired, timersDirective } from './skills/timers'
import { DeviceStorage } from './storage/database'
import { getDefaultDeviceConfig } from './storage/defaults'
import { withDeviceLock } from './storage/locks'

enum VCConnectionMessageType {
  ACK = 1,
  NAK = 2,
  UPDATE_CONFIG = 8,
  COMMAND_CONTROL = 10
}

const FIRMWARE_VERSION = '44.90'

interface VCApiBackends {
  audioMetadata: AudioMetadataBackend,
  processor: ProcessorBackend,
  stt: STTBackend,
  tts: TTSBackend,
}

interface VCRouter {
  connections: Set<VCConnection>
}

export class VCConnection {
  private readonly logger = getLogger()

  constructor (private readonly webSocket: WebSocket, readonly deviceId: string,
    private readonly backends: VCApiBackends, private readonly streamStorage: Map<string, Buffer>,
    private readonly eventIdToTextMap: Map<string, string>) {
    this.webSocket.addEventListener('message', message => {
      this.logger.debug(`received WS message: ${JSON.stringify(message.data)}`)
    })
  }

  async pushEvent (text: string): Promise<void> {
    const id = randomUUID()
    this.eventIdToTextMap.set(id, text)
    await this.pushRawDirective({
      text: id,
      type: 'send_text'
    })
  }

  async pushRawDirective (command?: unknown, control?: unknown): Promise<void> {
    await this.send(VCConnectionMessageType.COMMAND_CONTROL, {
      commands: command ? [command] : [],
      controls: control ? [control] : [],
      skill: 'push'
    })
  }

  async pushTts (text: string): Promise<void> {
    if (!text) {
      return
    }
    const result = await this.backends.tts.synthesize({
      text
    })
    const streamId = randomUUID()
    this.streamStorage.set(streamId, result.voiceOutput)
    await this.pushRawDirective({
      blocking: false,
      encoder: 'opus',
      encoder_bitrate: null,
      encoder_frame_size: null,
      force_say: false,
      kws_skip: null,
      long_reader_request: false,
      model_name: 'tts',
      normalize: true,
      speed: 1,
      stream_hls: false,
      stream_id: streamId,
      text,
      type: 'tts'
    })
  }

  async updateConfig (): Promise<void> {
    await this.send(VCConnectionMessageType.UPDATE_CONFIG)
  }

  private async send (type: VCConnectionMessageType, data?: unknown): Promise<void> {
    this.logger.debug(`sending to WS: ${type} ${JSON.stringify(data)}`)
    const body = data ? Buffer.from(JSON.stringify(data), 'utf8') : Buffer.from([])
    const message = Buffer.alloc(32)
    message.writeUInt32BE(type, 0)
    message.writeUInt32BE(body.length, 4)
    randomBytes(16).copy(message, 16)
    return new Promise((resolve, reject) => {
      this.webSocket.send(Buffer.concat([message, body]), {
        binary: true
      }, error => {
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      })
    })
  }
}

export function registerVCApiRoutes (app: Application, server: Server,
  storage: DeviceStorage, backends: VCApiBackends, runtime: DeviceRuntime): VCRouter {
  const logger = getLogger()
  const environment = getEnvironment()

  // AUTH_MODE=enforce: все vc-запросы (кроме attach_xtoken — это вход) требуют
  // Bearer <session_secret>, выданный при /account/attach_xtoken. Fail-closed:
  // пустой/неверный секрет → 401. Формат ошибки — по образцу облака (дамп 22.11).
  if (environment.AUTH_MODE === 'enforce') {
    app.use((request, response, next) => {
      if (request.path === '/account/attach_xtoken' || !request.deviceInfo) {
        next()
        return
      }

      storage.getOrCreate(request.deviceInfo.deviceId, getDefaultDeviceConfig())
        .then(device => {
          const expectedSecret = device.config.auth.sessionSecret
          if (expectedSecret && request.headers.authorization === `Bearer ${expectedSecret}`) {
            next()
            return
          }

          response.status(401).json({
            code: 401,
            error: '401:Unauthorized',
            qid: generateQueryId(),
            reason: 'Invalid or missing session secret'
          })
        })
        .catch(error => {
          logger.error('failed to check auth: ', error)
          response.status(500).end()
        })
    })
  }

  app.post('/account/attach_xtoken', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    const xtokenId = request.query['xtoken_id']
      ? String(Array.isArray(request.query['xtoken_id'])
        ? request.query['xtoken_id'][0]
        : request.query['xtoken_id'])
      : ''

    storage.getOrCreate(request.deviceInfo.deviceId,
      getDefaultDeviceConfig())
      .then(device => {
        if (!device.config.auth.accountId) {
          device.config.auth.accountId = randomUUID()
        }
        device.config.auth.sessionSecret = randomBytes(32).toString('base64url')
        device.config.auth.xtokenId = xtokenId
        device.config.auth.attachedAt = Date.now()

        return storage.saveConfig(device).then(() => {
          response.status(200).json({
            qid: generateQueryId(),
            result: {
              account_id: device.config.auth.accountId,
              coordinates: '',
              session_id: randomUUID(),
              session_secret: device.config.auth.sessionSecret
            }
          })
        })
      })
      .catch(error => {
        logger.error('failed to attach xtoken: ', error)
        response.status(500).end()
      })
  })

  app.get('/account/info', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    storage.getOrCreate(request.deviceInfo.deviceId,
      getDefaultDeviceConfig())
      .then(device => {
        response.status(200).json({
          qid: generateQueryId(),
          result: {
            account_id: device.config.auth.accountId,
            phone: null,
            profiles: [],
            sessions_count: 1,
            username: environment.ACCOUNT_USERNAME
          }
        })
      })
      .catch(error => {
        logger.error('failed to get account info: ', error)
        response.status(500).end()
      })
  })

  // объявлен раньше обработчиков (грабли §8 02-implement.md)
  const streamIdToSpeechMap: Map<string, Buffer> = new Map()

  app.get('/account/settings/v1/reminders', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    response.status(200).json({
      qid: generateQueryId(),
      result: []
    })
  })

  app.get('/global_settings', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    storage.getOrCreate(request.deviceInfo.deviceId,
      getDefaultDeviceConfig())
      .then(device => {
        response.status(200).json({
          qid: generateQueryId(),
          result: {
            vk_domain: device.config.global.vkDomain
          }
        })
      })
      .catch(error => {
        logger.error('failed to get config: ', error)
        response.status(500).end()
      })
  })

  app.get('/device/settings/v1/:device_id/:settings_id', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    if (request.deviceInfo.deviceId !== request.params['device_id']) {
      response.status(401).end()
      return
    }

    let result: unknown

    storage.getOrCreate(request.deviceInfo.deviceId,
      getDefaultDeviceConfig())
      .then(async device => {
        switch (request.params['settings_id']) {
          case 'alarms': {
            // «ленивое» отключение просроченных разовых (D6); после сохранения
            // один раз пушим UPDATE_CONFIG — колонка переспрашивает настройки
            const wire = await withDeviceLock(request.deviceInfo.deviceId, async () => {
              const fresh = await storage.getOrCreate(request.deviceInfo.deviceId,
                getDefaultDeviceConfig())
              const now = new Date()
              const expiredAlarms = expireOneShotAlarms(fresh.config, now)
              if (expiredAlarms.length > 0) {
                await storage.saveConfig(fresh)
              }
              return {
                expiredAlarms: expiredAlarms.length,
                items: fresh.config.settings.alarms.items.map(alarm => alarmToWire(alarm))
              }
            })
            if (wire.expiredAlarms > 0) {
              for (const connection of router.connections) {
                if (connection.deviceId === request.deviceInfo.deviceId) {
                  connection.updateConfig()
                    .catch(error => logger.warn('failed to push config update: ', error))
                }
              }
            }
            result = wire.items
            break
          }
          case 'content_privacy': {
            result = [convertContentPrivacyConfig(request.deviceInfo.deviceId,
              device.config.settings.contentPrivacy)]
            break
          }
          case 'general': {
            result = [convertGeneralConfig(request.deviceInfo.deviceId, device.name,
              device.config.settings.general)]
            break
          }
          case 'night_light': {
            result = [convertNightLightConfig(device.config.settings.nightLight)]
            break
          }
          case 'night_mode': {
            result = [convertNightModeConfig(request.deviceInfo.deviceId,
              device.config.settings.nightMode)]
            break
          }
          case 'safe_mode': {
            result = [convertSafeModeConfig(request.deviceInfo.deviceId, device.config.settings.safeMode)]
            break
          }
          case 'spotify': {
            result = [convertSpotifyConfig(request.deviceInfo.deviceId, device.config.settings.spotify)]
            break
          }
          case 'stereo': {
            result = [convertStereoConfig(request.deviceInfo.deviceId, device.config.settings.stereo)]
            break
          }
          case 'telegram': {
            result = [convertTelegramConfig(request.deviceInfo.deviceId, device.config.settings.telegram)]
            break
          }
          case 'vk_calls': {
            result = [convertVkCallsConfig(request.deviceInfo.deviceId, device.config.settings.vkCalls)]
            break
          }
          default: {
            // полный ресинк настроек ходит и по необслуживаемым id — отвечаем
            // пустым списком без ошибки (поправка 4 DECISIONS.md)
            logger.debug(`unhandled settings id: ${request.params['settings_id']}`)
            result = []
            break
          }
        }

        response.status(200).json({
          qid: generateQueryId(),
          result
        })
      })
      .catch(error => {
        logger.error('failed to get config: ', error)
        response.status(500).end()
      })
  })

  const generalConfigType = z.object({
    clock_enabled: z.boolean().optional(),
    coordinates: z.array(z.number()).optional(),
    master_volume: z.number().optional(),
    // тело PUT записи девайса от колонки (D13: {id, master_volume, revision}) —
    // неизвестные поля (id, revision, ...) zod отбрасывает сам
    timezone: z.string().optional()
  })

  // формат записи будильника на проводе (00-context.md §6.2)
  const alarmWireType = z.object({
    alarm_time: z.number(),
    enabled: z.boolean(),
    first_time: z.number(),
    id: z.uuid(),
    revision: z.number(),
    weekdays: z.array(z.number().int().min(0).max(6))
  })

  const nightLightPutType = z.object({
    color: z.string().optional(),
    enabled: z.boolean().optional(),
    id: z.uuid().optional(),
    mode: z.string().optional(),
    revision: z.number().optional(),
    speed: z.number().optional()
  })

  app.put('/device/settings/v1/:device_id/:settings_id/:device_id_2', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    if (request.deviceInfo.deviceId !== request.params['device_id']) {
      response.status(401).end()
      return
    }

    let result: unknown

    storage.getOrCreate(request.deviceInfo.deviceId,
      getDefaultDeviceConfig())
      .then(async device => {
        const oldConfig = structuredClone(device.config)

        switch (request.params['settings_id']) {
          case 'alarms': {
            // тела от колонки — один объект (D4/D13); массив — для тестов
            const body = request.body
            const isBatch = Array.isArray(body)
            const parsedAlarms = z.array(alarmWireType).safeParse(isBatch ? body : [body])
            if (!parsedAlarms.success) {
              response.status(400).json({
                error: 'invalid alarms body',
                qid: generateQueryId()
              })
              return
            }

            await withDeviceLock(request.deviceInfo.deviceId, async () => {
              const fresh = await storage.getOrCreate(request.deviceInfo.deviceId,
                getDefaultDeviceConfig())
              const counter = (): number => ++fresh.config.settings.alarms.revision
              const updated = []
              const previous = []

              for (const wireAlarm of parsedAlarms.data) {
                const existing = fresh.config.settings.alarms.items.find(item => item.id === wireAlarm.id)
                previous.push(existing === undefined ? null : alarmToWire(existing))

                let record: Alarm
                if (existing) {
                  existing.alarmTime = wireAlarm.alarm_time
                  existing.enabled = wireAlarm.enabled
                  existing.firstTime = wireAlarm.first_time
                  existing.weekdays = [...wireAlarm.weekdays]
                  existing.revision = counter()
                  record = existing
                } else {
                  record = {
                    alarmTime: wireAlarm.alarm_time,
                    enabled: wireAlarm.enabled,
                    firstTime: wireAlarm.first_time,
                    id: wireAlarm.id,
                    revision: counter(),
                    weekdays: [...wireAlarm.weekdays]
                  }
                  fresh.config.settings.alarms.items.push(record)
                }
                updated.push(alarmToWire(record))
              }

              await storage.saveConfig(fresh)

              result = isBatch
                ? {
                    new: updated,
                    old: previous
                  }
                : {
                    new: updated[0],
                    old: previous[0]
                  }
            })
            break
          }
          case 'content_privacy': {
            device.config.settings.contentPrivacy.revision++

            result = {
              new: convertContentPrivacyConfig(request.deviceInfo.deviceId, device.config.settings.contentPrivacy),
              old: convertContentPrivacyConfig(request.deviceInfo.deviceId, oldConfig.settings.contentPrivacy)
            }
            break
          }
          case 'general': {
            const update = generalConfigType.parse(request.body)
            if (update.master_volume !== undefined) {
              device.config.settings.general.masterVolume = update.master_volume
            }
            if (update.coordinates !== undefined) {
              device.config.settings.general.coordinates = update.coordinates
            }
            if (update.clock_enabled !== undefined) {
              device.config.settings.general.clockEnabled = update.clock_enabled
            }
            if (update.timezone !== undefined) {
              device.config.settings.general.timezone = update.timezone
            }

            device.config.settings.general.revision++

            result = {
              new: convertGeneralConfig(request.deviceInfo.deviceId, device.name, device.config.settings.general),
              old: convertGeneralConfig(request.deviceInfo.deviceId, device.name, oldConfig.settings.general)
            }
            break
          }
          case 'night_light': {
            const parsedNightLight = nightLightPutType.safeParse(request.body)
            if (!parsedNightLight.success) {
              response.status(400).json({
                error: 'invalid night light body',
                qid: generateQueryId()
              })
              return
            }

            await withDeviceLock(request.deviceInfo.deviceId, async () => {
              const fresh = await storage.getOrCreate(request.deviceInfo.deviceId,
                getDefaultDeviceConfig())
              const nightLight = fresh.config.settings.nightLight
              const before = structuredClone(nightLight)

              if (parsedNightLight.data.color !== undefined) {
                nightLight.color = parsedNightLight.data.color
              }
              if (parsedNightLight.data.enabled !== undefined) {
                nightLight.enabled = parsedNightLight.data.enabled
              }
              if (parsedNightLight.data.mode !== undefined) {
                nightLight.mode = parsedNightLight.data.mode
              }
              if (parsedNightLight.data.speed !== undefined) {
                nightLight.speed = parsedNightLight.data.speed
              }
              if (parsedNightLight.data.id !== undefined) {
                nightLight.id = parsedNightLight.data.id
              }
              nightLight.revision = Math.max(nightLight.revision, parsedNightLight.data.revision ?? 0) + 1

              await storage.saveConfig(fresh)

              result = {
                new: convertNightLightConfig(nightLight),
                old: convertNightLightConfig(before)
              }
            })
            break
          }
          case 'night_mode': {
            device.config.settings.nightMode.revision++

            result = {
              new: convertNightModeConfig(request.deviceInfo.deviceId, device.config.settings.nightMode),
              old: convertNightModeConfig(request.deviceInfo.deviceId, oldConfig.settings.nightMode)
            }
            break
          }
          case 'safe_mode': {
            device.config.settings.safeMode.revision++

            result = {
              new: convertSafeModeConfig(request.deviceInfo.deviceId, device.config.settings.safeMode),
              old: convertSafeModeConfig(request.deviceInfo.deviceId, oldConfig.settings.safeMode)
            }
            break
          }
          case 'spotify': {
            device.config.settings.spotify.revision++

            result = {
              new: convertSpotifyConfig(request.deviceInfo.deviceId, device.config.settings.spotify),
              old: convertSpotifyConfig(request.deviceInfo.deviceId, oldConfig.settings.spotify)
            }
            break
          }
          case 'stereo': {
            device.config.settings.stereo.revision++

            result = {
              new: convertStereoConfig(request.deviceInfo.deviceId, device.config.settings.stereo),
              old: convertStereoConfig(request.deviceInfo.deviceId, oldConfig.settings.stereo)
            }
            break
          }
          case 'telegram': {
            device.config.settings.telegram.revision++

            result = {
              new: convertTelegramConfig(request.deviceInfo.deviceId, device.config.settings.telegram),
              old: convertTelegramConfig(request.deviceInfo.deviceId, oldConfig.settings.telegram)
            }
            break
          }
          case 'vk_calls': {
            device.config.settings.vkCalls.revision++

            result = {
              new: convertVkCallsConfig(request.deviceInfo.deviceId, device.config.settings.vkCalls),
              old: convertVkCallsConfig(request.deviceInfo.deviceId, oldConfig.settings.vkCalls)
            }
            break
          }
          default: {
            break
          }
        }

        await storage.saveConfig(device)
        logger.debug('config saved')

        response.status(200).json({
          qid: generateQueryId(),
          result
        })
      })
      .catch(error => {
        logger.error('failed to process settings PUT: ', error)
        response.status(500).end()
      })
  })

  app.post('/rt_logs/send', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    response.status(500).end()
  })

  app.get('/account/vk/info', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    storage.getOrCreate(request.deviceInfo.deviceId,
      getDefaultDeviceConfig())
      .then(device => {
        response.status(200).json({
          qid: generateQueryId(),
          result: {
            access_token: device.config.vkAccountInfo.accessToken,
            bdate: device.config.vkAccountInfo.bdate,
            created: device.config.vkAccountInfo.created,
            email: device.config.vkAccountInfo.email,
            expires_in: 0,
            first_name: device.config.vkAccountInfo.firstName,
            last_name: device.config.vkAccountInfo.lastName,
            mobile_phone: device.config.vkAccountInfo.mobilePhone,
            sex: device.config.vkAccountInfo.sex,
            user_id: device.config.vkAccountInfo.userId
          }
        })
      })
      .catch(error => {
        logger.error('failed to get config: ', error)
        response.status(500).end()
      })
  })

  app.post('/device/toggles', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    response.status(200).json({
      qid: generateQueryId(),
      result: {
        config: {},
        revision: null,
        splits: ''
      }
    })
  })

  // OTA: колонка проверяет обновления, всегда отвечаем «обновлений нет»
  app.get('/device/firmware', (_request, response) => {
    response.status(200).json({
      qid: generateQueryId(),
      result: {
        capabilities: '0',
        description: null,
        filename: FIRMWARE_VERSION,
        label: 'local',
        need_auth: false,
        need_update: false,
        platform: 'Capsula-mini-6',
        source: 'local',
        ts: Math.floor(Date.now() / 1000),
        url: '',
        version: FIRMWARE_VERSION
      }
    })
  })

  // gRPC-проба возможностей: пустой unary ответ
  app.post('/vk.voice.grpc.front.v1.service.ClientProbe/AuthReady', (_request, response) => {
    response.status(200).header({ 'content-type': 'application/grpc' }).end()
  })

  // тело любого события колонки (00-context.md §6.4) — бесплатный снапшот стейта
  const eventBodyType = z.object({
    client_data: z.object({
      bluetooth: z.object({
        connected: z.boolean(),
        pairing: z.boolean()
      }).optional(),
      timer: z.object({
        name: z.string().default(''),
        status: z.number(),
        time: z.number(),
        time_left: z.number(),
        timer_id: z.number()
      }).optional()
    }).optional(),
    client_state: z.object({
      clock_brightness: z.number().optional(),
      demo_mode: z.boolean().optional(),
      mic_on: z.boolean().optional(),
      volume: z.number().optional()
    }).optional()
  }).optional()

  app.post('/phrase/create/event', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    const event = getQueryOrThrow(request, 'event')
    logger.info(`received event: ${event}, ${JSON.stringify(request.body)}`)

    const snapshot = eventBodyType.safeParse(request.body)
    if (snapshot.success && snapshot.data !== undefined) {
      runtime.set(request.deviceInfo.deviceId, {
        ...(snapshot.data.client_data?.bluetooth === undefined
          ? {}
          : {
              bluetoothConnected: snapshot.data.client_data.bluetooth.connected,
              bluetoothPairing: snapshot.data.client_data.bluetooth.pairing
            }),
        ...(snapshot.data.client_state?.clock_brightness === undefined
          ? {}
          : { clockBrightness: snapshot.data.client_state.clock_brightness }),
        ...(snapshot.data.client_state?.demo_mode === undefined
          ? {}
          : { demoMode: snapshot.data.client_state.demo_mode }),
        ...(snapshot.data.client_state?.mic_on === undefined
          ? {}
          : { micOn: snapshot.data.client_state.mic_on }),
        ...(snapshot.data.client_state?.volume === undefined
          ? {}
          : { volume: snapshot.data.client_state.volume })
      })
    }

    switch (event) {
      case 'get_timer_indication': {
        const timer = snapshot.success ? snapshot.data?.client_data?.timer : undefined
        if (timer === undefined || timer.status !== 3) {
          // других статусов не наблюдали (D2) — логируем и отвечаем без команд
          logger.warn(`get_timer_indication with unexpected body/status: ${JSON.stringify(request.body)}`)
          respondEmptyPhraseResult(response)
          return
        }

        // звонок ЛОКАЛЬНЫЙ: это отчёт колонки, не триггер (D1/D15). Таймер
        // убирается из таблицы под мьютексом; TTS-синтез — вне мьютекса.
        withDeviceLock(request.deviceInfo.deviceId, async () => {
          const device = await storage.getOrCreate(request.deviceInfo.deviceId,
            getDefaultDeviceConfig())
          const known = device.config.timers.items.find(item => item.id === timer.timer_id)
          device.config.timers.items = device.config.timers.items
            .filter(item => item.id !== timer.timer_id)
          await storage.saveConfig(device)
          return known
        })
          .then(known => {
            if (!known) {
              logger.warn(`timer indication for unknown timer_id ${timer.timer_id} (answering by body)`)
            }
            const name = timer.name || known?.name || ''
            const text = FALLBACK.timerFired(name)

            const respond = (speech: Buffer) => {
              const streamId = randomUUID()
              streamIdToSpeechMap.set(streamId, speech)
              response.status(200).json({
                qid: generateQueryId(),
                result: {
                  phrase_id: randomUUID(),
                  phrase_result: {
                    asr_text: null,
                    commands: [{
                      prologue_sound: {
                        blocking: true,
                        encoder: 'opus',
                        encoder_bitrate: null,
                        encoder_frame_size: null,
                        force_say: false,
                        kws_skip: null,
                        long_reader_request: false,
                        model_name: 'tts',
                        normalize: true,
                        speed: 1,
                        stream_hls: false,
                        stream_id: streamId,
                        text,
                        type: 'tts'
                      },
                      repeated_sound: { type: 'builtin' },
                      type: 'set_timer_indication'
                    }],
                    controls: [],
                    intent: 'timer_ds.device_timer_indication',
                    secure: false,
                    skill: 'timer_ds'
                  }
                }
              })
            }

            if (!text) {
              // безымянный таймер — молча, как сток (D15)
              respond(Buffer.from([]))
              return
            }

            backends.tts.synthesize({ text })
              .then(result => respond(result.voiceOutput))
              .catch(error => {
                logger.error('failed to synthesize timer indication: ', error)
                respond(Buffer.from([]))
              })
          })
          .catch(error => {
            logger.error('failed to answer get_timer_indication: ', error)
            respondEmptyPhraseResult(response)
          })
        return
      }
      case 'get_timers_table': {
        // колонка ЗАПРАШИВАЕТ таблицу (на старте и после ребута, D3) —
        // отвечаем полной таблицей без просроченных (D2)
        withDeviceLock(request.deviceInfo.deviceId, async () => {
          const device = await storage.getOrCreate(request.deviceInfo.deviceId,
            getDefaultDeviceConfig())
          const now = new Date()
          const removed = pruneExpired(device.config, now)
          if (removed.length > 0) {
            await storage.saveConfig(device)
          }
          return timersDirective(device.config.timers.items)
        })
          .then(directive => {
            response.status(200).json({
              qid: generateQueryId(),
              result: {
                phrase_id: randomUUID(),
                phrase_result: {
                  asr_text: null,
                  commands: [directive],
                  controls: [],
                  intent: 'timer_ds.device_timers_table',
                  secure: false,
                  skill: 'timer_ds'
                }
              }
            })
          })
          .catch(error => {
            logger.error('failed to answer get_timers_table: ', error)
            respondEmptyPhraseResult(response)
          })
        return
      }
      default: {
        // start/finish_setup/прочее — пустые команды, снапшот уже сохранён
        respondEmptyPhraseResult(response)
      }
    }
  })

  const parametersType = z.object({
    callback_data: z.string().optional(),
  })

  const listenCallbackData = z.object({
    dialogId: z.uuid()
  })

  const phraseIdToDialogIdMap: Map<string, string> = new Map()
  const dialogIdToDialogMap: Map<string, Dialog> = new Map()
  const deviceIdToActiveDialogIdMap: Map<string, string> = new Map()
  const eventIdToTextMap: Map<string, string> = new Map()

  enum PhraseResult {
    OKAY_GO_ON = 1,
    KEYWORD_CONFIRMED = 2,
    KEYWORD_NOT_CONFIRMED = 3,
    END_OF_PHRASE = 4,
    ERROR_OCCURRED = 5,
    PHRASE_RECOGNISED = 6,
  }

  app.post('/phrase/create/text', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    const text = getQueryOrThrow(request, 'text')
    const eventText = eventIdToTextMap.get(text)
    if (!eventText) {
      response.status(500).end()
      return
    }

    const dialogId: string = randomUUID()

    const activeDialogId = deviceIdToActiveDialogIdMap.get(request.deviceInfo.deviceId)
    if (activeDialogId && dialogId !== activeDialogId) {
      dialogIdToDialogMap.get(activeDialogId)?.close()
      dialogIdToDialogMap.delete(activeDialogId)
      deviceIdToActiveDialogIdMap.delete(request.deviceInfo.deviceId)
    }

    const dialog = dialogIdToDialogMap.get(dialogId) ?? (() => {
      const newDialog = new Dialog({
        ...backends,
        deviceId: request.deviceInfo.deviceId,
        runtime,
        storage
      })
      newDialog.init()
      return newDialog
    })()
    dialogIdToDialogMap.set(dialogId, dialog)

    dialog.handleEventText(eventText).catch(error => {
      logger.error('failed to handleStartVoice: ', error)
      dialogIdToDialogMap.delete(dialogId)
    })

    const phraseId = randomUUID()
    phraseIdToDialogIdMap.set(phraseId, dialogId)

    response.status(200).json({
      qid: generateQueryId(),
      result: {
        phrase_id: phraseId,
        phrase_result: {
          asr_text: null,
          commands: [],
          controls: [],
          intent: 'radioegor146',
          page_token: `${phraseId}/${randomUUID()}`,
          secure: false,
          skill: 'radioegor146'
        }
      }
    })
  })

  app.post('/phrase/create/0chunk', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    const boundary = getBoundary(String(request.headers['content-type']))
    const parts = parse(request.body, boundary)

    const rawParameters = parts.find(part => part.name === 'params')
    const rawChunk = parts.find(part => part.name === 'chunk')

    if (!rawParameters) {
      throw new Error('params or chunk not found')
    }

    let dialogId: string = randomUUID()

    const parameters = parametersType.parse(JSON.parse(rawParameters.data.toString('utf8')))
    if (parameters.callback_data) {
      dialogId = listenCallbackData.parse(JSON.parse(parameters.callback_data)).dialogId
    }

    const activeDialogId = deviceIdToActiveDialogIdMap.get(request.deviceInfo.deviceId)
    if (activeDialogId && dialogId !== activeDialogId) {
      dialogIdToDialogMap.get(activeDialogId)?.close()
      dialogIdToDialogMap.delete(activeDialogId)
      deviceIdToActiveDialogIdMap.delete(request.deviceInfo.deviceId)
    }

    const dialog = dialogIdToDialogMap.get(dialogId) ?? (() => {
      const newDialog = new Dialog({
        ...backends,
        deviceId: request.deviceInfo.deviceId,
        runtime,
        storage
      })
      newDialog.init()
      return newDialog
    })()
    dialogIdToDialogMap.set(dialogId, dialog)

    dialog.handleStartVoice().then(() => {
      if (rawChunk) {
        dialog.handleVoiceChunk(rawChunk.data, rawChunk.type, 0)
      }
    }).catch(error => {
      logger.error('failed to handleStartVoice: ', error)
      dialogIdToDialogMap.delete(dialogId)
    })

    const phraseId = randomUUID()
    phraseIdToDialogIdMap.set(phraseId, dialogId)

    response.status(200).json({
      qid: generateQueryId(),
      result: {
        chunk_length_hint: 80,
        phrase_id: phraseId,
        status: PhraseResult.OKAY_GO_ON
      }
    })
  })

  app.post('/phrase/add', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    const chunkNumber = Number.parseInt(getQueryOrThrow(request, 'chunk_num'))

    const phraseId = getQueryOrThrow(request, 'phrase_id')
    const dialogId = phraseIdToDialogIdMap.get(phraseId)
    if (!dialogId) {
      response.status(500).end()
      return
    }

    const dialog = dialogIdToDialogMap.get(dialogId)
    if (!dialog) {
      response.status(500).end()
      return
    }

    const finished = dialog.handleVoiceChunk(request.body, request.headers['content-type'] ?? 'unknown', chunkNumber)

    response.status(200).json({
      qid: generateQueryId(),
      result: {
        chunk_length_hint: 80,
        status: finished ? PhraseResult.PHRASE_RECOGNISED : PhraseResult.KEYWORD_CONFIRMED
      }
    })
  })

  app.get('/phrase/result', async (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    const phraseId = getQueryOrThrow(request, 'phrase_id')
    const dialogId = phraseIdToDialogIdMap.get(phraseId)
    if (!dialogId) {
      response.status(500).end()
      return
    }

    const dialog = dialogIdToDialogMap.get(dialogId)
    if (!dialog) {
      response.status(500).end()
      return
    }

    // Капсула Мини (44.90) получает весь ответ ассистента здесь,
    // /phrase/commands не использует. Ждём финальный результат диалога
    // (частичные ответы склеиваются в один список команд).
    const deadline = Date.now() + 25_000
    const parts: DialogResult[] = []
    while (Date.now() < deadline) {
      const part = dialog.getNextResult()
      if (part) {
        parts.push(part)
        if (part.finished) {
          break
        }
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }

    const asrText = dialog.getLastAsrResult()
    const last = parts.at(-1)
    const finished = last !== undefined && last.finished === true
    const shouldListen = finished && last !== undefined && last.shouldListen === true

    if (finished && !shouldListen) {
      dialog.close()
      dialogIdToDialogMap.delete(dialogId)
      deviceIdToActiveDialogIdMap.delete(request.deviceInfo.deviceId)
    }

    let commands: unknown[] = []
    try {
      const chunkLists = await Promise.all(parts.map(async (part, index) => {
        const isLast = index === parts.length - 1
        const chunkCommands: unknown[] = [...part.commands]

        if (part.text !== null) {
          const streamId = randomUUID()
          streamIdToSpeechMap.set(streamId, part.speech)
          // вывод на дисплей перед tts (00-context.md §6.3)
          chunkCommands.push({
            text: part.text,
            type: 'text'
          }, {
            blocking: true,
            encoder: 'opus',
            encoder_bitrate: null,
            encoder_frame_size: null,
            force_say: false,
            kws_skip: null,
            long_reader_request: false,
            model_name: 'tts',
            normalize: true,
            speed: 1,
            stream_hls: false,
            stream_id: streamId,
            text: part.text,
            type: 'tts'
          })
        }

        if (isLast && part.finished && part.shouldListen) {
          chunkCommands.push({
            blocking: true,
            callback_data: JSON.stringify({ dialogId }),
            min_waiting_time: 4,
            mute_activation_sound: false,
            type: 'listen'
          })
        }

        return chunkCommands
      }))
      commands = chunkLists.flat()
    } catch (error) {
      logger.error('failed to build phrase result: ', error)
    }

    response.status(200).json({
      qid: generateQueryId(),
      result: {
        asr_text: asrText,
        commands,
        controls: [],
        intent: 'radioegor146',
        secure: false,
        skill: 'radioegor146'
      }
    })
  })

  app.get('/stream', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    const streamId = getQueryOrThrow(request, 'stream_id')
    const buffer = streamIdToSpeechMap.get(streamId)
    streamIdToSpeechMap.delete(streamId)

    if (buffer) {
      response.status(200).header({
        'content-type': 'audio/ogg'
      }).end(buffer)
      return
    }

    response.status(500).end()
  })

  // Колонка этот маршрут не использует (весь ответ — в /phrase/result),
  // но оставляем рабочим (§4.5 02-implement.md).
  app.post('/phrase/commands', (request, response) => {
    if (!request.deviceInfo) {
      response.status(500).end()
      return
    }

    let phraseId: string
    try {
      phraseId = getQueryOrThrow(request, 'phrase_id')
    } catch {
      const pageToken = String(request.body.page_token)
      if (pageToken.includes('/')) {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        phraseId = pageToken.split('/')[0]!
      } else {
        throw new Error('no phrase id in page token as well?')
      }
    }

    const dialogId = phraseIdToDialogIdMap.get(phraseId)
    if (!dialogId) {
      response.status(500).end()
      return
    }

    const dialog = dialogIdToDialogMap.get(dialogId)
    if (!dialog) {
      response.status(500).end()
      return
    }

    const result = dialog.getNextResult()
    if (!result) {
      setTimeout(() => {
        response.status(200).json({
          qid: generateQueryId(),
          result: {
            commands: [],
            page_token: `${phraseId}/${randomUUID()}`
          }
        })
      }, 500)
      return
    }

    if (result.finished && !result.shouldListen) {
      dialog.close()
      dialogIdToDialogMap.delete(dialogId)
      deviceIdToActiveDialogIdMap.delete(request.deviceInfo.deviceId)
    }

    response.status(200).json({
      qid: generateQueryId(),
      result: {
        ...(result.finished
          ? {}
          : {
              page_token: `${phraseId}/${randomUUID()}`
            }),
        commands: [
          ...result.commands,
          ...(result.text === null
            ? []
            : (() => {
                const streamId = randomUUID()
                streamIdToSpeechMap.set(streamId, result.speech)
                return [
                  {
                    text: result.text,
                    type: 'text'
                  },
                  {
                    blocking: true,
                    encoder: 'opus',
                    encoder_bitrate: null,
                    encoder_frame_size: null,
                    force_say: false,
                    kws_skip: null,
                    long_reader_request: false,
                    model_name: 'tts',
                    normalize: true,
                    speed: 1,
                    stream_hls: false,
                    stream_id: streamId,
                    text: result.text,
                    type: 'tts'
                  }
                ]
              })()),
          ...(result.finished && result.shouldListen
            ? [
                {
                  blocking: true,
                  callback_data: JSON.stringify({
                    dialogId
                  }),
                  min_waiting_time: 4,
                  mute_activation_sound: false,
                  type: 'listen'
                }
              ]
            : [])]
      }
    })
  })

  const wsServer = new WebSocketServer({
    noServer: true
  })

  server.on('upgrade', (request, socket, head) => {
    if (request.url?.startsWith('/connect')) {
      const handleConnection = () => {
        wsServer.handleUpgrade(request, socket, head, client => {
          wsServer.emit('connection', client, request)
        })
      }

      if (environment.AUTH_MODE !== 'enforce') {
        handleConnection()
        return
      }

      const deviceId = new URLSearchParams(request.url.split('?')[1] ?? '').get('device_id')
      if (!deviceId) {
        socket.destroy()
        return
      }

      storage.getOrCreate(deviceId, getDefaultDeviceConfig())
        .then(device => {
          const expectedSecret = device.config.auth.sessionSecret
          if (expectedSecret && request.headers.authorization === `Bearer ${expectedSecret}`) {
            handleConnection()
            return
          }

          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        })
        .catch(() => {
          socket.destroy()
        })
      return
    }
    socket.destroy()
  })

  const router: VCRouter = {
    connections: new Set()
  }

  wsServer.addListener('connection', (connection, request) => {
    const parameters = new URLSearchParams(request.url?.split('?')[1] ?? '')
    const deviceId = parameters.get('device_id')
    if (!deviceId) {
      logger.warn('got connection without device id')
      connection.close()
      return
    }

    const vcConnection = new VCConnection(connection, deviceId, backends,
      streamIdToSpeechMap, eventIdToTextMap)
    router.connections.add(vcConnection)
    logger.info(`received WS connection from ${deviceId}`)

    connection.addEventListener('close', reason => {
      logger.info('WS closed: ', reason.code)
      router.connections.delete(vcConnection)
    })
    connection.addEventListener('error', error => {
      logger.warn('WS error: ', error)
      router.connections.delete(vcConnection)
    })
  })

  return router
}

function generateQueryId (): string {
  return randomBytes(16).toString('hex')
}

function getQueryOrThrow (request: Request, id: string): string {
  const field = request.query[id]
  if (!field) {
    throw new Error(`no '${id}' in query`)
  }
  return String(field)
}

// ответ-заглушка для событий без команд (start/finish_setup/неизвестные)
function respondEmptyPhraseResult (response: Response): void {
  response.status(200).json({
    qid: generateQueryId(),
    result: {
      phrase_id: randomUUID(),
      phrase_result: {
        asr_text: null,
        commands: [],
        controls: [],
        intent: '',
        secure: false,
        skill: ''
      }
    }
  })
}
