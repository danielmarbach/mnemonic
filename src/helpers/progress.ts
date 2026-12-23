import type { ServerContext } from "@modelcontextprotocol/server";

import { attempt } from "../error-utils.js";

export type ReportProgress = (message: string) => Promise<void>;

export function requestProgress(ctx: ServerContext | undefined): ReportProgress | undefined {
  const request = ctx?.mcpReq;
  const progressToken = request?._meta?.progressToken;
  if (!request || progressToken === undefined) return undefined;

  // Phases and parallel vaults share one increasing counter. Their totals aren't additive.
  let progress = 0;
  let failed = false;
  return async (message) => {
    if (failed || request.signal.aborted) return;
    const sent = await attempt("progress:notify", () =>
      request.notify({
        method: "notifications/progress",
        params: { progressToken, progress: ++progress, message },
      }),
    );
    if (!sent.ok) failed = true;
  };
}

export async function batchProgress(
  report: ReportProgress | undefined,
  label: string,
  total: number,
): Promise<(() => Promise<void> | undefined) | undefined> {
  if (!report || !total) return undefined;
  let completed = 0;
  let last = performance.now();
  await report(`${label}: 0/${total}`);
  return () => {
    completed++;
    const now = performance.now();
    if (completed < total && now - last < 500) return;
    last = now;
    return report(`${label}: ${completed}/${total}`);
  };
}
