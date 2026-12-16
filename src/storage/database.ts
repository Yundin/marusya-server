import { Column, DataSource, Entity, EntityManager, PrimaryColumn, Repository } from 'typeorm'
import { Sema } from 'async-sema'

import { getLogger } from '../logger'
import { deviceConfig, DeviceConfig } from './types'
import { getDefaultDeviceConfig } from './defaults'

export interface DeviceInfo {
  config: DeviceConfig
  id: string
  name: string
}

interface DeviceLike {
  config: unknown
  id: string
  name: string
}

@Entity('device')
class DevicePostgres implements DeviceLike {
  @Column('jsonb')
  config!: unknown

  @PrimaryColumn('text')
  id!: string

  @Column('text')
  name!: string
}

@Entity('device')
class DeviceSqlite implements DeviceLike {
  @Column('simple-json')
  config!: unknown

  @PrimaryColumn('text')
  id!: string

  @Column('text')
  name!: string
}

export class DeviceStorage {
  private readonly dataSource: DataSource
  private readonly sqlitePath: string
  private readonly txLock = new Sema(1)

  constructor (databaseUrl: string, sqlitePath = '') {
    this.sqlitePath = sqlitePath
    this.dataSource = new DataSource({
      entities: sqlitePath ? [DeviceSqlite] : [DevicePostgres],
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

  private repo (manager: EntityManager): Repository<DeviceLike> {
    return this.sqlitePath
      ? (manager.getRepository(DeviceSqlite) as Repository<DeviceLike>)
      : (manager.getRepository(DevicePostgres) as Repository<DeviceLike>)
  }

  private async transaction<T> (work: (repo: Repository<DeviceLike>) => Promise<T>): Promise<T> {
    await this.txLock.acquire()
    try {
      return await this.dataSource.transaction(async manager => work(this.repo(manager)))
    } finally {
      this.txLock.release()
    }
  }

  async getAll (): Promise<DeviceInfo[]> {
    try {
      return await this.transaction(async deviceRepository => {
        const devices = await deviceRepository.find()
        return devices.map(device => mapToDeviceInfo(device))
      })
    } catch (error) {
      getLogger().warn('failed to hydrate device rows, falling back to raw query', error)
      const rows = (await this.dataSource.query('SELECT id, name, config FROM device')) as
        Array<{ id: string, name: string, config: unknown }>
      return rows.map(row => mapToDeviceInfo({ config: row.config, id: row.id, name: row.name }))
    }
  }

  async getOrCreate (deviceId: string, defaultConfig: DeviceConfig): Promise<DeviceInfo> {
    return await this.transaction(async deviceRepository => {
      let device: DeviceLike | null
      try {
        device = await deviceRepository.findOne({
          where: {
            id: deviceId
          }
        })
      } catch (error) {
        getLogger().warn(`failed to hydrate device ${deviceId}, falling back to defaults`, error)
        return { config: getDefaultDeviceConfig(), id: deviceId, name: '' }
      }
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
    await this.transaction(async deviceRepository => {
      let device: DeviceLike | null
      try {
        device = await deviceRepository.findOne({
          where: {
            id: deviceInfo.id
          }
        })
      } catch (error) {
        getLogger().warn(`failed to hydrate device ${deviceInfo.id}, rewriting row`, error)
        device = null
      }
      if (device) {
        device.config = deviceInfo.config
        await deviceRepository.save(device)
        return
      }
      const healed = deviceRepository.create()
      healed.id = deviceInfo.id
      healed.name = deviceInfo.name
      healed.config = deviceInfo.config
      await deviceRepository.save(healed)
    })
  }

  async updateNameAndConfig (deviceId: string, name: string | undefined,
    config: DeviceConfig | undefined): Promise<DeviceInfo> {
    return await this.transaction(async deviceRepository => {
      let device: DeviceLike | null
      try {
        device = await deviceRepository.findOne({
          where: {
            id: deviceId
          }
        })
      } catch (error) {
        throw new Error(`device ${deviceId} config is corrupted: ${String(error)}`)
      }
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

function mapToDeviceInfo (device: DeviceLike): DeviceInfo {
  let config: DeviceConfig
  try {
    config = deviceConfig.parse(device.config)
  } catch (error) {
    getLogger().warn(`failed to parse config for ${device.id}, falling back to defaults`, error)
    config = getDefaultDeviceConfig()
  }
  return {
    config,
    id: device.id,
    name: device.name
  }
}
