import { InvokeCallback } from "xstate"
import { emitter } from "../redux"
import { createPageDependencyBatcher } from "../redux/actions/add-page-dependency"
import {
  IAddChildNodeToParentNodeAction,
  IAddFieldToNodeAction,
  ICreateNodeAction,
  IDeleteNodeAction,
} from "../redux/types"
import {
  isNodeMutationInProgress,
  waitUntilNodeMutationsComplete,
} from "../utils/node-mutations-in-progress"
import { IBuildContext } from "./types"

type NodeChangeAction =
  | ICreateNodeAction
  | IDeleteNodeAction
  | IAddFieldToNodeAction
  | IAddChildNodeToParentNodeAction

const NODE_CHANGE_ACTIONS = [
  `CREATE_NODE`,
  `DELETE_NODE`,
  `ADD_FIELD_TO_NODE`,
  `ADD_CHILD_NODE_TO_PARENT_NODE`,
] as const

// Some sites change nodes on every query run, e.g. in a resolver. Stop marking more
// queries as dirty well before the state machine panics (RECOMPILE_PANIC_LIMIT)
export const MAX_RECOMPILES_WITH_NODE_CHANGES = 3

const LATE_CHANGES_TIMEOUT = 5 * 60 * 1000

/**
 * Nodes can change while queries are running in `gatsby develop`. This makes sure that
 * queries that already ran, run again, and that the next ones see the change.
 *
 * It listens to the store and not to `ADD_NODE_MUTATION`, because actions that are called
 * in `onCreateNode` are dispatched directly.
 */
export const watchNodeChanges =
  ({
    store,
    graphqlRunner,
    nodesMutatedDuringQueryRunRecompileCount = 0,
  }: IBuildContext): InvokeCallback =>
  (callback): (() => void) | undefined => {
    if (
      !store ||
      nodesMutatedDuringQueryRunRecompileCount >=
        MAX_RECOMPILES_WITH_NODE_CHANGES
    ) {
      return undefined
    }

    const onNodeChange = ({ payload: node }: NodeChangeAction): void => {
      if (!node || !isNodeMutationInProgress()) {
        return
      }
      // Dependencies are recorded in batches. Write out pending ones, so queries that
      // already used this node are found
      createPageDependencyBatcher.flush()
      store.dispatch({ type: `NODE_CHANGED_DURING_QUERY_RUN`, payload: node })
      graphqlRunner?.nodeModel.onNodeChanged()
      callback(`NODE_CHANGED_DURING_QUERY_RUN`)
    }

    NODE_CHANGE_ACTIONS.forEach(type => emitter.on(type, onNodeChange))
    const stopListening = (): void =>
      NODE_CHANGE_ACTIONS.forEach(type => emitter.off(type, onNodeChange))

    return (): void => {
      if (isNodeMutationInProgress()) {
        // The query run stopped waiting for it, but its changes still affect queries
        // that already ran
        waitUntilNodeMutationsComplete(LATE_CHANGES_TIMEOUT).then(stopListening)
      } else {
        stopListening()
      }
    }
  }
