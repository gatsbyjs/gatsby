import os from "os"
import childProcess from "child_process"
import { getPhysicalCpuCount } from "../physical-cpu-count"

jest.mock(`child_process`, () => {
  return {
    execSync: jest.fn(),
  }
})

const mockedExecSync = childProcess.execSync as jest.MockedFunction<
  typeof childProcess.execSync
>

describe(`getPhysicalCpuCount`, () => {
  afterEach(() => {
    jest.resetAllMocks()
    jest.restoreAllMocks()
  })

  it(`uses PowerShell CIM on win32 instead of WMIC`, () => {
    jest.spyOn(os, `platform`).mockReturnValue(`win32`)
    mockedExecSync.mockReturnValue(`8\n`)

    const result = getPhysicalCpuCount()

    expect(result).toBe(8)
    const command = mockedExecSync.mock.calls[0][0] as string
    expect(command).toContain(`Get-CimInstance Win32_Processor`)
    expect(command).not.toContain(`WMIC`)
  })

  it(`redirects stderr so shell errors cannot leak`, () => {
    jest.spyOn(os, `platform`).mockReturnValue(`win32`)
    mockedExecSync.mockReturnValue(`8\n`)

    getPhysicalCpuCount()

    const options = mockedExecSync.mock.calls[0][1] as any
    expect(options.stdio).toEqual([`ignore`, `pipe`, `ignore`])
  })

  it(`falls back when the command fails`, () => {
    jest.spyOn(os, `platform`).mockReturnValue(`win32`)
    mockedExecSync.mockImplementation(() => {
      throw new Error(`'WMIC' is not recognized`)
    })

    const result = getPhysicalCpuCount()
    expect(result).toBeGreaterThan(0)
  })

  it(`falls back when PowerShell returns a non-numeric value`, () => {
    jest.spyOn(os, `platform`).mockReturnValue(`win32`)
    mockedExecSync.mockReturnValue(`not-a-number\n`)

    const result = getPhysicalCpuCount()
    expect(Number.isNaN(result)).toBe(false)
    expect(result).toBeGreaterThan(0)
  })

  it(`still uses sysctl on darwin`, () => {
    jest.spyOn(os, `platform`).mockReturnValue(`darwin`)
    mockedExecSync.mockReturnValue(`8\n`)
    expect(getPhysicalCpuCount()).toBe(8)
  })

  it(`still uses lscpu on linux`, () => {
    jest.spyOn(os, `platform`).mockReturnValue(`linux`)
    mockedExecSync.mockReturnValue(`8\n`)
    expect(getPhysicalCpuCount()).toBe(8)
  })
})
