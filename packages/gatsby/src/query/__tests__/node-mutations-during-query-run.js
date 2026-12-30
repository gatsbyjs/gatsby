/**
 * In `gatsby develop` nodes can be deleted and re-created while queries are running.
 * Queries that ran without the node have to run again once it is back.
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

const fs = require(`fs-extra`)
const { store } = require(`../../redux`)
const { actions } = require(`../../redux/actions`)
const {
  createPageDependencyBatcher,
} = require(`../../redux/actions/add-page-dependency`)
const { getDataStore } = require(`../../datastore`)
const { build } = require(`../../schema`)
const { GraphQLRunner } = require(`../graphql-runner`)
const { queryRunner } = require(`../query-runner`)
const { calcDirtyQueryIds } = require(`../`)

const owner = { name: `gatsby-source-test`, version: `1.0.0` }
const queryId = `sq--test`
const queryJob = {
  id: queryId,
  hash: `1`,
  componentPath: `/src/components/test.js`,
  context: { path: queryId },
  queryType: `static`,
  query: `{ test(slug: { eq: "a" }) { slug status } }`,
}

const createTestNode = status => {
  const action = actions.createNode(
    {
      id: `test-node`,
      slug: `a`,
      status,
      parent: null,
      children: [],
      internal: { type: `Test`, contentDigest: status },
    },
    owner
  )
  ;[].concat(action).forEach(store.dispatch)
}

const deleteTestNode = () =>
  store.dispatch(actions.deleteNode({ id: `test-node` }, owner))

const getDirtyQueryIds = () => calcDirtyQueryIds(store.getState())

// Queries in a batch share a runner, so its index can contain nodes that were
// deleted since an earlier query ran
const createRunnerWithIndexedNode = async () => {
  const runner = new GraphQLRunner(store)
  const { data } = await runner.query(queryJob.query, {}, { queryName: `warm` })
  expect(data.test.status).toBe(`old`)
  return runner
}

const runQuery = async runner => {
  const result = await queryRunner(runner, queryJob)
  // happens at the end of each batch of queries
  createPageDependencyBatcher.flush()
  return result
}

describe(`node mutations during query run`, () => {
  beforeEach(async () => {
    store.dispatch({ type: `DELETE_CACHE` })
    store.dispatch({ type: `SET_PROGRAM`, payload: { directory: __dirname } })
    createTestNode(`old`)
    await getDataStore().ready()
    await build({})
    store.dispatch({
      type: `REPLACE_STATIC_QUERY`,
      payload: { ...queryJob },
    })
  })

  it(`re-runs a query if the missing node is re-created after the query finished`, async () => {
    const runner = await createRunnerWithIndexedNode()
    deleteTestNode()

    const result = await runQuery(runner)
    expect(result.errors).toBeUndefined()
    expect(result.data.test).toBeNull()
    expect(getDirtyQueryIds()).not.toContain(queryId)

    createTestNode(`new`)
    expect(getDirtyQueryIds()).toContain(queryId)

    await getDataStore().ready()
    const { data } = await runQuery(new GraphQLRunner(store))
    expect(data.test.status).toBe(`new`)
    expect(getDirtyQueryIds()).not.toContain(queryId)
  })

  it(`re-runs a query if the missing node is re-created before the query finished`, async () => {
    const runner = await createRunnerWithIndexedNode()
    deleteTestNode()

    // the query was executed, but its result is still being saved
    fs.outputFile.mockImplementationOnce(async () => {
      // the develop state machine does this before each node mutation
      createPageDependencyBatcher.flush()
      createTestNode(`new`)
    })

    const result = await runQuery(runner)
    expect(result.data.test).toBeNull()
    expect(getDirtyQueryIds()).toContain(queryId)

    await getDataStore().ready()
    const { data } = await runQuery(new GraphQLRunner(store))
    expect(data.test.status).toBe(`new`)
    expect(getDirtyQueryIds()).not.toContain(queryId)
  })

  it(`doesn't re-run a query if nodes didn't change`, async () => {
    const result = await runQuery(await createRunnerWithIndexedNode())
    expect(result.data.test.status).toBe(`old`)
    expect(getDirtyQueryIds()).not.toContain(queryId)
  })
})
