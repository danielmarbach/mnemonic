import { afterEach, beforeAll } from "vitest";
import { access, mkdir, mkdtemp, rm } from "fs/promises";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import http from "http";
import { fileURLToPath } from "url";
import { promisify } from "util";
import { execFile } from "child_process";

import {
  assertStructuredContentMatchesOutputSchema,
  compileOutputSchemaValidators,
  type OutputSchemaValidators,
} from "./output-schema-validator.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const execFileAsync = promisify(execFile);
export const builtEntryPoint = path.join(repoRoot, "build", "index.js");
const buildLockDir = path.join(repoRoot, ".mcp-test-build-lock");
let buildReadyPromise: Promise<void> | undefined;

export const tempDirs: string[] = [];

export async function ensureBuiltEntryPointReady(options?: {
  entryPoint?: string;
  lockDir?: string;
  runBuild?: () => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  resetMemoizedState?: boolean;
}): Promise<void> {
  if (options?.resetMemoizedState) {
    buildReadyPromise = undefined;
  }

  if (!buildReadyPromise) {
    buildReadyPromise = ensureBuiltEntryPointReadyInternal(options).catch((error) => {
      buildReadyPromise = undefined;
      throw error;
    });
  }

  await buildReadyPromise;
}

async function ensureBuiltEntryPointReadyInternal(options?: {
  entryPoint?: string;
  lockDir?: string;
  runBuild?: () => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<void> {
  const entryPoint = options?.entryPoint ?? builtEntryPoint;
  const lockDir = options?.lockDir ?? buildLockDir;
  const runBuild =
    options?.runBuild ??
    (() =>
      execFileAsync("npm", ["run", "build"], {
        cwd: repoRoot,
        // On Windows `npm` is npm.cmd; execFile can't resolve it without a shell.
        shell: process.platform === "win32",
      }).then(() => undefined));
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const pollIntervalMs = options?.pollIntervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      await access(entryPoint);
      return;
    } catch {
      // entry point not ready yet
    }

    try {
      await mkdir(lockDir);
      try {
        await runBuild();
      } finally {
        await rm(lockDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
      await access(entryPoint);
      return;
    } catch (error) {
      const isLockHeld = error instanceof Error && "code" in error && error.code === "EEXIST";
      if (!isLockHeld) {
        throw error;
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for MCP build lock at ${lockDir}`);
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

export async function initTestRepo(repoDir: string, branch = "feature/test"): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: repoDir });
  await execFileAsync("git", ["checkout", "-B", branch], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  await execFileAsync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir });
}

export async function initTestVaultRepo(vaultDir: string): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: vaultDir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: vaultDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: vaultDir });
  await execFileAsync("git", ["config", "commit.gpgsign", "false"], { cwd: vaultDir });
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })),
  );
});

beforeAll(async () => {
  await ensureBuiltEntryPointReady();
}, 120000);

export async function startFakeEmbeddingServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/api/embed") {
      res.writeHead(404).end();
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not determine fake embedding server address");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export async function startFakeOpenAICompatibleEmbeddingServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/embeddings") {
      res.writeHead(404).end();
      return;
    }

    let raw = "";
    req.setEncoding("utf-8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if (body["encoding_format"] !== "float" || typeof body["model"] !== "string") {
        res.writeHead(400).end();
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not determine fake OpenAI-compatible embedding server address");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export async function startFakeGeminiEmbeddingServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    if (
      req.method !== "POST" ||
      !req.url?.startsWith("/v1beta/models/") ||
      !req.url.endsWith(":embedContent")
    ) {
      res.writeHead(404).end();
      return;
    }

    if (typeof req.headers["x-goog-api-key"] !== "string") {
      res.writeHead(401).end();
      return;
    }

    let raw = "";
    req.setEncoding("utf-8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      const content = body["content"] as { parts?: Array<{ text?: string }> } | undefined;
      if (typeof body["model"] !== "string" || typeof content?.parts?.[0]?.text !== "string") {
        res.writeHead(400).end();
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not determine fake Gemini embedding server address");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export function extractRememberedId(text: string): string {
  const match = text.match(/`([^`]+)`/);
  if (!match) {
    throw new Error(`Could not parse remembered id from: ${text}`);
  }

  return match[1]!;
}

export async function callLocalMcpMethod(
  vaultDir: string,
  id: number,
  method: string,
  params: Record<string, unknown>,
  options?: { ollamaUrl?: string; disableGit?: boolean; env?: Record<string, string> },
): Promise<{ id?: number; result?: Record<string, unknown> }> {
  const messages = [
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0" },
      },
    },
    {
      jsonrpc: "2.0",
      id,
      method,
      params,
    },
  ];

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("node", [builtEntryPoint], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DISABLE_GIT: options?.disableGit === false ? "false" : "true",
        VAULT_PATH: vaultDir,
        ...(options?.ollamaUrl ? { OLLAMA_URL: options.ollamaUrl } : {}),
        ...options?.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutData = "";
    let stderrData = "";
    let stdinEnded = false;
    const endStdin = () => {
      if (stdinEnded) return;
      stdinEnded = true;
      child.stdin.end();
    };
    // Closing stdin tears the stdio transport down and aborts requests still in
    // flight, so wait for the response rather than racing it with a fixed timer.
    const endStdinWhenAnswered = () => {
      for (const line of stdoutData.split("\n")) {
        if (!line.trim()) continue;
        try {
          if ((JSON.parse(line) as { id?: number }).id === id) {
            endStdin();
            return;
          }
        } catch {
          // partial line; wait for the rest
        }
      }
    };
    child.stdout.on("data", (chunk) => {
      stdoutData += chunk.toString();
      endStdinWhenAnswered();
    });
    child.stderr.on("data", (chunk) => {
      stderrData += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`MCP script exited with code ${code}: ${stderrData}`));
        return;
      }
      resolve(stdoutData);
    });

    child.stdin.write(messages.map((message) => JSON.stringify(message)).join("\n") + "\n", () => {
      // Safety net for a server that never answers; the response normally ends
      // stdin first.
      setTimeout(endStdin, 10_000);
    });
  });

  if (!stdout.trim()) {
    throw new Error(`Empty stdout from MCP process`);
  }

  const lines = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          id?: number;
          result?: Record<string, unknown>;
        },
    );

  return lines.find((line) => line.id === id) ?? {};
}

