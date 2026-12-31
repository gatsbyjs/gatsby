import { noop } from "lodash"

const DEFAULT_TIMEOUT = 10 * 1000
// Forget about `onCreateNode` calls that may never finish, so they don't slow down every
// following query run
const MAX_TRACKING_TIME = 30 * 1000

let syncMutations = 0
const pendingMutations = new Set<Promise<unknown>>()

/**
 * Is a deferred node mutation running, including the `onCreateNode` calls it caused?
 */
export const isNodeMutationInProgress = (): boolean =>
  syncMutations > 0 || pendingMutations.size > 0

const trackPromise = (promise: Promise<unknown>): void => {
  let timeoutId: NodeJS.Timeout | undefined
  const pendingMutation: Promise<unknown> = Promise.race([
    promise.then(noop, noop), // whoever called the action handles errors
    new Promise<void>(resolve => {
      timeoutId = setTimeout(resolve, MAX_TRACKING_TIME)
      timeoutId.unref?.()
    }),
  ]).then(() => {
    clearTimeout(timeoutId)
    pendingMutations.delete(pendingMutation)
  })
  pendingMutations.add(pendingMutation)
}

export const runNodeMutation = <T>(mutation: () => T): T => {
  syncMutations++
  try {
    return mutation()
  } finally {
    syncMutations--
  }
}

/**
 * Has to be called for each `onCreateNode` run, because plugins often don't wait for
 * `createNode` when they create child nodes. Does nothing outside of a deferred mutation.
 */
export const trackOnCreateNode = (promise: Promise<unknown>): void => {
  if (isNodeMutationInProgress()) {
    trackPromise(promise)
  }
}

/**
 * `onCreateNode` can take long, e.g. if it downloads files, so don't wait forever
 */
export const waitUntilNodeMutationsComplete = async (
  timeout = DEFAULT_TIMEOUT
): Promise<void> => {
  let timeoutId: NodeJS.Timeout | undefined
  let timedOut = false
  const timeoutPromise = new Promise<void>(resolve => {
    timeoutId = setTimeout(() => {
      timedOut = true
      resolve()
    }, timeout)
  })

  while (pendingMutations.size > 0 && !timedOut) {
    await Promise.race([Promise.all(pendingMutations), timeoutPromise])
  }
  clearTimeout(timeoutId)
}
