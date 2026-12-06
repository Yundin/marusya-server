// Стейт девайса для LLM: metadata.readyToUse процессора (§5 02-implement.md).
// Значения — ТОЛЬКО строки (Differ процессора сравнивает через !==).

import { describeAlarms } from './skills/alarms'
import { MONTHS_GENITIVE, WEEKDAYS_NOMINATIVE, zonedTime } from './skills/time'
import { activeTimers, describeTimers } from './skills/timers'
import { DeviceInfo } from './storage/database'

export interface DeviceSnapshot {
  bluetoothConnected?: boolean
  bluetoothPairing?: boolean
  clockBrightness?: number
  demoMode?: boolean
  micOn?: boolean
  updatedAt: number
  volume?: number
}

// Снапшот считается свежим 6 часов (§5.1); старше — громкость берём из конфига
const SNAPSHOT_TTL_MS = 6 * 60 * 60 * 1000

export class DeviceRuntime {
  private readonly snapshots = new Map<string, DeviceSnapshot>()

  get (deviceId: string): DeviceSnapshot | undefined {
    return this.snapshots.get(deviceId)
  }

  set (deviceId: string, snapshot: Omit<DeviceSnapshot, 'updatedAt'>): void {
    this.snapshots.set(deviceId, {
      ...snapshot,
      updatedAt: Date.now()
    })
  }
}

export function buildReadyToUseState (device: DeviceInfo, snapshot: DeviceSnapshot | undefined,
  now: Date): Record<string, { description: string, value: string }> {
  const config = device.config
  const tz = config.settings.general.timezone
  const zoned = zonedTime(now, tz)
  const timeString = `${WEEKDAYS_NOMINATIVE[zoned.weekday]}, ${zoned.day} ${MONTHS_GENITIVE[zoned.month - 1]} ${zoned.year}, ` +
    `${String(zoned.hour).padStart(2, '0')}:${String(zoned.minute).padStart(2, '0')}:${String(zoned.second).padStart(2, '0')}`

  const snapshotFresh = snapshot !== undefined && now.getTime() - snapshot.updatedAt < SNAPSHOT_TTL_MS
  const volume = snapshotFresh && snapshot.volume !== undefined
    ? snapshot.volume
    : config.settings.general.masterVolume

  const state: Record<string, { description: string, value: string }> = {
    alarms: {
      description: 'Активные будильники',
      value: describeAlarms(config, now)
    },
    clock_display: {
      description: 'Часы на дисплее',
      value: config.settings.general.clockEnabled ? 'включены' : 'выключены'
    },
    current_time: {
      description: 'Текущие дата и время на колонке',
      value: timeString
    },
    night_light: {
      description: 'Ночник',
      value: config.settings.nightLight.enabled
        ? `включён, ${config.settings.nightLight.color}, ${config.settings.nightLight.mode}`
        : 'выключен'
    },
    timers: {
      description: 'Активные таймеры (номер, длительность, осталось)',
      value: describeTimers(activeTimers(config, now), now)
    },
    timezone: {
      description: 'Часовой пояс колонки',
      value: tz
    },
    volume: {
      description: 'Громкость колонки',
      value: `${volume} из 100`
    }
  }

  if (snapshot !== undefined) {
    state['bluetooth'] = {
      description: 'Bluetooth колонки',
      value: snapshot.bluetoothConnected === true
        ? 'подключено устройство'
        : (snapshot.bluetoothPairing === true
            ? 'режим сопряжения'
            : 'выключен')
    }
  }

  return state
}
