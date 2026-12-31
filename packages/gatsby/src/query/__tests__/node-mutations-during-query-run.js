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
const { buildObjectType } = require(`../../schema/types/type-builders`)
const { GraphQLRunner } = require(`../graphql-runner`)
const { queryRunner } = require(`../query-runner`)
const { calcDirtyQueryIds } = require(`../`)
const {
  callApi,
  clearStaleQueryCaches,
  flushQueryDependencies,
} = require(`../../state-machines/develop/actions`)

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

const createTestNode = (status, id = `test-node`) => {
  const action = actions.createNode(
    {
      id,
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

const deleteTestNode = (id = `test-node`) =>
  store.dispatch(actions.deleteNode({ id }, owner))

// What the develop state machine does for a node mutation during query running
const mutateDuringQueryRun = (graphqlRunner, mutate) => {
  createPageDependencyBatcher.flush()
  mutate()
  clearStaleQueryCaches({ store, graphqlRunner }, {})
}
const callApiDuringQueryRun = (graphqlRunner, type, args) => {
  const context = { store, graphqlRunner }
  const event = { payload: { type, payload: [args, owner] } }
  flushQueryDependencies(context, event)
  callApi(context, event)
  clearStaleQueryCaches(context, event)
}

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

  describe.each([
    [`a plain field`, `slug: { eq: "a" }`],
    [`a field with a resolver`, `shout: { eq: "A" }`],
  ])(`when filtering by %s`, (_name, filter) => {
    const query = `{
      test(${filter}) { status }
      allTest(filter: { ${filter} }) { totalCount nodes { status } }
    }`
    const run = async runner => {
      const { data, errors } = await runner.query(query, {}, { queryName: `q` })
      expect(errors).toBeUndefined()
      return data
    }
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
      createTestNode(`other`, `other-node`)
      await getDataStore().ready()
      await build({})
      runner = new GraphQLRunner(store)
      expect(await run(runner)).toEqual(resultWith(`old`, `other`))
    })

    it(`finds another match if the first one is deleted`, async () => {
      mutateDuringQueryRun(runner, () => deleteTestNode())
      expect(await run(runner)).toEqual(resultWith(`other`))
    })

    it(`finds a new node with a different id if all matches are deleted`, async () => {
      mutateDuringQueryRun(runner, () => deleteTestNode())
      mutateDuringQueryRun(runner, () => deleteTestNode(`other-node`))
      mutateDuringQueryRun(runner, () => createTestNode(`new`, `new-node`))
      expect(await run(runner)).toEqual(resultWith(`new`))
      expect(await run(runner)).toEqual(resultWith(`new`))
    })

    it(`finds a node that is created while another query is in progress`, async () => {
      mutateDuringQueryRun(runner, () => deleteTestNode())
      const inProgress = run(runner)
      mutateDuringQueryRun(runner, () => createTestNode(`new`, `new-node`))
      await inProgress
      expect(await run(runner)).toEqual(resultWith(`other`, `new`))
    })
  })

  it.each([
    [
      `createNodeField`,
      `fields: { slug: { eq: "/a" } }`,
      () => {
        const node = getDataStore().getNode(`test-node`)
        return { node, name: `slug`, value: `/a` }
      },
    ],
    [
      `createParentChildLink`,
      `children: { elemMatch: { id: { eq: "child" } } }`,
      () => {
        const parent = getDataStore().getNode(`test-node`)
        return { parent, child: { id: `child` } }
      },
    ],
  ])(
    `re-runs a query that ran between creating a node and %s`,
    async (type, filter, getArgs) => {
      // so the field is part of the schema
      store.dispatch(actions[type](getArgs(), owner))
      createTestNode(`child`, `child`)
      await getDataStore().ready()
      await build({})

      const runner = new GraphQLRunner(store)
      const job = { ...queryJob, query: `{ test(${filter}) { status } }` }
      const run = async () => {
        const { data, errors } = await queryRunner(runner, { ...job })
        expect(errors).toBeUndefined()
        createPageDependencyBatcher.flush()
        return data.test
      }
      expect(await run()).toEqual({ status: `old` })

      mutateDuringQueryRun(runner, () => createTestNode(`new`))
      // updating a node deletes its children
      mutateDuringQueryRun(runner, () => createTestNode(`child`, `child`))
      expect(await run()).toBeNull()
      expect(getDirtyQueryIds()).not.toContain(queryId)

      callApiDuringQueryRun(runner, type, getArgs())
      expect(getDirtyQueryIds()).toContain(queryId)
      expect(await run()).toEqual({ status: `new` })
      expect(getDirtyQueryIds()).not.toContain(queryId)
    }
  )

  it(`keeps the filter index if a mutation didn't change any nodes`, async () => {
    const runner = await createRunnerWithIndexedNode()
    mutateDuringQueryRun(runner, () => createTestNode(`old`))
    const filtersCache = runner.nodeModel._filtersCache
    // same content, so the node is only touched
    mutateDuringQueryRun(runner, () => createTestNode(`old`))
    expect(runner.nodeModel._filtersCache).toBe(filtersCache)

    mutateDuringQueryRun(runner, () => createTestNode(`new`))
    expect(runner.nodeModel._filtersCache).not.toBe(filtersCache)
  })

  it(`doesn't re-run a query if nodes didn't change`, async () => {
    const result = await runQuery(await createRunnerWithIndexedNode())
    expect(result.data.test.status).toBe(`old`)
    expect(getDirtyQueryIds()).not.toContain(queryId)
  })
})
