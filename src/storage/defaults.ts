import { randomUUID } from 'node:crypto'

import { getEnvironment } from '../environment'
import { DeviceConfig, deviceConfig } from './types'

export function getDefaultDeviceConfig (): DeviceConfig {
  const config = structuredClone(deviceConfig.parse({}))
  config.settings.general.timezone = getEnvironment().DEVICE_TIMEZONE
  config.settings.nightLight.id = randomUUID()
  return config
}
