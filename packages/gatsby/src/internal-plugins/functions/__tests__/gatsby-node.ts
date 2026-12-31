/**
 * @jest-environment node
 */
import chokidar from "chokidar"
import express from "express"
import fs from "fs-extra"
import gracefulFs from "graceful-fs"
import http from "http"
import type { AddressInfo } from "net"
import os from "os"
import path from "path"
import webpack from "webpack"

jest.mock(`gatsby-cli/lib/reporter`, () => {
  return { error: jest.fn(), log: jest.fn(), verbose: jest.fn() }
})

jest.setTimeout(60000)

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

  beforeEach(async () => {
    process.env.gatsby_executing_command = `develop`
    watchSpy = jest.spyOn(chokidar, `watch`)
    compilerSpy = jest.spyOn(webpack.Compiler.prototype, `watch`)

    directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), `gatsby-functions-`))
    )
    await fs.outputFile(
      path.join(directory, `src/api/test.js`),
      `export default function handler(req, res) { res.send("ok") }`
    )
  })

  afterEach(async () => {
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
    const { port } = server.address() as AddressInfo
    const request = async (): Promise<{ status: number; body: string }> => {
      const res = await fetch(`http://127.0.0.1:${port}/api/test`)
      return { status: res.status, body: await res.text() }
    }

    // Leave the compiled function half-written for a while
    const compiledFile = path.join(directory, `.cache`, `functions`, `test.js`)
    const writeFile: any = gracefulFs.writeFile
    let onHalfWritten
    const halfWritten = new Promise(resolve => {
      onHalfWritten = resolve
    })
    jest.spyOn(gracefulFs, `writeFile`).mockImplementation(((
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

    const firstRequest = request()
    await halfWritten
    const secondRequest = request()

    const ok = { status: 200, body: `ok` }
    expect(await Promise.all([firstRequest, secondRequest])).toEqual([ok, ok])
  })
})
