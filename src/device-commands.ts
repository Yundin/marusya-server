
import { convertGeneralConfig } from './config'
import { Directive } from './directives'
import { getLogger } from './logger'
import { alarmsDirective, createAlarm, disableAlarms } from './skills/alarms'
import { volumeSpeech } from './skills/phrases'
import { FALLBACK } from './skills/speech'
import { addTimer, cancelTimers, pruneExpired, timersDirective } from './skills/timers'
import { DeviceInfo, DeviceStorage } from './storage/database'
import { getDefaultDeviceConfig } from './storage/defaults'
import { withDeviceLock } from './storage/locks'

export interface AppliedDirectives {
  commands: unknown[]
  device: DeviceInfo | undefined
  textOverride: null | string
}

interface ApplyState {
  commands: unknown[]
  generalChanged: boolean
  generalDevice: DeviceInfo | undefined
  generalSent: boolean
  textOverride: null | string
}

export async function applyVolumeDirective (storage: DeviceStorage, device: DeviceInfo,
  directives: Directive[]): Promise<{ commands: unknown[], text: string, volume: number }> {
  const applied = await applyDirectives(storage, device, directives)
  const command = applied.commands.find(item => (item as { type?: string }).type === 'volume_control') as
    { level: number } | undefined
  const volume = command !== undefined
    ? command.level
    : (await storage.getOrCreate(device.id, getDefaultDeviceConfig())).config.settings.general.masterVolume
  const text = applied.textOverride !== null ? applied.textOverride : volumeSpeech(volume)
  return { commands: applied.commands, text, volume }
}

export async function applyDirectives (storage: DeviceStorage, device: DeviceInfo | undefined,
  directives: Directive[], now = new Date()): Promise<AppliedDirectives> {
  const logger = getLogger()
  const state: ApplyState = {
    commands: [],
    generalChanged: false,
    generalDevice: undefined,
    generalSent: false,
    textOverride: null
  }

  for (const directive of directives) {
    switch (directive.type) {
      case 'alarmDelete':
      case 'alarmSet':
      case 'displayOff':
      case 'displayOn':
      case 'nightLightDisable':
      case 'nightLightEnable':
      case 'soundLouder':
      case 'soundQuieter':
      case 'soundSetLevel':
      case 'timerCancel':
      case 'timerSet': {
        if (!device) {
          logger.error(`no device storage, directive skipped: ${directive.type}`)
          state.textOverride = FALLBACK.storageUnavailable()
          break
        }
        try {
          await applyConfigDirective(storage, device, directive, state, now)
        } catch (error) {
          logger.error(`failed to apply directive ${directive.type}: `, error)
          state.textOverride = FALLBACK.storageUnavailable()
        }
        break
      }
      case 'bluetoothDisable': {
        state.commands.push({ turn_on: false, type: 'bluetooth_pair' })
        break
      }
      case 'bluetoothEnable': {
        state.commands.push({ turn_on: true, type: 'bluetooth_pair' })
        break
      }
      case 'customMarusya': {
        state.commands.push(directive.data)
        break
      }
      case 'customQuasar': {
        break
      }
    }
  }

  if (state.generalChanged && !state.generalSent && state.generalDevice) {
    state.commands.push(generalCommand(state.generalDevice))
  }

  return {
    commands: state.commands,
    device,
    textOverride: state.textOverride
  }
}

