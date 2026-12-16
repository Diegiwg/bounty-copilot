import { buildEnv } from "./util.ts";

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  removeEnv?: string[];
  timeoutMs?: number;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export async function runCommand(bin: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
  const env = buildEnv(options.env, options.removeEnv);
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([bin, ...args], {
      cwd: options.cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: process.platform !== "win32",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { code: -1, stdout: "", stderr: message, timedOut: false };
  }

  let timedOut = false;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const timer = setTimeout(() => {
    timedOut = true;
    if (process.platform !== "win32") {
      try {
        process.kill(-proc.pid, "SIGKILL");
        return;
      } catch {
        // Fall through to direct kill.
      }
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }, timeoutMs);

  try {
    const stdoutStream = proc.stdout as ReadableStream<Uint8Array>;
    const stderrStream = proc.stderr as ReadableStream<Uint8Array>;
    const [stdout, stderr, code] = await Promise.all([
      new Response(stdoutStream).text(),
      new Response(stderrStream).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}
