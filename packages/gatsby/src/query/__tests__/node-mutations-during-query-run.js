/**
 * In `gatsby develop` nodes can change while queries are running. Queries that ran
 * before or during the change have to run again, later ones must see the change.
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

const { store } = require(`../../redux`)
const { actions } = require(`../../redux/actions`)
const {
  createPageDependencyBatcher,
} = require(`../../redux/actions/add-page-dependency`)
const { getDataStore } = require(`../../datastore`)
const { build } = require(`../../schema`)
const { buildObjectType } = require(`../../schema/types/type-builders`)
const {
  callApiDuringQueryRun,
  checkPendingNodeMutations,
  MAX_RECOMPILES_WITH_NODE_CHANGES,
} = require(`../../state-machines/develop/actions`)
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

describe(`node mutations during query run`, () => {
  let onCreateNode
  let context

  // The parts of the develop state machine that matter here. Each query run after a
  // change has a new runner.
  const startQueryRun = async (recompileCount = 0) => {
    await getDataStore().ready()
    await build({})
    context = {
      store,
      graphqlRunner: new GraphQLRunner(store),
      nodesMutatedDuringQueryRunRecompileCount: recompileCount,
    }
    Object.assign(context, checkPendingNodeMutations.assignment(context))
  }

  const mutate = (type, args) =>
    callApiDuringQueryRun(context, {
      payload: { type, payload: [args, owner] },
    })

  const isDirty = (id = queryId) =>
    calcDirtyQueryIds(store.getState()).includes(id)

  const runQuery = async (query, id = queryId) => {
    const { data, errors } = await queryRunner(context.graphqlRunner, {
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

  // Finishes the current query run, and does the next ones until nothing is dirty
  const runUntilClean = async (query, mutateDuringRun) => {
    let result
    let runs = 0
    await waitUntilNodeMutationsComplete()
    while (isDirty() && runs < 20) {
      await startQueryRun(++runs)
      await mutateDuringRun?.()
      result = await runQuery(query)
      await waitUntilNodeMutationsComplete()
    }
    return { result, runs }
  }

  const createNodes = async (...nodes) => {
    nodes.forEach(node => mutate(`createNode`, node))
    await waitUntilNodeMutationsComplete()
  }

  beforeEach(() => {
    onCreateNode = jest.fn()
    context = { store }
    store.dispatch({ type: `DELETE_CACHE` })
    store.dispatch({ type: `SET_PROGRAM`, payload: { directory: __dirname } })
    store.dispatch({ type: `SET_SITE_FLATTENED_PLUGINS`, payload: [plugin] })
    setGatsbyPluginCache(plugin, `gatsby-node`, {
      onCreateNode: args => onCreateNode(args),
    })
    store.dispatch({ type: `REPLACE_STATIC_QUERY`, payload: { id: queryId } })
  })

  afterEach(() => waitUntilNodeMutationsComplete())

  describe.each([
    [`a plain field`, `slug: { eq: "a" }`, 0],
    // the change happens while the field is being resolved
    [`a field with a resolver`, `shout: { eq: "A" }`, 5],
  ])(`when filtering by %s`, (_name, filter, delay) => {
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

    beforeEach(async () => {
      store.dispatch(
        actions.createTypes(
          [
            buildObjectType({
              name: `Test`,
              interfaces: [`Node`],
              fields: {
                slug: `String`,
                status: `String`,
                shout: {
                  type: `String`,
                  resolve: async source => {
                    await sleep(10)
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
      await createNodes(testNode(`old`), testNode(`other`, `other-node`))
      await startQueryRun()
    })

    describe.each([
      [
        `the first match is deleted`,
        () => mutate(`deleteNode`, testNode(`old`)),
        [`other`],
      ],
      [
        `all matches are deleted and a new node is created`,
        () => {
          mutate(`deleteNode`, testNode(`old`))
          mutate(`deleteNode`, testNode(`other`, `other-node`))
          mutate(`createNode`, testNode(`new`, `new-node`))
        },
        [`new`],
      ],
      [
        `an unrelated node is created`,
        () => mutate(`createNode`, testNode(`x`, `unrelated`, `Other`)),
        [`old`, `other`],
      ],
    ])(`and %s`, (_name, change, expected) => {
      it(`has the right result if the query ran before`, async () => {
        expect(await runQuery(query)).toEqual(resultWith(`old`, `other`))
        expect(isDirty()).toBe(false)
        change()
        const { result, runs } = await runUntilClean(query)
        if (runs > 0) {
          expect(result).toEqual(resultWith(...expected))
        } else {
          // nothing it depends on changed
          expect(expected).toEqual([`old`, `other`])
        }
      })

      it(`has the right result if the query is running`, async () => {
        const running = runQuery(query)
        if (delay) {
          await sleep(delay)
        }
        change()
        await running
        expect(await runUntilClean(query)).toEqual({
          result: resultWith(...expected),
          runs: 1,
        })
      })

      it(`has the right result if the query runs after`, async () => {
        // creates the index
        await runQuery(query)
        change()
        await runQuery(query)
        expect(await runUntilClean(query)).toEqual({
          result: resultWith(...expected),
          runs: 1,
        })
      })
    })
  })

  describe(`with fields and child nodes that are added in onCreateNode`, () => {
    const query = `{
      test(fields: { slug: { eq: "/a" } }) { status }
      child(fields: { slug: { eq: "/a" } }) { status }
    }`
    const resultWith = status => {
      return { test: { status }, child: { status } }
    }

    beforeEach(async () => {
      store.dispatch(
        actions.createTypes(
          `
            type Test implements Node { status: String fields: Fields }
            type Child implements Node { status: String fields: Fields }
            type Fields { slug: String }
          `,
          owner
        )
      )
      onCreateNode = async ({ node, actions }) => {
        await sleep(node.internal.type === `Child` ? 100 : 20)
        actions.createNodeField({ node, name: `slug`, value: `/a` })
        if (node.internal.type === `Test`) {
          // most transformer plugins don't wait for this
          actions.createNode(
            testNode(node.status, `child-node`, `Child`, node.id)
          )
        }
      }
      await createNodes(testNode(`old`))
      await startQueryRun()
      expect(await runQuery(query)).toEqual(resultWith(`old`))
      expect(isDirty()).toBe(false)
    })

    it(`re-runs a query that ran before the node changed`, async () => {
      mutate(`createNode`, testNode(`new`))
      expect(await runUntilClean(query)).toEqual({
        result: resultWith(`new`),
        runs: 1,
      })
    })

    it.each([
      [`the node changed`, 0],
      [`onCreateNode of the child node started`, 40],
    ])(`re-runs a query that ran after %s`, async (_name, delay) => {
      mutate(`createNode`, testNode(`new`))
      await sleep(delay)
      await runQuery(query)
      expect(await runUntilClean(query)).toEqual({
        result: resultWith(`new`),
        runs: 1,
      })
    })

    it(`re-runs a query if onCreateNode is still running when the next query run starts`, async () => {
      mutate(`createNode`, testNode(`new`))
      // as if the previous query run didn't wait long enough
      await startQueryRun(1)
      expect(context.nodesMutatedDuringQueryRun).toBe(true)
      expect(await runQuery(query)).not.toEqual(resultWith(`new`))
      expect(await runUntilClean(query)).toEqual({
        result: resultWith(`new`),
        runs: 1,
      })
    })
  })

  it(`re-runs a query that was requested often while onCreateNode is still running`, async () => {
    const query = `{ test(fields: { slug: { eq: "/a" } }) { status } }`
    let finish
    const finished = new Promise(resolve => {
      finish = resolve
    })
    store.dispatch(
      actions.createTypes(
        `type Test implements Node { status: String fields: Fields }
         type Fields { slug: String }`,
        owner
      )
    )
    onCreateNode = async ({ node, actions }) => {
      await finished
      actions.createNodeField({ node, name: `slug`, value: `/a` })
    }
    await startQueryRun()
    mutate(`createNode`, testNode(`new`))
    // one more than the limit for runs with different nodes
    for (let i = 0; i < 4; i++) {
      expect(await runQuery(query)).toEqual({ test: null })
    }
    finish()
    expect(await runUntilClean(query)).toEqual({
      result: { test: { status: `new` } },
      runs: 1,
    })
  })

  it(`doesn't re-run queries that start after the change is complete`, async () => {
    const query = `{ test(slug: { eq: "a" }) { status } }`
    await createNodes(testNode(`old`))
    await startQueryRun()
    // creates the index
    expect(await runQuery(query)).toEqual({ test: { status: `old` } })

    mutate(`createNode`, testNode(`new`))
    await sleep(50)
    expect(await runQuery(query)).toEqual({ test: { status: `new` } })
    expect(isDirty()).toBe(false)
  })

  it(`waits until new nodes are written before queries stop running again`, async () => {
    const query = `{ allTest { totalCount } }`
    await createNodes(testNode(`old`))
    await startQueryRun()

    const dataStore = getDataStore()
    let finishWriting
    const ready = jest.spyOn(dataStore, `ready`).mockReturnValue(
      new Promise(resolve => {
        finishWriting = resolve
      })
    )
    try {
      mutate(`createNode`, testNode(`new`, `new-node`))
      await sleep(50)
      await runQuery(query)
      expect(isDirty()).toBe(true)
    } finally {
      ready.mockRestore()
      finishWriting()
    }
    await sleep(10)
    expect(await runQuery(query)).toEqual({ allTest: { totalCount: 2 } })
    expect(isDirty()).toBe(false)
  })

  it(`re-runs a query if nodes change again after it had a correct result`, async () => {
    const query = `{ test(slug: { eq: "a" }) { status } }`
    await createNodes(testNode(`old`))
    await startQueryRun()

    mutate(`createNode`, testNode(`new`))
    await runQuery(query)
    expect(isDirty()).toBe(true)
    await sleep(50)
    await runQuery(query)
    expect(isDirty()).toBe(false)

    mutate(`createNode`, testNode(`newer`))
    await runQuery(query)
    expect(isDirty()).toBe(true)
  })

  it(`ignores fields that were resolved while onCreateNode was still running`, async () => {
    store.dispatch(
      actions.createTypes(
        buildObjectType({
          name: `Test`,
          interfaces: [`Node`],
          fields: {
            status: `String`,
            tags: {
              type: `[String]`,
              resolve: async ({ status }) => {
                await sleep(20)
                return status.split(`,`)
              },
            },
          },
        }),
        owner
      )
    )
    await createNodes(testNode(`a,b`))
    await startQueryRun()
    const query = `{ test(tags: { eq: "b" }) { status } }`
    const running = runQuery(query)
    await sleep(5)
    onCreateNode = () => sleep(100)
    mutate(`createNode`, testNode(`a`))
    await running
    await sleep(150)

    expect(await runQuery(query)).toEqual({ test: null })
    expect(isDirty()).toBe(false)
  })

  it(`sorts by fields that were added in onCreateNode`, async () => {
    store.dispatch(
      actions.createTypes(
        `type Test implements Node { status: String fields: Fields }
         type Fields { order: Int }`,
        owner
      )
    )
    const query = `{ allTest(sort: { fields: { order: ASC } }) { nodes { status } } }`
    onCreateNode = async ({ node, actions }) => {
      await sleep(50)
      actions.createNodeField({ node, name: `order`, value: -node.status })
    }
    await startQueryRun()
    for (const status of [`1`, `2`, `3`]) {
      mutate(`createNode`, testNode(status, `node-${status}`))
    }
    await getDataStore().ready()
    await runQuery(query)
    await sleep(100)

    const { allTest } = await runQuery(query)
    expect(allTest.nodes.map(({ status }) => status)).toEqual([`3`, `2`, `1`])
    expect(isDirty()).toBe(false)
  })

  it(`ignores fields that were resolved by queries that started before the change`, async () => {
    store.dispatch(
      actions.createTypes(
        buildObjectType({
          name: `Test`,
          interfaces: [`Node`],
          fields: {
            status: `String`,
            slowStatus: {
              type: `String`,
              resolve: async ({ status }) => {
                await sleep(status === `old` ? 150 : 1)
                return status
              },
            },
          },
        }),
        owner
      )
    )
    await createNodes(testNode(`old`))
    await startQueryRun()
    const running = runQuery(`{ test(slowStatus: { eq: "old" }) { status } }`)
    await sleep(20)
    mutate(`createNode`, testNode(`new`))
    await sleep(50)

    const newNode = { test: { status: `new` } }
    const query = `{ test(slowStatus: { eq: "new" }) { status } }`
    expect(await runQuery(query, `sq--2`)).toEqual(newNode)
    await running
    // this needs another index
    const otherQuery = `{ test(slowStatus: { regex: "/new/" }) { status } }`
    expect(await runQuery(otherQuery, `sq--3`)).toEqual(newNode)
    expect(isDirty(`sq--2`)).toBe(false)
    expect(isDirty(`sq--3`)).toBe(false)
    expect(isDirty()).toBe(true)
  })

  it(`doesn't wait forever for onCreateNode`, async () => {
    let finish
    const finished = new Promise(resolve => {
      finish = resolve
    })
    onCreateNode = () => finished
    mutate(`createNode`, testNode(`new`))
    await waitUntilNodeMutationsComplete(20)
    finish()
  })

  it(`doesn't re-run queries if a mutation didn't change a node`, async () => {
    const query = `{ test(slug: { eq: "a" }) { status } }`
    await createNodes(testNode(`old`))
    await startQueryRun()
    mutate(`createNode`, testNode(`old`))
    await runQuery(query)
    expect(isDirty()).toBe(false)
  })

  it(`stops re-running a query if nodes change on every run`, async () => {
    const query = `{ test(slug: { eq: "a" }) { status } }`
    let count = 0
    const change = () => mutate(`createNode`, testNode(`${count++}`))
    await createNodes(testNode(`old`))
    await startQueryRun()
    change()
    await runQuery(query)
    const { runs } = await runUntilClean(query, change)
    expect(runs).toBe(MAX_RECOMPILES_WITH_NODE_CHANGES)
  })
})
