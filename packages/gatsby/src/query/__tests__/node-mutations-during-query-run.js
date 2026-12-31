/**
 * In `gatsby develop` nodes can change while queries are running. Queries that ran
 * before a change have to run again, and later queries have to see the change.
 */

jest.mock(`gatsby-cli/lib/reporter`, () => {
  const activity = () => {
    return { start: jest.fn(), setStatus: jest.fn(), end: jest.fn() }
  }
  return {
    log: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    verbose: jest.fn(),
    panicOnBuild: jest.fn(),
    activityTimer: activity,
    phantomActivity: activity,
  }
})

jest.mock(`fs-extra`, () => {
  return {
    ...jest.requireActual(`fs-extra`),
    outputFile: jest.fn(() => Promise.resolve()),
  }
})

jest.mock(`../../utils/cache-lmdb`, () => {
  return {
    __esModule: true,
    default: class MockedCache {
      init() {
        return this
      }
      get = () => Promise.resolve()
      set = () => Promise.resolve()
    },
  }
})

const { noop } = require(`lodash`)
const { store } = require(`../../redux`)
const { actions } = require(`../../redux/actions`)
const {
  createPageDependencyBatcher,
} = require(`../../redux/actions/add-page-dependency`)
const { getDataStore } = require(`../../datastore`)
const { build } = require(`../../schema`)
const { buildObjectType } = require(`../../schema/types/type-builders`)
const {
  MAX_RECOMPILES_WITH_NODE_CHANGES,
  watchNodeChanges,
} = require(`../../services/watch-node-changes`)
const { callRealApi } = require(`../../utils/call-deferred-api`)
const {
  waitUntilNodeMutationsComplete,
} = require(`../../utils/node-mutations-in-progress`)
const { setGatsbyPluginCache } = require(`../../utils/import-gatsby-plugin`)
const { GraphQLRunner } = require(`../graphql-runner`)
const { queryRunner } = require(`../query-runner`)
const { calcDirtyQueryIds } = require(`../`)

const owner = { name: `gatsby-source-test`, version: `1.0.0` }
const plugin = {
  name: `gatsby-transformer-test`,
  version: `1.0.0`,
  resolve: `/gatsby-transformer-test`,
  nodeAPIs: [`onCreateNode`],
  pluginOptions: {},
}
const queryId = `sq--test`

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const testNode = (status, id = `test-node`, type = `Test`, parent = null) => {
  return {
    id,
    slug: `a`,
    status,
    parent,
    children: [],
    internal: { type, contentDigest: status },
  }
}

// What the develop state machine does for actions that are called in `sourceNodes`
const mutate = (type, args) =>
  callRealApi({ type, payload: [args, owner] }, store)

const isDirty = (id = queryId) =>
  calcDirtyQueryIds(store.getState()).includes(id)

const runQuery = async (runner, query, id = queryId) => {
  const { data, errors } = await queryRunner(runner, {
    id,
    hash: id,
    componentPath: `/src/components/test.js`,
    context: { path: id },
    queryType: `static`,
    query,
  })
  expect(errors).toBeUndefined()
  return data
}

