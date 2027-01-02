import React, { useEffect } from "react"
import { collectedScriptsByPage } from "./collected-scripts-by-page"
import type { ReactElement, ScriptHTMLAttributes } from "react"
import { requestIdleCallback } from "./request-idle-callback-shim"
import { Location, useLocation } from "@gatsbyjs/reach-router"

export enum ScriptStrategy {
  postHydrate = `post-hydrate`,
  idle = `idle`,
  offMainThread = `off-main-thread`,
}

// eslint-disable-next-line @typescript-eslint/naming-convention
export interface ScriptProps
  extends Omit<ScriptHTMLAttributes<HTMLScriptElement>, `onLoad` | `onError`> {
  id?: string
  strategy?: ScriptStrategy | `post-hydrate` | `idle` | `off-main-thread`
  children?: string
  onLoad?: (event: Event) => void
  onError?: (event: ErrorEvent) => void
  forward?: Array<string>
}

const handledProps = new Set([
  `src`,
  `strategy`,
  `dangerouslySetInnerHTML`,
  `children`,
  `onLoad`,
  `onError`,
])

// Used for de-duplication
export const scriptCache: Set<string> = new Set()
export const scriptCallbackCache: Map<
  string,
  {
    load?: {
      callbacks?: Array<(event: Event) => void>
      event?: Event | undefined
    }
    error?: {
      callbacks?: Array<(event: ErrorEvent) => void>
      event?: ErrorEvent | undefined
    }
  }
> = new Map()

// Same pattern is used in Gatsby Link
function GatsbyScriptLocationWrapper(props: ScriptProps): JSX.Element {
  return <Location>{(): JSX.Element => <GatsbyScript {...props} />}</Location>
}

function GatsbyScript(props: ScriptProps): ReactElement | null {
  const { src, strategy = ScriptStrategy.postHydrate } = props || {}

  const { pathname } = useLocation()

  useEffect(() => {
    let script: HTMLScriptElement | null

    switch (strategy) {
      case ScriptStrategy.postHydrate:
        script = injectScript(props)
        break
      case ScriptStrategy.idle:
        requestIdleCallback(() => {
          script = injectScript(props)
        })
        break
      case ScriptStrategy.offMainThread:
        {
          const attributes = resolveAttributes(props)
          collectedScriptsByPage.set(pathname, attributes)
        }
        break
    }

    return (): void => {
      const scriptKey = props.id || props.src

      if (script && scriptKey) {
        const { load, error } = scriptCallbackCache.get(scriptKey) || {}
        removeCallback(load?.callbacks, props.onLoad)
        removeCallback(error?.callbacks, props.onError)
      }

      script?.remove()
    }
  }, [])

  if (strategy === ScriptStrategy.offMainThread) {
    const inlineScript = resolveInlineScript(props)
    const attributes = resolveAttributes(props)

    if (typeof window === `undefined`) {
      collectedScriptsByPage.set(pathname, attributes)
    }

    if (inlineScript) {
      return (
        <script
          type="text/partytown"
          data-strategy={strategy}
          crossOrigin="anonymous"
          {...attributes}
          dangerouslySetInnerHTML={{ __html: resolveInlineScript(props) }}
        />
      )
    }
    return (
      <script
        type="text/partytown"
        src={proxyPartytownUrl(src)}
        data-strategy={strategy}
        crossOrigin="anonymous"
        {...attributes}
      />
    )
  }

  return null
}

function injectScript(props: ScriptProps): HTMLScriptElement | null {
  const {
    id,
    src,
    strategy = ScriptStrategy.postHydrate,
    onLoad,
    onError,
  } = props || {}

  const scriptKey = id || src

  const callbackNames = [`load`, `error`]

  const currentCallbacks = {
    load: onLoad,
    error: onError,
  }

  if (scriptKey) {
    /**
     * If a duplicate script is already loaded/errored, we replay load/error callbacks with the original event.
     * If it's not yet loaded/errored, keep track of callbacks so we can call load/error callbacks for each when the event occurs.
     */
    for (const name of callbackNames) {
      if (currentCallbacks?.[name]) {
        const cachedCallbacks = scriptCallbackCache.get(scriptKey) || {}
        const { callbacks = [] } = cachedCallbacks?.[name] || {}
        callbacks.push(currentCallbacks?.[name])

        if (cachedCallbacks?.[name]?.event) {
          currentCallbacks?.[name]?.(cachedCallbacks?.[name]?.event)
        } else {
          scriptCallbackCache.set(scriptKey, {
            ...cachedCallbacks,
            [name]: {
              callbacks,
            },
          })
        }
      }
    }

    // Avoid injecting duplicate scripts into the DOM
    if (scriptCache.has(scriptKey)) {
      return null
    }
  }

  const inlineScript = resolveInlineScript(props)
  const attributes = resolveAttributes(props)

  const script = document.createElement(`script`)

  if (id) {
    script.id = id
  }

  script.dataset.strategy = strategy

  for (const [key, value] of Object.entries(attributes)) {
    script.setAttribute(key, value)
  }

  if (inlineScript) {
    script.textContent = inlineScript
  }

  if (src) {
    script.src = src
  }

  if (scriptKey) {
    // Add listeners on injected scripts so events are cached for use in de-duplicated script callbacks
    for (const name of callbackNames) {
      script.addEventListener(name, (event): void =>
        onEventCallback(event, scriptKey, name)
      )
    }

    scriptCache.add(scriptKey)
  }

  document.body.appendChild(script)

  return script
}

function removeCallback<T>(callbacks: Array<T> = [], callback?: T): void {
  const index = callbacks.indexOf(callback as T)
  if (index !== -1) {
    callbacks.splice(index, 1)
  }
}

function resolveInlineScript(props: ScriptProps): string {
  const { dangerouslySetInnerHTML, children = `` } = props || {}
  const { __html: dangerousHTML = `` } = dangerouslySetInnerHTML || {}
  return (dangerousHTML as string) || children
}

function resolveAttributes(props: ScriptProps): Record<string, string> {
  const attributes: Record<string, string> = {}

  for (const [key, value] of Object.entries(props)) {
    if (handledProps.has(key)) {
      continue
    }
    attributes[key] = value
  }

  return attributes
}

function proxyPartytownUrl(url: string | undefined): string | undefined {
  if (!url) {
    return undefined
  }
  return `/__third-party-proxy?url=${encodeURIComponent(url)}`
}

function onEventCallback(
  event: Event | ErrorEvent,
  scriptKey: string,
  eventName: string
): void {
  const cachedCallbacks = scriptCallbackCache.get(scriptKey) || {}

  for (const callback of cachedCallbacks?.[eventName]?.callbacks || []) {
    callback(event)
  }

  scriptCallbackCache.set(scriptKey, { [eventName]: { event } })
}

export { GatsbyScriptLocationWrapper as Script }
