#!/usr/bin/env node

// Prints the publishable (non-private) monorepo packages, plus our own packages
// that live outside of the monorepo, as a JSON array of names.
//
// Used to exempt locally published (gatsby-dev-cli / verdaccio) versions and fresh
// releases of our external packages from Yarn 4's minimum release age gate, which
// otherwise quarantines them:
//
//   yarn config set --json npmPreapprovedPackages \
//     "$(node /path/to/gatsby/scripts/list-publishable-packages.js)"

const { getPackages } = require(`@lerna/project`)
const filterPackages = require(`@lerna/filter-packages`)
const path = require(`path`)

const rootPath = path.join(__dirname, `..`)

// Packages we maintain and publish from their own repositories
const externalPackages = [
  `@gatsbyjs/reach-router`,
  `@gatsbyjs/webpack-hot-middleware`,
]

getPackages(rootPath)
  .then(packages => {
    // last arg is `includePrivate` - private packages are never published
    const names = filterPackages(packages, [], [], false).map(pkg => pkg.name)

    console.log(JSON.stringify([...names, ...externalPackages].sort()))
  })
  .catch(err => {
    console.error(err)
    process.exit(1)
  })
