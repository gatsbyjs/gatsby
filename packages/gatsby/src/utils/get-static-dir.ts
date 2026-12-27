import fs from "fs-extra"
import chokidar from "chokidar"
import nodePath from "path"
import { store } from "../redux"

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
      await fs.copy(staticDir, publicDir, { dereference: true })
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
