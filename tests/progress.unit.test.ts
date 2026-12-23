import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "@modelcontextprotocol/server";

import { batchProgress, requestProgress } from "../src/helpers/progress.js";

function fakeContext(options: {
  progressToken?: string | number;
  notify?: (notification: unknown) => Promise<void>;
  aborted?: boolean;
}) {
  const notify = vi.fn(options.notify ?? (async () => {}));
  const controller = new AbortController();
  if (options.aborted) controller.abort();
  const abort = () => controller.abort();
  const ctx = {
    mcpReq: {
      _meta: options.progressToken === undefined ? {} : { progressToken: options.progressToken },
      signal: controller.signal,
      notify,
    },
  } as unknown as ServerContext;
  return { ctx, notify, abort };
}

function sentProgress(notify: ReturnType<typeof vi.fn>) {
  return notify.mock.calls.map(
    ([n]) => (n as { params: { progress: number; message: string } }).params,
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("requestProgress", () => {
  it("returns undefined when the client did not ask for progress", () => {
    expect(requestProgress(undefined)).toBeUndefined();
    expect(requestProgress(fakeContext({}).ctx)).toBeUndefined();
  });

  it("sends notifications/progress with the request token and an increasing counter", async () => {
    const { ctx, notify } = fakeContext({ progressToken: "tok-1" });
    const report = requestProgress(ctx);

    await report?.("Syncing main vault");
    await report?.("Syncing project vault");

    expect(notify.mock.calls.map(([n]) => n)).toEqual([
      {
        method: "notifications/progress",
        params: { progressToken: "tok-1", progress: 1, message: "Syncing main vault" },
      },
      {
        method: "notifications/progress",
        params: { progressToken: "tok-1", progress: 2, message: "Syncing project vault" },
      },
    ]);
  });

  it("stops sending after a delivery failure without throwing", async () => {
    const { ctx, notify } = fakeContext({
      progressToken: 7,
      notify: async () => {
        throw new Error("transport closed");
      },
    });
    const report = requestProgress(ctx);

    await expect(report?.("first")).resolves.toBeUndefined();
    await expect(report?.("second")).resolves.toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("numbers concurrent unawaited reports 1..n in call order", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { ctx, notify } = fakeContext({ progressToken: "tok", notify: () => gate });
    const report = requestProgress(ctx);

    const pending = ["a", "b", "c", "d"].map((message) => report?.(message));
    release();
    await Promise.all(pending);

    expect(sentProgress(notify)).toEqual([
      { progressToken: "tok", progress: 1, message: "a" },
      { progressToken: "tok", progress: 2, message: "b" },
      { progressToken: "tok", progress: 3, message: "c" },
      { progressToken: "tok", progress: 4, message: "d" },
    ]);
  });

  it("stops sending when the request is cancelled mid-stream", async () => {
    const { ctx, notify, abort } = fakeContext({ progressToken: "tok" });
    const report = requestProgress(ctx);

    await report?.("before");
    abort();
    await report?.("after");

    expect(sentProgress(notify).map((p) => p.message)).toEqual(["before"]);
  });

  it("sends nothing once the request was cancelled", async () => {
    const { ctx, notify } = fakeContext({ progressToken: "tok", aborted: true });
    await requestProgress(ctx)?.("ignored");
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("batchProgress", () => {
  it("returns undefined without a reporter or work", async () => {
    expect(await batchProgress(undefined, "Embedding notes", 3)).toBeUndefined();
    expect(await batchProgress(async () => {}, "Embedding notes", 0)).toBeUndefined();
  });

  it("reports the start, throttles intermediate steps, and always reports completion", async () => {
    vi.useFakeTimers();
    const messages: string[] = [];
    const tick = await batchProgress(
      async (message) => {
        messages.push(message);
      },
      "Embedding notes",
      3,
    );

    await tick?.();
    await tick?.();
    expect(messages).toEqual(["Embedding notes: 0/3"]);

    await tick?.();
    expect(messages).toEqual(["Embedding notes: 0/3", "Embedding notes: 3/3"]);
  });

  it("reports intermediate counts after the throttle window", async () => {
    vi.useFakeTimers();
    const messages: string[] = [];
    const tick = await batchProgress(
      async (message) => {
        messages.push(message);
      },
      "Reading document files",
      4,
    );

    vi.advanceTimersByTime(600);
    await tick?.();

    expect(messages).toEqual(["Reading document files: 0/4", "Reading document files: 1/4"]);
  });
});
