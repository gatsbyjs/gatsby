import { MachineOptions } from "xstate"
import {
  extractQueries,
  writeOutRequires,
  calculateDirtyQueries,
  runStaticQueries,
  runPageQueries,
  runSliceQueries,
  waitUntilAllJobsComplete,
  writeOutRedirects,
} from "../../services"
import { waitUntilNodeMutationsComplete } from "../../utils/node-mutations-in-progress"
import { IQueryRunningContext } from "./types"

export const queryRunningServices: MachineOptions<
  IQueryRunningContext,
  any
>["services"] = {
  extractQueries,
  writeOutRequires,
  calculateDirtyQueries,
  runStaticQueries,
  runPageQueries,
  runSliceQueries,
  waitUntilAllJobsComplete: async () => {
    // `onCreateNode` can still add fields or child nodes that queries depend on
    await waitUntilNodeMutationsComplete()
    await waitUntilAllJobsComplete()
  },
  writeOutRedirects,
}
