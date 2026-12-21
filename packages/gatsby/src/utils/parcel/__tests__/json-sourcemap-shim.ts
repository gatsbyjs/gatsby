import { createRequire } from "module"
import reporter from "gatsby-cli/lib/reporter"
import {
  patchJsonSourcemap,
  applyJsonSourcemapShim,
} from "../json-sourcemap-shim"

jest.mock(`gatsby-cli/lib/reporter`, () => {
  return {
    verbose: jest.fn(),
  }
})

const PACKAGE_JSON = `{
\t"name": "site",
\t"engines": { "node": ">=18" },
\t"dependencies": { "gatsby": "^5.0.0" },
\t"browserslist": ["> 1%", "not dead"]
}`

interface IParseResult {
  data: Record<string, unknown>
  pointers: Record<string, unknown>
}

interface IJsonSourcemap {
  parse: (
    input: string,
    reviver?: unknown,
    options?: { dialect?: string; tabWidth?: number }
  ) => IParseResult
}

// 0.1.0 depends on @lezer/lr@^0.15 (what Parcel gets from the repo lockfile).
// 0.1.1 depends on @lezer/lr@^1, which since 1.4.14 throws on its `dialect: "json"`.
function loadHealthy(): IJsonSourcemap {
  let mod
  jest.isolateModules(() => {
    mod = require(`@mischnic/json-sourcemap`)
  })
  return mod
}

function loadAffected(): IJsonSourcemap {
  let mod
  jest.isolateModules(() => {
    mod = require(`@mischnic/json-sourcemap-0.1.1`)
  })
  return mod
}

describe(`json-sourcemap shim`, () => {
  it(`reproduces the upstream failure without the shim`, () => {
    expect(() => loadAffected().parse(PACKAGE_JSON)).toThrow(
      `Undefined dialect json specified`
    )
  })

  it(`patches an affected json-sourcemap so plain JSON parses`, () => {
    const affected = loadAffected()
    expect(patchJsonSourcemap(affected)).toBe(true)

    for (const tabWidth of [1, 4]) {
      const expected = loadHealthy().parse(PACKAGE_JSON, undefined, {
        tabWidth,
      })
      const actual = affected.parse(PACKAGE_JSON, undefined, { tabWidth })
      expect(actual.data).toEqual(expected.data)
      expect(actual.pointers).toEqual(expected.pointers)
    }
  })

  it(`runs the reviver once per value, like JSON.parse`, () => {
    const affected = loadAffected()
    patchJsonSourcemap(affected)

    const expectedReviver = jest.fn((_key: string, value: unknown) => value)
    JSON.parse(PACKAGE_JSON, expectedReviver)

    const reviver = jest.fn((_key: string, value: unknown) => value)
    affected.parse(PACKAGE_JSON, reviver)
    expect(reviver.mock.calls).toEqual(expectedReviver.mock.calls)
  })

  it(`still rejects invalid JSON after patching`, () => {
    const affected = loadAffected()
    patchJsonSourcemap(affected)
    // JSON5 would accept this, but plain-JSON callers must still get an error
    expect(() => affected.parse(`{ name: 'site', }`)).toThrow(SyntaxError)
  })

  it(`is idempotent`, () => {
    const affected = loadAffected()
    expect(patchJsonSourcemap(affected)).toBe(true)
    const patched = affected.parse
    expect(patchJsonSourcemap(affected)).toBe(false)
    expect(affected.parse).toBe(patched)
  })

  it(`leaves a healthy json-sourcemap untouched`, () => {
    const healthy = loadHealthy()
    const original = healthy.parse
    expect(patchJsonSourcemap(healthy)).toBe(false)
    expect(healthy.parse).toBe(original)
  })

  it(`ignores things that are not json-sourcemap`, () => {
    expect(patchJsonSourcemap(undefined)).toBe(false)
    expect(patchJsonSourcemap({})).toBe(false)
    expect(
      patchJsonSourcemap({
        parse: (): never => {
          throw new Error(`boom`)
        },
      })
    ).toBe(false)
  })

  it(`throws when an affected module's parse cannot be replaced`, () => {
    const frozen = Object.freeze({ parse: loadAffected().parse })
    expect(() => patchJsonSourcemap(frozen)).toThrow()
  })

  it(`applies to the copy Parcel loads without throwing`, () => {
    expect(() => applyJsonSourcemapShim()).not.toThrow()
    // the repo lockfile gives Parcel a healthy copy: nothing patched, nothing failed
    expect(reporter.verbose).not.toHaveBeenCalled()
    // the copy @parcel/core resolves (outside jest's module registry) must still work
    const requireFromParcel = createRequire(require.resolve(`@parcel/core`))
    const { parse } = requireFromParcel(`@mischnic/json-sourcemap`)
    expect(parse(PACKAGE_JSON).data.name).toBe(`site`)
  })
})
