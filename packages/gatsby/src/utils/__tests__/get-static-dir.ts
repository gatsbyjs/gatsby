import fs from "fs-extra"
import os from "os"
import path from "path"
import { copyStaticDirs } from "../get-static-dir"
import { store } from "../../redux"

jest.mock(`../../redux`, () => {
  return { store: { getState: jest.fn() } }
})

describe(`copyStaticDirs`, () => {
  let root: string
  let site: string
  let plugin: string

  const readPublic = (file: string): Promise<string> =>
    fs.readFile(path.join(site, `public`, file), `utf8`)

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), `gatsby-static-dir-`))
    site = path.join(root, `site`)
    plugin = path.join(root, `plugin`)
    await fs.ensureDir(site)
    await fs.ensureDir(plugin)

    jest.spyOn(process, `cwd`).mockReturnValue(site)
    ;(store.getState as jest.Mock).mockReturnValue({
      flattenedPlugins: [
        { name: `plugin`, pluginFilepath: plugin },
        { name: `default-site-plugin`, pluginFilepath: site },
      ],
    })
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    await fs.remove(root)
  })

  it(`copies the static directories of the site and its plugins`, async () => {
    await fs.outputFile(path.join(plugin, `static`, `plugin.txt`), `plugin`)
    await fs.outputFile(path.join(site, `static`, `a`, `site.txt`), `site`)

    await copyStaticDirs()

    expect(await readPublic(`plugin.txt`)).toBe(`plugin`)
    expect(await readPublic(`a/site.txt`)).toBe(`site`)
  })

  it(`uses the site's file if a plugin has the same one`, async () => {
    await fs.outputFile(path.join(plugin, `static`, `same.txt`), `from plugin`)
    await fs.outputFile(path.join(site, `static`, `same.txt`), `from site`)

    await copyStaticDirs()

    expect(await readPublic(`same.txt`)).toBe(`from site`)
  })

  it(`copies the site's static directory once`, async () => {
    await fs.outputFile(path.join(site, `static`, `site.txt`), `site`)
    const copy = jest.spyOn(fs, `copy`)

    await copyStaticDirs()

    expect(copy).toHaveBeenCalledTimes(1)
  })

  it(`copies the files that symlinks point to`, async () => {
    await fs.outputFile(path.join(root, `target`, `file.txt`), `linked`)
    await fs.ensureDir(path.join(site, `static`))
    await fs.symlink(
      path.join(root, `target`),
      path.join(site, `static`, `link`),
      `junction`
    )

    await copyStaticDirs()

    const link = await fs.lstat(path.join(site, `public`, `link`))
    expect(link.isDirectory()).toBe(true)
    expect(await readPublic(`link/file.txt`)).toBe(`linked`)
  })

  it(`does nothing if there are no static directories`, async () => {
    await copyStaticDirs()

    expect(await fs.pathExists(path.join(site, `public`))).toBe(false)
  })

  describe(`when the files were copied before`, () => {
    const time = new Date(`2020-01-01T00:00:00Z`)
    let original: string
    let copy: string

    beforeEach(async () => {
      original = path.join(site, `static`, `file.txt`)
      copy = path.join(site, `public`, `file.txt`)
      await fs.outputFile(original, `before`)
      await fs.utimes(original, time, time)
      await copyStaticDirs()
    })

    it(`doesn't copy a file that is the same`, async () => {
      const { ctimeMs } = await fs.stat(copy)

      await copyStaticDirs()

      expect((await fs.stat(copy)).ctimeMs).toBe(ctimeMs)
    })

    it(`copies a file that changed`, async () => {
      await fs.writeFile(original, `after!`)

      await copyStaticDirs()

      expect(await readPublic(`file.txt`)).toBe(`after!`)
    })

    it(`copies a file that changed but has the same size and modified time`, async () => {
      // Make sure that the ctime is different
      await new Promise(resolve => setTimeout(resolve, 20))
      await fs.writeFile(original, `after!`)
      await fs.utimes(original, time, time)

      await copyStaticDirs()

      expect(await readPublic(`file.txt`)).toBe(`after!`)
    })

    it(`copies a file again if its copy was changed`, async () => {
      await fs.writeFile(copy, `edited`)

      await copyStaticDirs()

      expect(await readPublic(`file.txt`)).toBe(`before`)
    })

    it(`uses the site's file if a plugin's file has the same size`, async () => {
      await fs.outputFile(path.join(plugin, `static`, `file.txt`), `plugin`)

      await copyStaticDirs()

      expect(await readPublic(`file.txt`)).toBe(`before`)
    })
  })
})
