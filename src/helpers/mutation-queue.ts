import { runExclusive } from "../concurrency.js";

const mutationQueueLocks = new Map<string, Promise<void>>();
const MUTATION_QUEUE_KEY = "mutations";

/** Serialises note-mutating tool calls across all vaults in arrival order; not re-entrant. */
function runInMutationQueue<T>(operation: () => Promise<T>): Promise<T> {
  return runExclusive(mutationQueueLocks, MUTATION_QUEUE_KEY, operation);
}

export function queuedMutation<A extends unknown[], R>(
  handler: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) => runInMutationQueue(() => handler(...args));
}

export function queuedMutationWhen<A extends unknown[], R>(
  isMutation: (input: NoInfer<A>[0]) => boolean,
  handler: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) =>
    isMutation(args[0]) ? runInMutationQueue(() => handler(...args)) : handler(...args);
}
