import { describe, expect, test } from "bun:test";
import { buildOpencodeArgs, parseOpencodeOutput, runOpencode } from "../src/opencode.ts";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("parseOpencodeOutput", () => {
  test("extracts text parts from JSONL and latest value per part id", () => {
    const stdout = [
      JSON.stringify({ type: "step_start", sessionID: "ses_1", part: { type: "step-start" } }),
      JSON.stringify({ type: "text", sessionID: "ses_1", part: { id: "p1", type: "text", text: "Hello" } }),
      JSON.stringify({ type: "text", sessionID: "ses_1", part: { id: "p1", type: "text", text: "Hello world" } }),
      JSON.stringify({ type: "text", sessionID: "ses_1", part: { id: "p2", type: "text", text: "Second part" } }),
      JSON.stringify({ type: "step_finish", sessionID: "ses_1" }),
    ].join("\n");
    const parsed = parseOpencodeOutput(stdout);
    expect(parsed.sessionId).toBe("ses_1");
    expect(parsed.text).toBe("Hello world\nSecond part");
    expect(parsed.errors).toEqual([]);
    expect(parsed.parsedAny).toBe(true);
  });

  test("collects error events and ignores reasoning", () => {
    const stdout = [
      JSON.stringify({ type: "reasoning", part: { type: "reasoning", text: "thinking..." } }),
      JSON.stringify({ type: "text", part: { id: "p1", type: "text", text: "Final answer" } }),
      JSON.stringify({ type: "error", error: { message: "rate limited" } }),
    ].join("\n");
    const parsed = parseOpencodeOutput(stdout);
    expect(parsed.text).toBe("Final answer");
    expect(parsed.errors).toEqual(["rate limited"]);
  });

  test("falls back to raw stdout when output is not JSON", () => {
    const parsed = parseOpencodeOutput("plain output\n");
    expect(parsed.text).toBe("plain output");
    expect(parsed.parsedAny).toBe(false);
    expect(parsed.errors).toEqual([]);
  });

  test("handles alternative event shape with properties.part", () => {
    const stdout = JSON.stringify({
      type: "message.part.updated",
      properties: { part: { type: "text", id: "x", text: "Alt shape" } },
    });
    expect(parseOpencodeOutput(stdout).text).toBe("Alt shape");
  });
});

describe("buildOpencodeArgs", () => {
  test("includes headless flags and optional overrides", () => {
    const args = buildOpencodeArgs({
      prompt: "do it",
      model: "provider/model",
      agent: "plan",
      title: "my title",
    });
    expect(args.slice(0, 6)).toEqual(["run", "--standalone", "--archived", "--format", "json", "--auto"]);
    expect(args).toContain("--model");
    expect(args[args.indexOf("--model") + 1]).toBe("provider/model");
    expect(args[args.indexOf("--agent") + 1]).toBe("plan");
    expect(args.at(-1)).toBe("do it");
  });

  test("can disable auto", () => {
    const args = buildOpencodeArgs({ prompt: "x", auto: false });
    expect(args).not.toContain("--auto");
  });
});

describe("runOpencode", () => {
  test("runs a fake opencode binary, strips GitHub tokens, and parses output", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bc-opencode-"));
    const fakeBin = path.join(dir, "fake-opencode.sh");
    writeFileSync(
      fakeBin,
      `#!/bin/sh
if [ -n "$GITHUB_TOKEN" ] || [ -n "$GH_TOKEN" ]; then echo "TOKEN_LEAK"; exit 9; fi
echo '{"type":"text","sessionID":"ses_fake","part":{"id":"p1","type":"text","text":"Plan ready"}}'
`,
    );
    chmodSync(fakeBin, 0o755);
    const result = await runOpencode({
      bin: fakeBin,
      dir,
      prompt: "hello",
      env: { GITHUB_TOKEN: "secret", GH_TOKEN: "secret" },
      timeoutMs: 10_000,
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe("Plan ready");
    expect(result.sessionId).toBe("ses_fake");
    expect(result.exitCode).toBe(0);
  });

  test("reports timeout failures", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bc-opencode-timeout-"));
    const fakeBin = path.join(dir, "slow.sh");
    writeFileSync(fakeBin, "#!/bin/sh\nsleep 5\n");
    chmodSync(fakeBin, 0o755);
    const result = await runOpencode({ bin: fakeBin, dir, prompt: "hello", timeoutMs: 150 });
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.error).toContain("timed out");
  });

  test("reports missing binary", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bc-opencode-missing-"));
    const result = await runOpencode({ bin: path.join(dir, "does-not-exist"), dir, prompt: "x", timeoutMs: 1000 });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("failed to spawn");
  });
});