export async function callLocalMcp(
  vaultDir: string,
  toolName: string,
  arguments_: Record<string, unknown>,
  options?: string | { ollamaUrl?: string; disableGit?: boolean; env?: Record<string, string> },
): Promise<string> {
  const response = await callLocalMcpResponse(vaultDir, toolName, arguments_, options);
  return response.text;
}

let sharedOutputValidators: Promise<OutputSchemaValidators> | undefined;

// Output schemas do not depend on the vault, so one throwaway vault serves every test.
function loadSharedOutputValidators(): Promise<OutputSchemaValidators> {
  sharedOutputValidators ??= (async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "mnemonic-schema-vault-"));
    try {
      const response = await callLocalMcpMethod(vaultDir, 1, "tools/list", {});
      const tools = response.result?.["tools"] as
        Array<{ name: string; outputSchema?: Record<string, unknown> }> | undefined;
      return compileOutputSchemaValidators(tools ?? []);
    } finally {
      await rm(vaultDir, { recursive: true, force: true });
    }
  })();
  return sharedOutputValidators;
}

export async function callLocalMcpResponse(
  vaultDir: string,
  toolName: string,
  arguments_: Record<string, unknown>,
  options?: string | { ollamaUrl?: string; disableGit?: boolean; env?: Record<string, string> },
): Promise<{ text: string; structuredContent?: Record<string, unknown> }> {
  const resolvedOptions = typeof options === "string" ? { ollamaUrl: options } : options;
  const response = await callLocalMcpMethod(
    vaultDir,
    1,
    "tools/call",
    {
      name: toolName,
      arguments: arguments_,
    },
    resolvedOptions,
  );
  const content = response?.result?.content as Array<{ text?: string }> | undefined;
  const text = content?.[0]?.text;
  if (!text) {
    throw new Error(`Missing tool response for ${toolName}`);
  }

  assertStructuredContentMatchesOutputSchema(
    await loadSharedOutputValidators(),
    toolName,
    response.result,
  );

  return {
    text,
    structuredContent: response?.result?.structuredContent as Record<string, unknown> | undefined,
  };
}

