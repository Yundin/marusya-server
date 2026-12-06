import { randomUUID } from 'node:crypto'

import { getEnvironment } from '../environment'
import { DeviceConfig, deviceConfig } from './types'

// deepDefault вычисляет функцию-дефолт (randomUUID) один раз при сборке схемы, а
// zod возвращает значение дефолта ПО ССЫЛКЕ: без structuredClone все новые девайсы
// получили бы один и тот же объект конфига. nightLight.id после parse({}) к тому же
// одинаков у всех — подменяем свежим uuid (см. specs/full-feature-set/02-implement.md §3.1).
export function getDefaultDeviceConfig (): DeviceConfig {
  const config = structuredClone(deviceConfig.parse({}))
  config.settings.general.timezone = getEnvironment().DEVICE_TIMEZONE
  config.settings.nightLight.id = randomUUID()
  return config
}