async function applyConfigDirective (storage: DeviceStorage, device: DeviceInfo,
  directive: Directive, state: ApplyState, now: Date): Promise<void> {
  const logger = getLogger()

  await withDeviceLock(device.id, async () => {
    const fresh = await storage.getOrCreate(device.id, getDefaultDeviceConfig())
    const config = fresh.config

    switch (directive.type) {
      case 'alarmDelete': {
        const result = disableAlarms(config, {
          ...(directive.all === undefined ? {} : { all: directive.all }),
          ...(directive.hour === undefined ? {} : { hour: directive.hour }),
          ...(directive.minute === undefined ? {} : { minute: directive.minute })
        }, now)
        if (!result.ok) {
          state.textOverride = result.text
          break
        }
        state.commands.push(alarmsDirective(config, now))
        break
      }
      case 'alarmSet': {
        const result = createAlarm(config, {
          ...(directive.day === undefined ? {} : { day: directive.day }),
          ...(directive.hour === undefined ? {} : { hour: directive.hour }),
          ...(directive.minute === undefined ? {} : { minute: directive.minute }),
          ...(directive.weekdays === undefined ? {} : { weekdays: directive.weekdays })
        }, now)
        if (!result.ok) {
          state.textOverride = result.text
          break
        }
        state.commands.push(alarmsDirective(config, now))
        break
      }
      case 'displayOff': {
        config.settings.general.clockEnabled = false
        config.settings.general.revision++
        state.commands.push(generalCommand(fresh, ''))
        state.generalSent = true
        break
      }
      case 'displayOn': {
        config.settings.general.clockEnabled = true
        config.settings.general.revision++
        state.commands.push(generalCommand(fresh, ''), { turn_on: false, type: 'pretty_mode' })
        state.generalSent = true
        break
      }
      case 'nightLightDisable':
      case 'nightLightEnable': {
        config.settings.nightLight.enabled = directive.type === 'nightLightEnable'
        config.settings.nightLight.revision++
        state.commands.push(nightLightCommand(fresh))
        break
      }
      case 'soundLouder': {
        config.settings.general.masterVolume = Math.min(100, config.settings.general.masterVolume + 10)
        config.settings.general.revision++
        state.commands.push({ level: config.settings.general.masterVolume, type: 'volume_control' })
        state.generalChanged = true
        state.generalDevice = fresh
        break
      }
      case 'soundQuieter': {
        config.settings.general.masterVolume = Math.max(10, config.settings.general.masterVolume - 10)
        config.settings.general.revision++
        state.commands.push({ level: config.settings.general.masterVolume, type: 'volume_control' })
        state.generalChanged = true
        state.generalDevice = fresh
        break
      }
      case 'soundSetLevel': {
        config.settings.general.masterVolume = directive.level * 10
        config.settings.general.revision++
        state.commands.push({ level: config.settings.general.masterVolume, type: 'volume_control' })
        state.generalChanged = true
        state.generalDevice = fresh
        break
      }
      case 'timerCancel': {
        pruneExpired(config, now)
        const result = cancelTimers(config, {
          ...(directive.all === undefined ? {} : { all: directive.all }),
          ...(directive.index === undefined ? {} : { index: directive.index })
        }, now)
        if (!result.ok) {
          state.textOverride = result.text
          break
        }
        state.commands.push(timersDirective(result.value.remaining))
        break
      }
      case 'timerSet': {
        pruneExpired(config, now)
        const result = addTimer(config, {
          ...(directive.minutes === undefined ? {} : { minutes: directive.minutes }),
          ...(directive.name === undefined ? {} : { name: directive.name }),
          ...(directive.seconds === undefined ? {} : { seconds: directive.seconds })
        }, now)
        if (!result.ok) {
          state.textOverride = result.text
          break
        }
        state.commands.push(timersDirective(config.timers.items))
        break
      }
      default: {
        logger.error(`unexpected directive in config path: ${JSON.stringify(directive)}`)
        break
      }
    }

    await storage.saveConfig(fresh)
  })
}

function generalCommand (device: DeviceInfo, actionText?: string): unknown {
  return {
    ...(actionText === undefined ? {} : { action_text: actionText }),
    settings: convertGeneralConfig(device.id, device.name, device.config.settings.general),
    type: 'general_settings_v1'
  }
}

function nightLightCommand (device: DeviceInfo): unknown {
  const nightLight = device.config.settings.nightLight
  return {
    settings: {
      color: nightLight.color,
      enabled: nightLight.enabled,
      id: nightLight.id,
      mode: nightLight.mode,
      revision: nightLight.revision,
      speed: nightLight.speed
    },
    type: 'night_light_settings_v1'
  }
}
