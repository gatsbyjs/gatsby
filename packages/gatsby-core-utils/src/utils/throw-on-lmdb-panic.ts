import type { RootDatabase } from "lmdb"

type LmdbCallback = (status?: number | Error) => void

interface ILmdbEnv {
  startWriting: (address: number, callback: LmdbCallback) => void
  sync: (callback: LmdbCallback) => void
}

function isPanic(error: unknown): error is Error {
  return !!(error as Error | undefined)?.message?.startsWith(`MDB_PANIC`)
}

/**
 * After a fatal error, LMDB can't be used anymore. It doesn't tell us though:
 * the promises of later writes never settle, so whatever awaits them hangs
 * forever. This throws an uncaught exception instead, so the process fails.
 */
export function throwOnLmdbPanic(rootDb: RootDatabase, dbPath: string): void {
  // Not part of lmdb's public API, but there's no other way to know about this
  const env = (rootDb as unknown as { env?: ILmdbEnv }).env
  if (!env?.startWriting || !env.sync) {
    return
  }

  const { startWriting, sync } = env
  let hasThrown = false

  const throwUncaught = (panic: Error, cause?: Error): void => {
    if (hasThrown) {
      return
    }
    hasThrown = true

    const reason = cause ? `${panic.message} (${cause.message})` : panic.message
    // Throwing here directly would throw into lmdb's native code
    setImmediate(() => {
      throw new Error(
        `Gatsby can't use its database at "${dbPath}" anymore: ${reason}\n\nCheck that your disk isn't full or failing, then try again.`
      )
    })
  }

  // lmdb ignores errors from flushing to disk. Not all of them are fatal, but
  // if this one was, reading fails too.
  const checkedSync: ILmdbEnv["sync"] = callback =>
    sync.call(env, error => {
      if (error instanceof Error) {
        try {
          rootDb.get(`any-key`)
        } catch (readError) {
          if (isPanic(readError)) {
            throwUncaught(readError, error)
          }
        }
      }
      callback(error)
    })

  const checkedStartWriting: ILmdbEnv["startWriting"] = (address, callback) =>
    startWriting.call(env, address, status => {
      callback(status)
      if (isPanic(status)) {
        throwUncaught(status)
      }
    })

  // These are read-only on the prototype, so they can't be assigned
  Object.defineProperties(env, {
    sync: { value: checkedSync, configurable: true },
    startWriting: { value: checkedStartWriting, configurable: true },
  })
}
