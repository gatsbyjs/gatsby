import fs from "fs-extra"
import { open, RootDatabase } from "lmdb"
import os from "os"
import path from "path"
import { throwOnLmdbPanic } from "../utils/throw-on-lmdb-panic"

const panic = `MDB_PANIC: Update of meta page failed or environment had fatal error`

type Callback = (status?: number | Error) => void

// lmdb's methods are read-only and on the prototype, so do the same here
function createFakeDb({
  writeStatus = 0,
  syncError,
  readError,
}: {
  writeStatus?: number | Error
  syncError?: Error
  readError?: Error
}): any {
  const readOnly = (value: unknown): PropertyDescriptor => {
    return { value, writable: false }
  }
  const env = Object.create(
    Object.create(Object.prototype, {
      startWriting: readOnly((_address: number, callback: Callback) =>
        callback(writeStatus)
      ),
      sync: readOnly((callback: Callback) => callback(syncError)),
    })
  )
  const get = (): void => {
    if (readError) {
      throw readError
    }
  }
  return { env, get }
}

describe(`throwOnLmdbPanic`, () => {
  let thrown: Array<Error>

  beforeEach(() => {
    thrown = []

    // Collect what would be uncaught exceptions
    const realSetImmediate = global.setImmediate
    jest.spyOn(global, `setImmediate`).mockImplementation(((fn, ...args) =>
      realSetImmediate(() => {
        try {
          fn(...args)
        } catch (error) {
          thrown.push(error)
        }
      })) as any)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const wait = (): Promise<void> =>
    new Promise(resolve => setTimeout(resolve, 50))

  it(`keeps a real database working`, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `gatsby-lmdb-panic-`))
    const db: RootDatabase = open({ name: `root`, path: path.join(dir, `db`) })
    const { startWriting, sync } = (db as any).env

    try {
      throwOnLmdbPanic(db, `test-db`)
      // If this fails, lmdb's internals changed and we don't notice panics
      expect((db as any).env.startWriting).not.toBe(startWriting)
      expect((db as any).env.sync).not.toBe(sync)

      await db.put(`key`, `value`)
      await db.flushed
      await wait()

      expect(db.get(`key`)).toBe(`value`)
      expect(thrown).toEqual([])
    } finally {
      await db.close()
      await fs.remove(dir)
    }
  })

  it(`throws when lmdb can't write anymore`, async () => {
    const db = createFakeDb({ writeStatus: new Error(panic) })
    throwOnLmdbPanic(db, `test-db`)

    const callback = jest.fn()
    db.env.startWriting(0, callback)
    db.env.startWriting(0, callback)
    await wait()

    expect(callback).toHaveBeenCalledTimes(2)
    expect(thrown).toHaveLength(1)
    expect(thrown[0].message).toContain(`"test-db" anymore: ${panic}\n`)
  })

  it(`throws when flushing to disk broke the database`, async () => {
    const db = createFakeDb({
      syncError: new Error(`Input/output error`),
      readError: new Error(panic),
    })
    throwOnLmdbPanic(db, `test-db`)

    const callback = jest.fn()
    db.env.sync(callback)
    await wait()

    expect(callback).toHaveBeenCalledTimes(1)
    expect(thrown).toHaveLength(1)
    expect(thrown[0].message).toContain(`${panic} (Input/output error)`)
  })

  it(`doesn't throw when the database still works after a failed flush`, async () => {
    const db = createFakeDb({ syncError: new Error(`Input/output error`) })
    throwOnLmdbPanic(db, `test-db`)

    db.env.sync(() => {})
    await wait()

    expect(thrown).toEqual([])
  })

  it(`leaves other write errors to lmdb, as it rejects those writes`, async () => {
    const db = createFakeDb({ writeStatus: new Error(`Input/output error`) })
    throwOnLmdbPanic(db, `test-db`)

    db.env.startWriting(0, () => {})
    await wait()

    expect(thrown).toEqual([])
  })
})