export async function callLocalMcpPrompt(vaultDir: string, promptName: string): Promise<string> {
  const response = await callLocalMcpMethod(vaultDir, 1, "prompts/get", { name: promptName });
  const messages = response?.result?.messages as Array<{ content?: { text?: string } }> | undefined;
  const text = messages?.[0]?.content?.text;
  if (!text) {
    throw new Error(`Missing prompt response for ${promptName}`);
  }

  return text;
}

export async function createPersistentMcpSession(
  vaultDir: string,
  options?: {
    ollamaUrl?: string;
    disableGit?: boolean;
    env?: Record<string, string>;
    onProgress?: (params: Record<string, unknown>) => void;
  },
): Promise<{
  callMethod: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  callTool: (
    toolName: string,
    arguments_: Record<string, unknown>,
  ) => Promise<{ text: string; structuredContent?: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const child = spawn("node", [builtEntryPoint], {
    cwd: repoRoot,
    env: {
      ...process.env,
      DISABLE_GIT: options?.disableGit === false ? "false" : "true",
      VAULT_PATH: vaultDir,
      ...(options?.ollamaUrl ? { OLLAMA_URL: options.ollamaUrl } : {}),
      ...options?.env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuffer = "";
  let stderrBuffer = "";
  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString();
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: Record<string, unknown>;
        error?: { code?: number; message?: string };
      };
      if (message.id === undefined) {
        if (message.method === "notifications/progress" && message.params) {
          options?.onProgress?.(message.params);
        }
        continue;
      }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) {
        waiter.reject(
          new Error(
            `MCP JSON-RPC error ${message.error.code ?? "unknown"}: ${message.error.message ?? "unknown error"}`,
          ),
        );
        continue;
      }
      if (!message.result) {
        waiter.reject(new Error("MCP JSON-RPC response missing result"));
        continue;
      }
      waiter.resolve(message.result);
    }
  });

  child.stderr.on("data", (chunk) => {
    stderrBuffer += chunk.toString();
  });

  child.on("close", (code) => {
    if (code === 0) return;
    const error = new Error(`Persistent MCP session exited with code ${code}: ${stderrBuffer}`);
    for (const waiter of pending.values()) {
      waiter.reject(error);
    }
    pending.clear();
  });

  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "vitest-persistent", version: "1.0" },
      },
    }) + "\n",
  );

  const callMethod = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const id = nextId++;
    const resultPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }) + "\n",
    );
    return resultPromise;
  };

  let sessionOutputValidators: Promise<OutputSchemaValidators> | undefined;

  return {
    callMethod,
    callTool: async (toolName, arguments_) => {
      const result = await callMethod("tools/call", { name: toolName, arguments: arguments_ });
      const content = result?.content as Array<{ text?: string }> | undefined;
      const text = content?.[0]?.text;
      if (!text) {
        throw new Error(`Missing tool response for ${toolName}`);
      }
      sessionOutputValidators ??= callMethod("tools/list", {}).then((listed) =>
        compileOutputSchemaValidators(
          (listed["tools"] as Array<{ name: string; outputSchema?: Record<string, unknown> }>) ??
            [],
        ),
      );
      assertStructuredContentMatchesOutputSchema(await sessionOutputValidators, toolName, result);
      return {
        text,
        structuredContent: result?.structuredContent as Record<string, unknown> | undefined,
      };
    },
    close: async () => {
      child.stdin.end();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    },
  };
}

export async function listLocalMcpTools(
  vaultDir: string,
): Promise<Array<{ name: string; description?: string }>> {
  const response = await callLocalMcpMethod(vaultDir, 1, "tools/list", {});
  const tools = response?.result?.tools as
    Array<{ name: string; description?: string }> | undefined;
  if (!tools) {
    throw new Error("Missing tools/list response");
  }

  return tools;
}

// ── Modern (2026-07-28) test client ─────────────────────────────────────────

/** The modern protocol revision served by the SDK (`SUPPORTED_MODERN_PROTOCOL_VERSIONS`). */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/**
 * Per-request `_meta` envelope every modern request must carry
 * (`REQUIRED_ENVELOPE_KEYS`): protocolVersion + clientCapabilities.
 * clientInfo is a SHOULD and included for realism.
 */
const MODERN_ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
  "io.modelcontextprotocol/clientInfo": { name: "vitest-modern", version: "1.0" },
};

/** Builds an accepted elicitation response entry for `inputResponses`. */
export function elicitAccept(content: Record<string, unknown>): Record<string, unknown> {
  return { action: "accept", content };
}

