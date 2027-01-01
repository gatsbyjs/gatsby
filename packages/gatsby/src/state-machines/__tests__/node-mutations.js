/**
 * Uses the real develop and waiting state machines with real node mutations and queries.
 * Only the services that aren't relevant here are replaced.
 */
const { assign, interpret } = require(`xstate`)
const reporter = require(`gatsby-cli/lib/reporter`)
const { store, emitter } = require(`../../redux`)
const { actions } = require(`../../redux/actions`)
const { getDataStore, getNode } = require(`../../datastore`)
const { build } = require(`../../schema`)
const { buildObjectType } = require(`../../schema/types/type-builders`)
const { setGatsbyPluginCache } = require(`../../utils/import-gatsby-plugin`)
const {
  waitUntilNodeMutationsComplete,
} = require(`../../utils/node-mutations-in-progress`)
const { GraphQLRunner } = require(`../../query/graphql-runner`)
const { queryRunner } = require(`../../query/query-runner`)
const { calcDirtyQueryIds } = require(`../../query`)
const {
  createPageDependencyBatcher,
} = require(`../../redux/actions/add-page-dependency`)
const { developMachine } = require(`../develop`)
const { waitingMachine } = require(`../waiting`)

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
    panic: jest.fn(),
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
    default: class {
      init() {
        return this
      }
      get = () => Promise.resolve()
      set = () => Promise.resolve()
    },
  }
})
jest.mock(`../../redux/save-state`, () => {
  return { saveState: jest.fn() }
})

jest.setTimeout(20000)

const owner = { name: `source`, version: `1.0.0` }
const plugin = {
  name: `transformer`,
  version: `1.0.0`,
  resolve: `/transformer`,
  nodeAPIs: [`onCreateNode`],
  pluginOptions: {},
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const testNode = (id, status) => {
  return {
    id,
    status,
    parent: null,
    children: [],
    internal: { type: `Test`, contentDigest: status },
  }
}

const enqueue = (type, node) =>
  emitter.emit(`ENQUEUE_NODE_MUTATION`, { type, payload: [node, owner] })

describe(`node mutations in the develop state machine`, () => {
  let onCreateNode
  let queries
  let queryRuns
  let service

  const waitFor = async condition => {
    for (let i = 0; i < 500 && !condition(); i++) {
      await sleep(10)
    }
    expect(condition()).toBe(true)
  }

  const isWaiting = () => service.state.value === `waiting`

  // `waiting` is also entered in between, and it collects mutations for 500ms before
  // it runs them, so make sure that it stays there for longer
  const waitUntilIdle = async () => {
    let idleSince = Date.now()
    await waitFor(() => {
      if (!isWaiting()) {
        idleSince = Date.now()
      }
      return Date.now() - idleSince > 700
    })
  }

  const start = async () => {
    const buildSchema = async () => {
      await getDataStore().ready()
      await build({})
      return { graphqlRunner: new GraphQLRunner(store) }
    }
    const runQueries = async ({ graphqlRunner }) => {
      const queryIds = calcDirtyQueryIds(store.getState())
      queryRuns.push(queryIds)
      await sleep(20)
      await Promise.all(
        queryIds.map(id =>
          queryRunner(graphqlRunner, {
            id,
            hash: id,
            componentPath: `/src/components/test.js`,
            context: { path: id },
            queryType: `static`,
            query: queries[id],
          })
        )
      )
      createPageDependencyBatcher.flush()
      await waitUntilNodeMutationsComplete()
    }

    service = interpret(
      developMachine
        .withConfig({
          services: {
            initialize: async () => {
              return { store, workerPool: null }
            },
            initializeData: buildSchema,
            recreatePages: buildSchema,
            reloadData: buildSchema,
            postBootstrap: async () => {},
            startWebpackServer: async () => {},
            waitForMutations: waitingMachine,
            runQueries,
          },
          actions: {
            spawnWebpackListener: () => {},
            assignServers: assign({ compiler: {} }),
          },
        })
        .withContext({ program: {}, store })
    )
    service.start()
    await waitUntilIdle()
  }

  beforeEach(() => {
    jest.clearAllMocks()
    onCreateNode = jest.fn()
    queries = {}
    queryRuns = []
    store.dispatch({ type: `DELETE_CACHE` })
    store.dispatch({ type: `SET_PROGRAM`, payload: { directory: __dirname } })
    store.dispatch({ type: `SET_SITE_FLATTENED_PLUGINS`, payload: [plugin] })
    setGatsbyPluginCache(plugin, `gatsby-node`, {
      onCreateNode: args => onCreateNode(args),
    })
  })

  afterEach(async () => {
    service.stop()
    await waitUntilNodeMutationsComplete()
  })

  it(`doesn't run a batch again if a page is requested while it's running`, async () => {
    await start()
    // the parent machine and the child share their batch from now on
    enqueue(`createNode`, testNode(`first`, `1`))
    await waitUntilIdle()

    onCreateNode = jest.fn(() => sleep(300))
    enqueue(`createNode`, testNode(`second`, `1`))
    await waitFor(() => onCreateNode.mock.calls.length > 0)
    emitter.emit(`QUERY_RUN_REQUESTED`, { pagePath: `/` })
    await waitFor(() => !isWaiting())
    enqueue(`deleteNode`, testNode(`second`, `1`))
    expect(getNode(`second`)).toBeUndefined()

    await waitUntilIdle()
    expect(getNode(`second`)).toBeUndefined()
  })

  it(`doesn't panic if several resolvers change nodes on every run`, async () => {
    let count = 0
    store.dispatch(
      actions.createTypes(
        buildObjectType({
          name: `Test`,
          interfaces: [`Node`],
          fields: {
            status: `String`,
            change: {
              type: `String`,
              args: { delay: `Int` },
              resolve: async (_source, { delay }) => {
                await sleep(delay)
                enqueue(`createNode`, testNode(`node-${delay}`, `${count++}`))
                return `done`
              },
            },
          },
        }),
        owner
      )
    )
    store.dispatch(actions.createNode(testNode(`first`, `1`), owner))
    for (const [id, delay] of [
      [`sq--a`, 5],
      [`sq--b`, 40],
    ]) {
      queries[id] = `{
        test(id: { eq: "first" }) { change(delay: ${delay}) }
        allTest { totalCount }
      }`
      store.dispatch({ type: `REPLACE_STATIC_QUERY`, payload: { id } })
    }

    await start()
    expect(reporter.panic).not.toHaveBeenCalled()
    expect(queryRuns.filter(ids => ids.length > 0).length).toBe(4)
  })
})
