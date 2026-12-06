import { AsyncLocalStorage } from "node:async_hooks";
import { runExclusive } from "../concurrency.js";

const mutationQueueLocks = new Map<string, Promise<void>>();
const MUTATION_QUEUE_KEY = "mutations";
const queueHolder = new AsyncLocalStorage<true>();

/** Serialises note-mutating work across all vaults in arrival order; re-entrant for code already running inside it. */
export function runInMutationQueue<T>(operation: () => Promise<T>): Promise<T> {
  if (queueHolder.getStore()) return operation();
  return runExclusive(mutationQueueLocks, MUTATION_QUEUE_KEY, () =>
    queueHolder.run(true, operation),
  );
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
