import { Sema } from 'async-sema'

const locks = new Map<string, Sema>()

export async function withDeviceLock<T> (deviceId: string, action: () => Promise<T> | T): Promise<T> {
  const lock = lockFor(deviceId)
  await lock.acquire()
  try {
    return await action()
  } finally {
    lock.release()
  }
}

function lockFor (deviceId: string): Sema {
  let lock = locks.get(deviceId)
  if (!lock) {
    lock = new Sema(1)
    locks.set(deviceId, lock)
  }
  return lock
}
