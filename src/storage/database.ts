import { Column, DataSource, Entity, PrimaryColumn } from 'typeorm'

import { getLogger } from '../logger'
import { deviceConfig, DeviceConfig } from './types'

export interface DeviceInfo {
  config: DeviceConfig
  id: string
  name: string
}

@Entity('device')
class Device {
  @Column('simple-json')
  config!: unknown

  @PrimaryColumn('text')
  id!: string

  @Column('text')
  name!: string
}

export class DeviceStorage {
  private readonly dataSource: DataSource

  constructor (databaseUrl: string, sqlitePath = '') {
    this.dataSource = new DataSource({
      entities: [Device],
      synchronize: true,
      ...(sqlitePath
        ? {
            database: sqlitePath,
            type: 'better-sqlite3' as const
          }
        : {
            type: 'postgres' as const,
            url: databaseUrl
          })
    })
  }

  async getAll (): Promise<DeviceInfo[]> {
    return await this.dataSource.transaction(async manager => {
      const deviceRepository = manager.getRepository(Device)
      const devices = await deviceRepository.find()
      return devices.map(device => mapToDeviceInfo(device))
    })
  }

  async getOrCreate (deviceId: string, defaultConfig: DeviceConfig): Promise<DeviceInfo> {
    return await this.dataSource.transaction(async manager => {
      const deviceRepository = manager.getRepository(Device)
      const device = await deviceRepository.findOne({
        where: {
          id: deviceId
        }
      })
      if (device) {
        return mapToDeviceInfo(device)
      }

      const newDevice = deviceRepository.create()
      newDevice.id = deviceId
      newDevice.name = `VK Capsula #${Math.floor(Math.random() * 1000)}`
      newDevice.config = defaultConfig
      await deviceRepository.save(newDevice)
      return mapToDeviceInfo(newDevice)
    })
  }

  async init (): Promise<void> {
    await this.dataSource.initialize()
  }

  async saveConfig (deviceInfo: DeviceInfo): Promise<void> {
    const logger = getLogger()
    logger.debug(`saveConfig: ${deviceInfo.id} alarms.rev=${deviceInfo.config.settings.alarms.revision} timers=${deviceInfo.config.timers.items.length}`)
    await this.dataSource.transaction(async manager => {
      const deviceRepository = manager.getRepository(Device)
      const device = await deviceRepository.findOne({
        where: {
          id: deviceInfo.id
        }
      })
      if (device) {
        device.config = deviceInfo.config
        await deviceRepository.save(device)
        logger.debug(`saveConfig: ${deviceInfo.id} row written`)
        return
      }
      throw new Error(`device ${deviceInfo.id} not found`)
    })
  }

  async updateNameAndConfig (deviceId: string, name: string | undefined,
    config: DeviceConfig | undefined): Promise<DeviceInfo> {
    return await this.dataSource.transaction(async manager => {
      const deviceRepository = manager.getRepository(Device)
      const device = await deviceRepository.findOne({
        where: {
          id: deviceId
        }
      })
      if (device) {
        if (name !== undefined) {
          device.name = name
          config = deviceConfig.parse(device.config)
          config.settings.general.revision++
        }
        if (config !== undefined) {
          device.config = config
        }
        await deviceRepository.save(device)
        return mapToDeviceInfo(device)
      }
      throw new Error(`device ${deviceId} not found`)
    })
  }
}

function mapToDeviceInfo (device: Device): DeviceInfo {
  return {
    config: deviceConfig.parse(device.config),
    id: device.id,
    name: device.name
  }
}
