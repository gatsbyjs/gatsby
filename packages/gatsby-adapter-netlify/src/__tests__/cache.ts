import { execFile } from "child_process"
import fs from "fs-extra"
import { tmpdir } from "os"
import { dirname, join } from "path"
import { pathToFileURL } from "url"
import { promisify } from "util"

const itWhenSymlinksSupported = process.platform === `win32` ? it.skip : it

// `@netlify/cache-utils` is ESM-only, which Jest can't load, so run it in a separate Node.js process
const runCacheUtils = async (
  method: "save" | "restore",
  directory: string,
  cwd: string
): Promise<void> => {
  const script = `
    import { bindOpts } from ${JSON.stringify(
      pathToFileURL(require.resolve(`@netlify/cache-utils`)).href
    )}
    const cacheUtils = bindOpts({ cacheDir: ${JSON.stringify(
      join(cwd, `build-cache`)
    )} })
    const result = await cacheUtils.${method}([${JSON.stringify(
    directory
  )}], {})
    if (!result) throw new Error("${method} did not process any files")
  `
  await promisify(execFile)(
    process.execPath,
    [`--input-type=module`, `--eval`, script],
    { cwd }
  )
}

describe(`@netlify/cache-utils`, () => {
  let siteDir: string

  beforeEach(async () => {
    siteDir = await fs.mkdtemp(join(tmpdir(), `gatsby-adapter-netlify-`))
  })

  afterEach(async () => {
    await fs.remove(siteDir)
  })

  // npm creates `node_modules/.bin` symlinks inside `.cache` when Gatsby
  // auto-installs the adapter or its internal packages
  itWhenSymlinksSupported(
    `saves and restores a directory containing symlinks`,
    async () => {
      const nodeModules = join(siteDir, `.cache`, `adapters`, `node_modules`)
      const binary = join(nodeModules, `.bin`, `some-binary`)
      await fs.outputFile(join(nodeModules, `pkg`, `bin.js`), `content`)
      await fs.ensureDir(dirname(binary))
      await fs.symlink(join(`..`, `pkg`, `bin.js`), binary)

      await runCacheUtils(`save`, `.cache`, siteDir)
      await fs.remove(join(siteDir, `.cache`))
      await runCacheUtils(`restore`, `.cache`, siteDir)

      expect(await fs.readFile(binary, `utf8`)).toBe(`content`)
    }
  )
})