describe(`node mutations during query run`, () => {
  let onCreateNode
  let onChange
  let stopWatching

  const startQueryRun = async (recompileCount = 0) => {
    stopWatching?.()
    await getDataStore().ready()
    await build({})
    const graphqlRunner = new GraphQLRunner(store)
    stopWatching = watchNodeChanges({
      store,
      graphqlRunner,
      nodesMutatedDuringQueryRunRecompileCount: recompileCount,
    })(onChange)
    return graphqlRunner
  }

  beforeEach(async () => {
    onCreateNode = jest.fn()
    onChange = jest.fn()
    store.dispatch({ type: `DELETE_CACHE` })
    store.dispatch({ type: `SET_PROGRAM`, payload: { directory: __dirname } })
    store.dispatch({ type: `SET_SITE_FLATTENED_PLUGINS`, payload: [plugin] })
    setGatsbyPluginCache(plugin, `gatsby-node`, {
      onCreateNode: args => onCreateNode(args),
    })
    store.dispatch({ type: `REPLACE_STATIC_QUERY`, payload: { id: queryId } })
  })

  afterEach(async () => {
    await waitUntilNodeMutationsComplete()
    stopWatching?.()
    stopWatching = undefined
  })

  describe.each([
    [`a plain field`, `slug: { eq: "a" }`],
    [`a field with a resolver`, `shout: { eq: "A" }`],
  ])(`when filtering by %s`, (_name, filter) => {
    const query = `{
      test(${filter}) { status }
      allTest(filter: { ${filter} }) { totalCount nodes { status } }
    }`
    const resultWith = (...statuses) => {
      return {
        test: statuses.length ? { status: statuses[0] } : null,
        allTest: {
          totalCount: statuses.length,
          nodes: statuses.map(status => {
            return { status }
          }),
        },
      }
    }

    let runner
    beforeEach(async () => {
      store.dispatch(
        actions.createTypes(
          buildObjectType({
            name: `Test`,
            interfaces: [`Node`],
            fields: {
              slug: `String`,
              status: `String`,
              shout: {
                type: `String`,
                resolve: source => source.slug.toUpperCase(),
              },
            },
          }),
          owner
        )
      )
      mutate(`createNode`, testNode(`old`))
      mutate(`createNode`, testNode(`other`, `other-node`))
      await waitUntilNodeMutationsComplete()
      runner = await startQueryRun()
      expect(await runQuery(runner, query)).toEqual(resultWith(`old`, `other`))
      expect(isDirty()).toBe(false)
    })

    it(`finds another match if the first one is deleted`, async () => {
      mutate(`deleteNode`, testNode(`old`))
      expect(isDirty()).toBe(true)
      expect(await runQuery(runner, query)).toEqual(resultWith(`other`))
    })

    it(`finds a new node with a different id if all matches are deleted`, async () => {
      mutate(`deleteNode`, testNode(`old`))
      mutate(`deleteNode`, testNode(`other`, `other-node`))
      expect(await runQuery(runner, query)).toEqual(resultWith())
      expect(isDirty()).toBe(false)

      mutate(`createNode`, testNode(`new`, `new-node`))
      expect(isDirty()).toBe(true)
      expect(await runQuery(runner, query)).toEqual(resultWith(`new`))
      expect(isDirty()).toBe(false)
    })
  })

  it(`re-runs a query if onCreateNode adds a field after it ran`, async () => {
    const query = `{ test(fields: { slug: { eq: "/a" } }) { status } }`
    onCreateNode = async ({ node, actions }) => {
      await sleep(20)
      actions.createNodeField({ node, name: `slug`, value: `/a` })
    }
    mutate(`createNode`, testNode(`old`))
    await waitUntilNodeMutationsComplete()
    const runner = await startQueryRun()
    expect(await runQuery(runner, query)).toEqual({ test: { status: `old` } })

    mutate(`createNode`, testNode(`new`))
    expect(await runQuery(runner, query)).toEqual({ test: null })
    expect(isDirty()).toBe(false)

    await waitUntilNodeMutationsComplete()
    expect(isDirty()).toBe(true)
    expect(onChange).toHaveBeenCalledWith(`NODE_CHANGED_DURING_QUERY_RUN`)
    expect(await runQuery(runner, query)).toEqual({ test: { status: `new` } })
    expect(isDirty()).toBe(false)
  })

  it(`re-runs a query if onCreateNode re-creates a child node after it ran`, async () => {
    const query = `{ child(slug: { eq: "a" }) { status } }`
    onCreateNode = async ({ node, actions }) => {
      if (node.internal.type === `Test`) {
        await sleep(20)
        const child = testNode(node.status, `child-node`, `Child`, node.id)
        await actions.createNode(child)
        actions.createParentChildLink({ parent: node, child })
      }
    }
    mutate(`createNode`, testNode(`old`))
    await waitUntilNodeMutationsComplete()
    const runner = await startQueryRun()
    expect(await runQuery(runner, query)).toEqual({ child: { status: `old` } })

    mutate(`createNode`, testNode(`new`))
    expect(await runQuery(runner, query)).toEqual({ child: null })

    await waitUntilNodeMutationsComplete()
    expect(isDirty()).toBe(true)
    expect(await runQuery(runner, query)).toEqual({ child: { status: `new` } })
    expect(isDirty()).toBe(false)
  })

  it.each([
    [`the same`, `Test`, [`old`, `new`]],
    [`another`, `Other`, [`old`]],
  ])(
    `re-runs a query if a node of %s type changes while its fields are resolved`,
    async (_name, type, expected) => {
      let delay = 0
      const resolve = source => source.slug.toUpperCase()
      store.dispatch(
        actions.createTypes(
          [
            buildObjectType({
              name: `Test`,
              interfaces: [`Node`],
              fields: {
                status: `String`,
                one: { type: `String`, resolve },
                two: {
                  type: `String`,
                  resolve: async source => {
                    await sleep(delay)
                    return resolve(source)
                  },
                },
              },
            }),
            `type Other implements Node { status: String }`,
          ],
          owner
        )
      )
      mutate(`createNode`, testNode(`old`))
      await waitUntilNodeMutationsComplete()
      const runner = await startQueryRun()
      // `one` is already resolved when the actual query starts
      await runner.query(`{ test(one: { eq: "A" }) { status } }`, {}, {})

      const query = `{
        allTest(filter: { one: { eq: "A" }, two: { eq: "A" } }) { nodes { status } }
      }`
      delay = 30
      const running = runQuery(runner, query)
      await sleep(10)
      mutate(`createNode`, testNode(`new`, `new-node`, type))
      await running
      expect(isDirty()).toBe(true)

      const { allTest } = await runQuery(runner, query)
      expect(allTest.nodes.map(({ status }) => status)).toEqual(expected)
      expect(isDirty()).toBe(false)
    }
  )

  it(`waits for onCreateNode of child nodes that are created without awaiting them`, async () => {
    const query = `{ child(fields: { slug: { eq: "/a" } }) { status } }`
    onCreateNode = async ({ node, actions }) => {
      if (node.internal.type === `Test`) {
        // most transformer plugins don't wait for this
        actions.createNode(
          testNode(node.status, `child-node`, `Child`, node.id)
        )
      } else {
        await sleep(30)
        actions.createNodeField({ node, name: `slug`, value: `/a` })
      }
    }
    mutate(`createNode`, testNode(`old`))
    await waitUntilNodeMutationsComplete()
    const runner = await startQueryRun()
    expect(await runQuery(runner, query)).toEqual({ child: { status: `old` } })

    mutate(`createNode`, testNode(`new`))
    await sleep(15)
    expect(await runQuery(runner, query)).toEqual({ child: null })

    await waitUntilNodeMutationsComplete()
    expect(isDirty()).toBe(true)
    expect(await runQuery(runner, query)).toEqual({ child: { status: `new` } })
  })

  it(`returns existing nodes if other nodes change during every run`, async () => {
    let onResolve = noop
    store.dispatch(
      actions.createTypes(
        [
          buildObjectType({
            name: `Test`,
            interfaces: [`Node`],
            fields: {
              status: `String`,
              shout: {
                type: `String`,
                resolve: async source => {
                  await onResolve()
                  return source.slug.toUpperCase()
                },
              },
            },
          }),
          `type Other implements Node { status: String }`,
        ],
        owner
      )
    )
    mutate(`createNode`, testNode(`old`))
    await waitUntilNodeMutationsComplete()
    const runner = await startQueryRun()

    let runs = 0
    do {
      runs++
      onResolve = async () => {
        onResolve = noop
        mutate(`createNode`, testNode(`other-${runs}`, `other-node`, `Other`))
      }
      runner.nodeModel.onNodeChanged()
      expect(
        await runQuery(runner, `{ test(shout: { eq: "A" }) { status } }`)
      ).toEqual({ test: { status: `old` } })
    } while (isDirty() && runs < 20)
    expect(runs).toBe(4)
  })

  it(`doesn't wait forever for onCreateNode, but still notices late changes`, async () => {
    let finish
    mutate(`createNode`, testNode(`old`))
    await waitUntilNodeMutationsComplete()
    const runner = await startQueryRun()
    await runQuery(runner, `{ test(slug: { eq: "a" }) { status } }`)

    onCreateNode = async ({ node, actions }) => {
      await new Promise(resolve => {
        finish = resolve
      })
      actions.createNodeField({ node, name: `slug`, value: `/a` })
    }
    mutate(`createNode`, testNode(`new`))
    await runQuery(runner, `{ test(slug: { eq: "a" }) { status } }`)
    await waitUntilNodeMutationsComplete(20)
    // the query run ends
    stopWatching()
    stopWatching = undefined
    expect(isDirty()).toBe(false)

    finish()
    await waitUntilNodeMutationsComplete()
    expect(isDirty()).toBe(true)
  })

  it(`ignores mutations that don't change a node`, async () => {
    mutate(`createNode`, testNode(`old`))
    await waitUntilNodeMutationsComplete()
    const runner = await startQueryRun()
    await runQuery(runner, `{ test(slug: { eq: "a" }) { status } }`)
    const filtersCache = runner.nodeModel._filtersCache

    mutate(`createNode`, testNode(`old`))
    expect(runner.nodeModel._filtersCache).toBe(filtersCache)
    expect(onChange).not.toHaveBeenCalled()
    expect(isDirty()).toBe(false)
  })

  it(`ignores node changes that aren't caused by a deferred mutation`, async () => {
    mutate(`createNode`, testNode(`old`))
    await waitUntilNodeMutationsComplete()
    const runner = await startQueryRun()
    // e.g. a resolver that is added in `createResolvers`
    await store.dispatch(actions.createNode(testNode(`new`), owner))
    expect(runner.nodeModel.nodeChangeCount).toBe(0)
    expect(onChange).not.toHaveBeenCalled()
  })

  it(`stops re-running queries that change each other's data on every run`, async () => {
    mutate(`createNode`, testNode(`old`))
    mutate(`createNodeField`, {
      node: getDataStore().getNode(`test-node`),
      name: `slug`,
      value: `/a`,
    })
    await waitUntilNodeMutationsComplete()
    const ids = [`sq--one`, `sq--two`]
    store.dispatch({ type: `REMOVE_STATIC_QUERY`, payload: queryId })
    ids.forEach(id =>
      store.dispatch({ type: `REPLACE_STATIC_QUERY`, payload: { id } })
    )

    let recompiles = 0
    while (recompiles < 20 && ids.some(isDirty)) {
      const runner = await startQueryRun(recompiles)
      for (const id of ids.filter(isDirty)) {
        await runQuery(runner, `{ test(slug: { eq: "a" }) { status } }`, id)
        mutate(`createNodeField`, {
          node: getDataStore().getNode(`test-node`),
          name: `slug`,
          value: `/a`,
        })
      }
      recompiles++
    }
    expect(recompiles).toBe(MAX_RECOMPILES_WITH_NODE_CHANGES + 1)
  })

  it(`stops listening after the query run`, async () => {
    const runner = await startQueryRun()
    stopWatching()
    stopWatching = undefined
    mutate(`createNode`, testNode(`new`))
    expect(runner.nodeModel.nodeChangeCount).toBe(0)
  })
})