/** Builds a declined elicitation response entry for `inputResponses`. */
export function elicitDecline(): Record<string, unknown> {
  return { action: "decline" };
}

export interface ModernMcpSession {
  /** Sends a request with the modern envelope attached. */
  callMethod: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /**
   * One tools/call round. The result may be an `input_required` result
   * (`resultType: "input_required"`, with `inputRequests` and optionally
   * `requestState`) or a complete tool result.
   */
  callToolRaw: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  /**
   * tools/call with automatic MRTR fulfilment: re-issues the call with the
   * collected `inputResponses` until the handler returns a complete result.
   * `respond` maps the server's `inputRequests` to `inputResponses` entries.
   */
  callTool: (
    toolName: string,
    args: Record<string, unknown>,
    respond: (inputRequests: Record<string, unknown>) => Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

/**
 * Creates a persistent MODERN (2026-07-28) MCP session against the built
 * server. Unlike the legacy helpers this client speaks the modern protocol:
 * it pins the era with `server/discover`, carries the required `_meta`
 * envelope on every request, and can fulfil `input_required` results by
 * re-issuing the call with `inputResponses` (the native MRTR flow).
 */
export async function createModernMcpSession(
  vaultDir: string,
  options?: { ollamaUrl?: string; disableGit?: boolean; env?: Record<string, string> },
): Promise<ModernMcpSession> {
  const child = spawn("node", [builtEntryPoint], {
    cwd: repoRoot,
    env: {
      ...process.env,
      DISABLE_GIT: options?.disableGit === false ? "false" : "true",
      VAULT_PATH: vaultDir,
      ...(options?.ollamaUrl ? { OLLAMA_URL: options.ollamaUrl } : {}),
      ...options?.env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuffer = "";
  let stderrBuffer = "";
  let nextId = 1;
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
    }
  >();

  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString();
    const lines = stdoutBuffer.split("\n");
    stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const message = JSON.parse(line) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { code?: number; message?: string };
      };
      if (message.id === undefined) continue;
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) {
        waiter.reject(
          new Error(
            `MCP JSON-RPC error ${message.error.code ?? "unknown"}: ${message.error.message ?? "unknown error"}`,
          ),
        );
        continue;
      }
      if (!message.result) {
        waiter.reject(new Error("MCP JSON-RPC response missing result"));
        continue;
      }
      waiter.resolve(message.result);
    }
  });

  child.stderr.on("data", (chunk) => {
    stderrBuffer += chunk.toString();
  });

  child.on("close", (code) => {
    if (code === 0) return;
    const error = new Error(`Modern MCP session exited with code ${code}: ${stderrBuffer}`);
    for (const waiter of pending.values()) {
      waiter.reject(error);
    }
    pending.clear();
  });

  const callMethod = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const id = nextId++;
    const resultPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: { ...params, _meta: MODERN_ENVELOPE },
      }) + "\n",
    );
    return resultPromise;
  };

  // Pin the connection to the modern era before any tool traffic.
  await callMethod("server/discover", {});

  const callToolRaw = async (
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> =>
    callMethod("tools/call", { name: toolName, arguments: args });

  const callTool = async (
    toolName: string,
    args: Record<string, unknown>,
    respond: (inputRequests: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    let params: Record<string, unknown> = { name: toolName, arguments: args };
    const collectedResponses: Record<string, unknown> = {};
    for (let round = 0; round < 8; round += 1) {
      const result = await callMethod("tools/call", params);
      if (result?.resultType !== "input_required") {
        return result;
      }
      const responses = respond((result.inputRequests ?? {}) as Record<string, unknown>);
      if (Object.keys(responses).length === 0) {
        throw new Error(`input_required from '${toolName}' but responder produced no responses`);
      }
      Object.assign(collectedResponses, responses);
      const retry: Record<string, unknown> = {
        name: toolName,
        arguments: args,
        inputResponses: collectedResponses,
      };
      if (result.requestState !== undefined) {
        retry.requestState = result.requestState;
      }
      params = retry;
    }
    throw new Error(`input_required fulfilment exceeded 8 rounds for '${toolName}'`);
  };

  return {
    callMethod,
    callToolRaw,
    callTool,
    close: async () => {
      child.stdin.end();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    },
  };
}
