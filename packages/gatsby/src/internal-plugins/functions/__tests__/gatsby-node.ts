/**
 * @jest-environment node
 */
import chokidar from "chokidar"
import express from "express"
import fs from "fs-extra"
import { slash } from "gatsby-core-utils"
import gracefulFs from "graceful-fs"
import http from "http"
import type { AddressInfo } from "net"
import os from "os"
import path from "path"
import webpack from "webpack"

jest.mock(`gatsby-cli/lib/reporter`, () => {
  return { error: jest.fn(), log: jest.fn(), verbose: jest.fn() }
})

// Disable webpack's disk cache. All compilers created here share a cache directory,
// and closing one never finishes if another one moves its cache file first.
jest.mock(
  `webpack`,
  () =>
    new Proxy(jest.requireActual(`webpack`), {
      apply: (webpack, thisArg, [config, ...rest]): unknown =>
        webpack({ ...config, cache: false }, ...rest),
    })
)

jest.setTimeout(30000)

describe(`functions in develop`, () => {
  const originalCommand = process.env.gatsby_executing_command
  const reporter = {
    activityTimer: (): any => {
      return { start: jest.fn(), end: jest.fn(), panic: jest.fn() }
    },
    error: jest.fn(),
    log: jest.fn(),
    success: jest.fn(),
    verbose: jest.fn(),
    warn: jest.fn(),
  }

  let directory: string
  let server: http.Server
  let watchSpy: jest.SpyInstance
  let compilerSpy: jest.SpyInstance

  async function request(
    name: string
  ): Promise<{ status: number; body: string }> {
    const { port } = server.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${port}/api/${name}`)
    return { status: res.status, body: await res.text() }
  }

  beforeAll(async () => {
    process.env.gatsby_executing_command = `develop`

    // Requests touch the source file, which only works once its watcher is ready
    const watchersReady: Array<Promise<void>> = []
    const watch = chokidar.watch
    watchSpy = jest.spyOn(chokidar, `watch`).mockImplementation((...args) => {
      const watcher = watch(...args)
      watchersReady.push(
        new Promise(resolve => {
          watcher.once(`ready`, () => resolve())
        })
      )
      return watcher
    })
    compilerSpy = jest.spyOn(webpack.Compiler.prototype, `watch`)

    // Gatsby normalizes the site directory like this too. Without it, the globs
    // to watch don't work on Windows.
    directory = slash(
      await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), `gatsby-functions-`))
      )
    )
    for (const name of [`slow-write`, `lost-touch`, `deleted`]) {
      await fs.outputFile(
        path.join(directory, `src/api/${name}.js`),
        `export default function handler(req, res) { res.send("${name}") }`
      )
    }

    const { onPreBootstrap, onCreateDevServer } = require(`../gatsby-node`)
    const state = {
      program: { directory },
      config: {},
      flattenedPlugins: [],
      functions: [],
    }
    const store = {
      getState: (): typeof state => state,
      dispatch: ({ payload }): void => {
        state.functions = payload
      },
    }

    await onPreBootstrap({ reporter, store })
    const app = express()
    await onCreateDevServer({ reporter, app, store })
    server = http.createServer(app)
    await new Promise<void>(resolve => server.listen(0, resolve))
    await Promise.all(watchersReady)
  })

  afterAll(async () => {
    // Don't wait for requests that are stuck because a test failed
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await Promise.all(watchSpy.mock.results.map(({ value }) => value.close()))
    await Promise.all(
      compilerSpy.mock.contexts.map(
        compiler => new Promise(resolve => compiler.close(resolve))
      )
    )
    jest.restoreAllMocks()
    process.env.gatsby_executing_command = originalCommand
    await fs.remove(directory)
  })

  it(`waits for a function to be fully written before running it`, async () => {
    // Leave the compiled function half-written for a while
    const compiledFile = path.join(directory, `.cache/functions/slow-write.js`)
    const writeFile: any = gracefulFs.writeFile
    let onHalfWritten
    const halfWritten = new Promise(resolve => {
      onHalfWritten = resolve
    })
    const writeSpy = jest.spyOn(gracefulFs, `writeFile`).mockImplementation(((
      file,
      content,
      ...rest
    ) => {
      if (file !== compiledFile) {
        writeFile(file, content, ...rest)
        return
      }
      fs.writeFileSync(file, content.slice(0, content.length / 2))
      onHalfWritten()
      setTimeout(() => writeFile(file, content, ...rest), 1000)
    }) as any)

    const firstRequest = request(`slow-write`)
    await halfWritten
    const secondRequest = request(`slow-write`)

    const ok = { status: 200, body: `slow-write` }
    expect(await Promise.all([firstRequest, secondRequest])).toEqual([ok, ok])
    writeSpy.mockRestore()
  })

  it(`compiles on a later request if an earlier one didn't lead to it`, async () => {
    let onTouch
    const touched = new Promise(resolve => {
      onTouch = resolve
    })
    const touchSpy = jest
      .spyOn(fs, `utimesSync`)
      .mockImplementationOnce(() => onTouch())

    const firstRequest = request(`lost-touch`)
    await touched
    const secondRequest = request(`lost-touch`)

    const ok = { status: 200, body: `lost-touch` }
    expect(await Promise.all([firstRequest, secondRequest])).toEqual([ok, ok])
    touchSpy.mockRestore()
  })

  it(`compiles a function again if its compiled file was deleted`, async () => {
    const compiledFile = path.join(directory, `.cache/functions/deleted.js`)
    const ok = { status: 200, body: `deleted` }

    expect(await request(`deleted`)).toEqual(ok)
    await fs.remove(compiledFile)
    expect(await request(`deleted`)).toEqual(ok)
    // Jest caches the module, so the response alone doesn't prove it's back
    expect(await fs.pathExists(compiledFile)).toBe(true)
  })
})
