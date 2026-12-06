import { describe, expect, it } from "vitest";
import {
  queuedMutation,
  queuedMutationWhen,
  runInMutationQueue,
} from "../src/helpers/mutation-queue.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function withinMillis<T>(promise: Promise<T>, millis: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`still pending after ${millis}ms`)), millis),
    ),
  ]);
}

describe("runInMutationQueue", () => {
  it("runs overlapping operations one at a time in arrival order", async () => {
    const events: string[] = [];
    const firstGate = deferred();

    const first = runInMutationQueue(async () => {
      events.push("first:start");
      await firstGate.promise;
      events.push("first:end");
    });
    const second = runInMutationQueue(async () => {
      events.push("second:start");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(events).toEqual(["first:start"]);
    firstGate.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
  });

  it("runs an operation that enters the queue from inside itself without deadlocking", async () => {
    const nested = queuedMutation(async (value: number) => value * 2);

    const result = await withinMillis(
      runInMutationQueue(async () => {
        const viaHelper = await runInMutationQueue(async () => 1);
        const viaWrapper = await nested(2);
        const viaConditionalWrapper = await queuedMutationWhen(
          () => true,
          async (value: number) => value + 1,
        )(3);
        return [viaHelper, viaWrapper, viaConditionalWrapper];
      }),
      1000,
    );

    expect(result).toEqual([1, 4, 4]);
  });

  it("lets queued work entered from inside the queue run while another caller waits behind it", async () => {
    const events: string[] = [];

    const outer = runInMutationQueue(async () => {
      events.push("outer:start");
      await Promise.all([
        runInMutationQueue(async () => events.push("inner-a")),
        runInMutationQueue(async () => events.push("inner-b")),
      ]);
      events.push("outer:end");
    });
    const waiting = runInMutationQueue(async () => events.push("waiting"));

    await withinMillis(Promise.all([outer, waiting]), 1000);

    expect(events).toEqual(["outer:start", "inner-a", "inner-b", "outer:end", "waiting"]);
  });

  it("queues a later caller again after the holder finished", async () => {
    const events: string[] = [];
    const gate = deferred();

    await runInMutationQueue(async () => {
      events.push("holder");
    });
    const slow = runInMutationQueue(async () => {
      await gate.promise;
      events.push("slow");
    });
    const next = runInMutationQueue(async () => events.push("next"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(events).toEqual(["holder"]);
    gate.resolve();
    await Promise.all([slow, next]);
    expect(events).toEqual(["holder", "slow", "next"]);
  });

  it("releases the queue when an operation rejects", async () => {
    const failing = runInMutationQueue(async () => {
      throw new Error("boom");
    });
    const following = runInMutationQueue(async () => "still runs");

    await expect(failing).rejects.toThrow("boom");
    await expect(withinMillis(following, 1000)).resolves.toBe("still runs");
  });

  it("releases the queue when an operation nested inside the queue rejects", async () => {
    const outer = runInMutationQueue(async () => {
      await runInMutationQueue(async () => {
        throw new Error("nested boom");
      });
    });
    const following = runInMutationQueue(async () => "still runs");

    await expect(outer).rejects.toThrow("nested boom");
    await expect(withinMillis(following, 1000)).resolves.toBe("still runs");
  });
});
