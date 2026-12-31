import { IWaitingContext } from "../state-machines/waiting/types"
import { callRealApi } from "../utils/call-deferred-api"
import { waitUntilNodeMutationsComplete } from "../utils/node-mutations-in-progress"

// Consume the entire batch and run actions
export const runMutationBatch = async ({
  runningBatch = [],
  store,
}: Partial<IWaitingContext>): Promise<void> => {
  runningBatch.forEach(payload => callRealApi(payload, store))
  // `onCreateNode` can still add fields or child nodes that queries depend on
  await waitUntilNodeMutationsComplete()
}
