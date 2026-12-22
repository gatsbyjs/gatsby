import { createRequire } from "module"
import reporter from "gatsby-cli/lib/reporter"

/**
 * Workaround for `Undefined dialect json specified` thrown from Parcel.
 *
 * `@mischnic/json-sourcemap@0.1.1` passes `dialect: "json"` to its lezer grammar when
 * parsing plain JSON, but that grammar only defines a `json5` dialect. `@lezer/lr`
 * ignored unknown dialect names until 1.4.14, which started throwing for them. Parcel
 * parses the site's package.json with json-sourcemap on every build (in
 * `TargetResolver.resolvePackageTargets`), so compiling gatsby-config/gatsby-node fails
 * on any fresh install.
 *
 * Parcel callers only hand json-sourcemap text that already went through `JSON.parse`,
 * and JSON5 is a superset of JSON, so parsing with the `JSON5` dialect yields the same
 * data and pointers. When the installed json-sourcemap is affected, wrap its `parse` to
 * use `JSON5`. Healthy installs (json-sourcemap 0.1.0, or a fixed release) are left as is.
 *
 * See https://github.com/mischnic/json-sourcemap/issues/2 and
 * https://github.com/parcel-bundler/parcel/issues/10422
 */

type JsonSourcemapParse = (
  input: string,
  reviver?: unknown,
  options?: { dialect?: string; tabWidth?: number }
) => unknown

interface IJsonSourcemapModule {
  parse: JsonSourcemapParse
}

const shimmedParses = new WeakSet<JsonSourcemapParse>()

function isUndefinedDialectError(e: unknown): boolean {
  return e instanceof Error && /^Undefined dialect /.test(e.message)
}

/**
 * Patches a loaded `@mischnic/json-sourcemap` module in place if it is affected.
 * Returns true when the module was patched by this call, false when it needs no patch.
 * Throws when the module is affected but its `parse` could not be replaced.
 */
export function patchJsonSourcemap(mod: unknown): boolean {
  const jsonSourcemap = mod as IJsonSourcemapModule | undefined
  const originalParse = jsonSourcemap?.parse
  if (typeof originalParse !== `function` || shimmedParses.has(originalParse)) {
    return false
  }

  try {
    originalParse(`{}`)
    // plain JSON parses fine, nothing to fix
    return false
  } catch (e) {
    if (!isUndefinedDialectError(e)) {
      return false
    }
  }

  const parse: JsonSourcemapParse = (input, reviver, options) => {
    if (options?.dialect === `JSON5`) {
      return originalParse(input, reviver, options)
    }
    // Keep plain-JSON semantics: invalid JSON (that JSON5 would accept) still throws,
    // and `data` comes from JSON.parse exactly as before. Only the pointers are
    // computed with the JSON5 grammar. The reviver is not passed on: the `data`
    // computed there is discarded, so running the reviver again would be wasted work.
    const data = JSON.parse(input, reviver as Parameters<typeof JSON.parse>[1])
    const result = originalParse(input, undefined, {
      ...options,
      dialect: `JSON5`,
    }) as Record<string, unknown>
    return { ...result, data }
  }
  shimmedParses.add(parse)

  // json-sourcemap's export is a configurable getter (Parcel-bundled CJS), so it has
  // to be redefined rather than assigned. Parcel reads `.parse` on every call.
  Object.defineProperty(jsonSourcemap, `parse`, {
    value: parse,
    configurable: true,
    enumerable: true,
    writable: true,
  })
  if (jsonSourcemap?.parse !== parse) {
    throw new Error(`json-sourcemap's \`parse\` export could not be replaced`)
  }
  return true
}

/**
 * Patches the copy of `@mischnic/json-sourcemap` that `@parcel/core` loads. Safe to
 * call repeatedly; never throws.
 *
 * Only `@parcel/core` parses plain JSON with it (package.json in `TargetRequest` and
 * `EntryRequest`). `@parcel/diagnostic` also depends on json-sourcemap, but its only
 * call (`generateJSONCodeHighlights`) always passes `dialect: "JSON5"`, which is not
 * affected, so its copy does not need patching.
 */
export function applyJsonSourcemapShim(): void {
  try {
    const requireFromParcel = createRequire(
      createRequire(__filename).resolve(`@parcel/core`)
    )
    if (patchJsonSourcemap(requireFromParcel(`@mischnic/json-sourcemap`))) {
      reporter.verbose(
        `Patched @mischnic/json-sourcemap loaded by @parcel/core to work around "Undefined dialect json specified"`
      )
    }
  } catch (e) {
    // package layout we do not recognize: leave Parcel untouched, but leave a trace
    // in case Parcel later fails with "Undefined dialect json specified"
    reporter.verbose(
      `Could not apply the "Undefined dialect json specified" workaround to @mischnic/json-sourcemap loaded by @parcel/core: ${
        e instanceof Error ? e.message : String(e)
      }`
    )
  }
}
