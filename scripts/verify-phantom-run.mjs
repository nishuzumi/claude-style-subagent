// End-to-end check of the "phantom running subagent" bug with two REAL pi processes.
//
//   process 1: spawns a subagent, then is SIGKILLed while the child is streaming
//   process 2: starts in the same cwd + agent dir and lists the claimed runs
//
// Usage: node verify.mjs <path-to-extension-index.ts>
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

const subagentIndex = process.argv[2] ? resolvePath(process.argv[2]) : undefined;
if (!subagentIndex) throw new Error("Pass the extension index path");

const codingAgentIndex = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const cliPath = join(dirname(codingAgentIndex), "cli.js");

const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "phantom-run-")));
const projectDir = join(tempDir, "project");
const agentDir = join(tempDir, "agent-home");
const extensionDir = join(tempDir, "extensions");
mkdirSync(projectDir, { recursive: true });
mkdirSync(join(agentDir, "agents"), { recursive: true });
mkdirSync(extensionDir, { recursive: true });

writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ quietStartup: true, theme: "dark" }));
writeFileSync(join(agentDir, "agents/slow.md"), [
  "---",
  "name: slow",
  "description: streams for a long time",
  "model: faux/faux-1",
  "---",
  "TAG:CHILD",
  "",
].join("\n"));

// One faux provider fixture for both processes. The main agent's behaviour is
// selected with the PHASE env var: phase 1 spawns a slow child, phase 2 lists.
const fauxExtension = join(extensionDir, "00-faux.ts");
writeFileSync(fauxExtension, `
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

export default function (pi: ExtensionAPI) {
  const phase = process.env.PHASE;
  const faux = fauxProvider({
    provider: "faux",
    api: "faux",
    models: [{ id: "faux-1", reasoning: false }],
    tokensPerSecond: 500,
    tokenSize: { min: 4, max: 4 },
  });
  const route = (context: any) => {
    if (String(context.systemPrompt ?? "").includes("TAG:CHILD")) {
      // A very long answer: the child is guaranteed to still be streaming when
      // the parent is killed a few hundred milliseconds later.
      return fauxAssistantMessage("CHILD_STREAMING " + "y ".repeat(200_000));
    }
    const results = context.messages.filter((message: any) => message.role === "toolResult");
    const call = results.find((message: any) => message.toolName === "agents");
    if (!call) {
      const args = phase === "1"
        ? { action: "spawn", agent: "slow", task: "stream-a-lot", wait: false }
        : { action: "list" };
      return fauxAssistantMessage(fauxToolCall("agents", args), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("RESULT:" + JSON.stringify(call.details));
  };
  faux.setResponses(Array.from({ length: 200 }, () => route));
  pi.registerProvider("faux", {
    baseUrl: "http://localhost:0",
    apiKey: "faux-key",
    api: faux.api,
    streamSimple: faux.provider.streamSimple,
    models: [{
      id: "faux-1",
      name: "Faux Model",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100000,
      maxTokens: 4096,
    }],
  } as never);
}
`);

const subagentExtension = join(extensionDir, "10-subagent.ts");
writeFileSync(subagentExtension, `export { default } from ${JSON.stringify(subagentIndex)};\n`);

function cliArgs(prompt) {
  return [
    cliPath,
    "--print",
    "--offline",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--provider", "faux",
    "--model", "faux-1",
    "--api-key", "faux-key",
    "--extension", fauxExtension,
    "--extension", subagentExtension,
    prompt,
  ];
}

function env(phase) {
  return { ...process.env, PHASE: phase, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", NO_COLOR: "1", FORCE_COLOR: "0" };
}

function instanceFiles() {
  const dir = join(agentDir, "subagent-plus", `--${projectDir.replace(/^\//, "").replace(/\//g, "-")}--`, "instances");
  try {
    return readdirSync(dir).filter((entry) => entry.endsWith(".json")).map((entry) => JSON.parse(readFileSync(join(dir, entry), "utf8")));
  } catch {
    return [];
  }
}

// ---- process 1: spawn a child, then die mid-stream -------------------------
const first = spawn(process.execPath, cliArgs("SPAWN_CHILD"), { cwd: projectDir, env: env("1"), stdio: ["ignore", "pipe", "pipe"] });
let firstOut = "";
first.stdout.setEncoding("utf8");
first.stderr.setEncoding("utf8");
first.stdout.on("data", (chunk) => { firstOut += chunk; });
first.stderr.on("data", (chunk) => { firstOut += chunk; });

const deadline = Date.now() + 40_000;
let killed = false;
while (Date.now() < deadline) {
  const [owner] = instanceFiles();
  const run = owner?.runs?.[0];
  if (run?.isStreaming) {
    process.kill(first.pid, "SIGKILL");
    killed = true;
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
if (!killed) {
  try { process.kill(first.pid, "SIGKILL"); } catch { /* already gone */ }
  throw new Error(`Child never reached a streaming state.\nprocess 1 output:\n${firstOut}\non disk:\n${JSON.stringify(instanceFiles(), null, 2)}`);
}
await new Promise((resolve) => setTimeout(resolve, 300));

const [crashed] = instanceFiles();
const crashedRun = crashed.runs[0];
console.log("== process 1 killed mid-stream ==");
console.log(`   on disk: status=${crashedRun.status} isStreaming=${crashedRun.isStreaming} id=${crashedRun.id}`);

// ---- process 2: restart in the same directory and list --------------------
const second = await new Promise((resolvePromise, reject) => {
  const child = spawn(process.execPath, cliArgs("LIST_RUNS"), { cwd: projectDir, env: env("2"), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; if (process.env.PHANTOM_DEBUG) process.stdout.write(`[p2 out] ${chunk}`); });
  child.stderr.on("data", (chunk) => { stderr += chunk; if (process.env.PHANTOM_DEBUG) process.stdout.write(`[p2 err] ${chunk}`); });
  const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`process 2 timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`)); }, 45_000);
  child.on("close", (code) => { clearTimeout(timer); resolvePromise({ code, stdout, stderr }); });
});

const match = second.stdout.match(/RESULT:(.*)/s);
if (!match) throw new Error(`process 2 produced no list result\nstdout:\n${second.stdout}\nstderr:\n${second.stderr}`);
const listed = JSON.parse(match[1]).runs ?? [];
console.log("== process 2 (restart) sees ==");
for (const run of listed) {
  console.log(`   ${run.id} status=${run.status} isStreaming=${run.isStreaming} lastError=${run.lastError ?? "-"}`);
}
console.log(`   temp dir: ${tempDir}`);

const phantom = listed.find((run) => run.status === "running" || run.status === "starting" || run.isStreaming);
if (phantom) {
  console.log("\nVERDICT: BROKEN — a dead subagent is still reported as running.");
  process.exit(1);
}
console.log("\nVERDICT: OK — the interrupted subagent is reported as terminated.");
