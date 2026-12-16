import { buildEnv, truncate } from "./util.ts";

export interface OpencodeRunOptions {
  bin: string;
  dir: string;
  prompt: string;
  model?: string;
  agent?: string;
  title?: string;
  auto?: boolean;
  timeoutMs?: number;
  stripEnv?: string[];
  env?: Record<string, string | undefined>;
}

export interface OpencodeRunResult {
  ok: boolean;
  exitCode: number;
  text: string;
  errors: string[];
  sessionId: string | null;
  events: unknown[];
  durationMs: number;
  timedOut: boolean;
  rawStdout: string;
  rawStderr: string;
  error?: string;
}

export interface ParsedOpencodeOutput {
  text: string;
  errors: string[];
  sessionId: string | null;
  events: unknown[];
  parsedAny: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseOpencodeOutput(stdout: string): ParsedOpencodeOutput {
  const events: unknown[] = [];
  const parts = new Map<string, { order: number; text: string }>();
  const errors: string[] = [];
  let sessionId: string | null = null;
  let parsedAny = false;
  let order = 0;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    parsedAny = true;
    events.push(event);
    if (!isRecord(event)) continue;

    if (typeof event.sessionID === "string") sessionId = event.sessionID;

    if (event.type === "error") {
      const errorObj = isRecord(event.error) ? event.error : null;
      const dataObj = errorObj && isRecord(errorObj.data) ? errorObj.data : null;
      const message =
        (errorObj && typeof errorObj.message === "string" && errorObj.message) ||
        (dataObj && typeof dataObj.message === "string" && dataObj.message) ||
        (typeof event.message === "string" && event.message) ||
        "opencode reported an error";
      errors.push(message);
      continue;
    }

    const properties = isRecord(event.properties) ? event.properties : null;
    const candidatePart = event.part ?? properties?.part;
    const part = isRecord(candidatePart) ? candidatePart : null;
    if (part && typeof part.text === "string") {
      const partType = typeof part.type === "string" ? part.type : "";
      if (partType === "text" || partType === "reasoning") {
        if (partType === "reasoning" && event.type !== "text") continue;
        const key =
          typeof part.id === "string"
            ? part.id
            : `${typeof part.messageID === "string" ? part.messageID : ""}:${order}`;
        const existing = parts.get(key);
        if (existing) existing.text = part.text;
        else parts.set(key, { order: order++, text: part.text });
      }
      continue;
    }

    if ((event.type === "text" || event.type === "result") && typeof event.text === "string") {
      const key = `event:${order}`;
      parts.set(key, { order: order++, text: event.text });
    }
  }

  const text = [...parts.values()]
    .sort((a, b) => a.order - b.order)
    .map((part) => part.text)
    .join("\n")
    .trim();

  if (!parsedAny) {
    return { text: stdout.trim(), errors: [], sessionId, events, parsedAny };
  }

  if (!text && events.length === 1 && isRecord(events[0]) && typeof events[0].text === "string") {
    return { text: events[0].text.trim(), errors, sessionId, events, parsedAny };
  }

  return { text, errors, sessionId, events, parsedAny };
}

export function buildOpencodeArgs(options: Pick<OpencodeRunOptions, "prompt" | "model" | "agent" | "title" | "auto">): string[] {
  const args = ["run", "--standalone", "--archived", "--format", "json"];
  if (options.auto !== false) args.push("--auto");
  if (options.model) args.push("--model", options.model);
  if (options.agent) args.push("--agent", options.agent);
  if (options.title) args.push("--title", options.title);
  args.push(options.prompt);
  return args;
}

function killProcessTree(proc: { pid: number; kill: (signal?: number | NodeJS.Signals) => void }): void {
  if (process.platform !== "win32") {
    try {
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {
      // Fall back to killing the direct child.
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Process already exited.
  }
}

export async function runOpencode(options: OpencodeRunOptions): Promise<OpencodeRunResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;
  const args = buildOpencodeArgs(options);
  const stripEnv = options.stripEnv ?? ["GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN"];
  const env = buildEnv(options.env, stripEnv);

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([options.bin, ...args], {
      cwd: options.dir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      exitCode: -1,
      text: "",
      errors: [],
      sessionId: null,
      events: [],
      durationMs: Date.now() - started,
      timedOut: false,
      rawStdout: "",
      rawStderr: "",
      error: `failed to spawn opencode: ${message}`,
    };
  }

  const stdoutStream = proc.stdout as ReadableStream<Uint8Array>;
  const stderrStream = proc.stderr as ReadableStream<Uint8Array>;
  const outputPromise = Promise.all([
    new Response(stdoutStream).text(),
    new Response(stderrStream).text(),
    proc.exited,
  ]);

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ kind: "timeout" }>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
      resolve({ kind: "timeout" });
    }, timeoutMs);
  });

  const raced = await Promise.race([
    outputPromise.then(([stdout, stderr, exitCode]) => ({ kind: "done" as const, stdout, stderr, exitCode })),
    timeoutPromise,
  ]);
  if (timer !== undefined) clearTimeout(timer);

  let stdout = "";
  let stderr = "";
  let exitCode = -1;
  if (raced.kind === "done") {
    stdout = raced.stdout;
    stderr = raced.stderr;
    exitCode = raced.exitCode;
  } else {
    // Give pipes a brief moment to flush after the kill; never hang forever.
    const grace = await Promise.race([
      outputPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]);
    if (grace) {
      [stdout, stderr, exitCode] = grace;
    }
  }

  const parsed = parseOpencodeOutput(stdout);
  const durationMs = Date.now() - started;
  let error: string | undefined;
  if (timedOut) {
    error = `opencode timed out after ${Math.round(timeoutMs / 1000)}s`;
  } else if (parsed.errors.length > 0) {
    error = parsed.errors.join("; ");
  } else if (exitCode !== 0) {
    const detail = stderr.trim() ? `: ${truncate(stderr.trim(), 500)}` : "";
    error = `opencode exited with code ${exitCode}${detail}`;
  }

  return {
    ok: error === undefined,
    exitCode,
    text: parsed.text,
    errors: parsed.errors,
    sessionId: parsed.sessionId,
    events: parsed.events,
    durationMs,
    timedOut,
    rawStdout: stdout,
    rawStderr: stderr,
    ...(error !== undefined ? { error } : {}),
  };
}
