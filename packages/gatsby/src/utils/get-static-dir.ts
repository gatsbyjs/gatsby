import fs from "fs-extra"
import chokidar from "chokidar"
import nodePath from "path"
import { store } from "../redux"

/**
 * Check if a file is the same as when it was last copied. Copies keep the
 * modified time of the original, so that has to match. Updating a package can
 * change a file without changing that time, but it does change the ctime.
 */
const isAlreadyCopied = async (
  source: string,
  destination: string
): Promise<boolean> => {
  try {
    const [original, copy] = await Promise.all([
      fs.stat(source),
      fs.stat(destination),
    ])
    return (
      original.isFile() &&
      copy.isFile() &&
      original.size === copy.size &&
      original.mode === copy.mode &&
      original.mtime.getTime() === copy.mtime.getTime() &&
      original.ctimeMs <= copy.ctimeMs
    )
  } catch {
    return false
  }
}

/**
 * copyStaticDirs
 * --
 * Copy files from the static directory to the public directory
 */
export const copyStaticDirs = async (): Promise<void> => {
  const { flattenedPlugins } = store.getState()
  const publicDir = nodePath.join(process.cwd(), `public`)
  const siteStaticDir = nodePath.join(process.cwd(), `static`)

  const staticDirs = new Set(
    flattenedPlugins.map(plugin =>
      nodePath.resolve(plugin.pluginFilepath, `static`)
    )
  )
  // The site is a plugin too (default-site-plugin). Move it to the end, so that
  // it's only copied once and its files replace those from other plugins.
  staticDirs.delete(siteStaticDir)
  staticDirs.add(siteStaticDir)

  // One directory at a time, as they can contain the same files
  for (const staticDir of staticDirs) {
    if (await fs.pathExists(staticDir)) {
      await fs.copy(staticDir, publicDir, {
        dereference: true,
        preserveTimestamps: true,
        filter: async (source, destination) =>
          !(await isAlreadyCopied(source, destination)),
      })
    }
  }
}

/**
 * syncStaticDir
 * --
 * Set up a watcher to sync changes from the static directory to the public directory
 */
export const syncStaticDir = (): void => {
  const staticDir = nodePath.join(process.cwd(), `static`)
  chokidar
    .watch(staticDir)
    .on(`add`, path => {
      const relativePath = nodePath.relative(staticDir, path)
      fs.copy(path, `${process.cwd()}/public/${relativePath}`)
    })
    .on(`change`, path => {
      const relativePath = nodePath.relative(staticDir, path)
      fs.copy(path, `${process.cwd()}/public/${relativePath}`)
    })
}
