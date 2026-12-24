// Forked from physical-cpu-count package from npm
import os from "os"
import childProcess from "child_process"

function exec(command: string): string {
  const output = childProcess.execSync(command, {
    encoding: `utf8`,
    // Suppress stderr so a missing/blocked binary (e.g. the removed WMIC)
    // cannot leak shell error text ("'WMIC' is not recognized...") into
    // Gatsby's console output.
    stdio: [`ignore`, `pipe`, `ignore`],
  })
  return output
}

/*
 * Fallback if child process fails to receive CPU count
 */
function fallbackToNodeJSCheck(): number {
  const cores = os.cpus().filter(function (cpu, index) {
    const hasHyperthreading = cpu.model.includes(`Intel`)
    const isOdd = index % 2 === 1
    return !hasHyperthreading || isOdd
  })

  return cores.length
}

export function getPhysicalCpuCount(): number {
  const platform = os.platform()
  try {
    if (platform === `linux`) {
      const output = exec(
        `lscpu -p | grep -E -v "^#" | sort -u -t, -k 2,4 | wc -l`
      )
      return Number(output.trim())
    }

    if (platform === `darwin`) {
      const output = exec(`sysctl -n hw.physicalcpu_max`)
      return Number(output.trim())
    }

    if (platform === `win32`) {
      // WMIC is deprecated and has been removed from Windows 11
      // (24H2, 25H2, 26H1, and fully removed for all users in the
      // September update). Use the supported PowerShell CIM cmdlet instead,
      // which exposes the same Win32_Processor.NumberOfCores data.
      const output = exec(
        `powershell.exe -NoProfile -NonInteractive -Command "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum"`
      )
      const total = Number(output.trim())
      if (!isNaN(total) && total > 0) {
        return total
      }
    }
  } catch (err) {
    // carry on
  }

  return fallbackToNodeJSCheck()
}
