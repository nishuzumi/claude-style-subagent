import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { instancesDirFor } from "../../extensions/claude-style-subagent/persistence.ts";
import { createSubagentHarness, toolPrompt, type SubagentHarness } from "../helpers/subagent-harness.ts";
import { VirtualTerminal } from "../helpers/virtual-terminal.ts";

type InteractiveInternals = {
  ui: TUI;
  defaultEditor: { tui: TUI };
  editor: { tui?: TUI };
  themeController: { ui: TUI };
};

/** A pid that no process can plausibly own, so its owner file is claimable. */
const DEAD_PID = 999_999;

function attachTerminal(mode: InteractiveMode, terminal: VirtualTerminal): void {
  const ui = new TUI(terminal, false);
  ui.setClearOnShrink(true);
  const internals = mode as unknown as InteractiveInternals;
  internals.ui = ui;
  internals.defaultEditor.tui = ui;
  if (internals.editor) internals.editor.tui = ui;
  internals.themeController.ui = ui;
}

/**
 * A pi instance that dies while a subagent is streaming leaves the run recorded
 * as `running`, and any session-file lock it took is stamped with a pid that the
 * next pi instance may well be reusing. This exercises that recovery end to end
 * in a real InteractiveMode: the run must come back as terminated (not a phantom
 * that runs forever) and must still be enterable.
 */
describe.sequential("recovering a subagent left behind by a crashed instance", () => {
  let harness: SubagentHarness | undefined;
  let mode: InteractiveMode | undefined;
  let modeError: unknown;

  afterEach(async () => {
    mode?.stop();
    await harness?.cleanup();
    if (modeError) throw modeError;
  });

  it("restores it as terminated and still lets the user switch into it", async () => {
    harness = await createSubagentHarness({ tokensPerSecond: 1_000, tokenSize: { min: 20, max: 20 } });
    const terminal = new VirtualTerminal(120, 40);
    mode = new InteractiveMode(harness.runtime, { verbose: false });
    attachTerminal(mode, terminal);
    void mode.run().catch((error) => { modeError = error; });

    const viewport = async (): Promise<string> => {
      await terminal.waitForRender();
      return terminal.getViewport().join("\n");
    };
    const waitForViewport = async (predicate: (text: string) => boolean, timeoutMs = 15_000): Promise<string> => {
      const deadline = Date.now() + timeoutMs;
      let text = "";
      while (Date.now() < deadline) {
        text = await viewport();
        if (predicate(text)) return text;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Viewport condition timed out. Last viewport:\n${text}`);
    };
    const submit = (text: string): void => {
      terminal.sendInput(text);
      terminal.sendInput("\r");
    };
    const submitTool = async (args: Record<string, unknown>): Promise<ToolResultMessage> => {
      const start = harness!.session.messages.length;
      submit(toolPrompt({ tool: "agents", args }));
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const result = harness!.session.messages.slice(start).find(
          (message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "agents",
        );
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`Tool submit timed out. Viewport:\n${await viewport()}`);
    };

    await waitForViewport((text) => text.includes("faux-1"));

    // 1. Produce a real subagent transcript to recover from.
    const spawned = await submitTool({ action: "spawn", agent: "echo", task: "crash-me", wait: true, waitSeconds: 15 });
    const live = (spawned.details as { run: { id: string; sessionFile?: string } }).run;
    expect(live.sessionFile).toBeTruthy();
    await submitTool({ action: "kill", id: live.id });

    // 2. Rebuild the state a crashed instance leaves behind: its own owner file
    //    with a run frozen mid-stream, over a transcript of its own.
    const instancesDir = instancesDirFor(harness.projectDir);
    const persisted = readdirSync(instancesDir)
      .filter((entry) => entry.endsWith(".json"))
      .flatMap((entry) => JSON.parse(readFileSync(join(instancesDir, entry), "utf8")).runs ?? []);
    const template = persisted.find((run: { id: string }) => run.id === live.id);
    expect(template, `killed run missing from ${instancesDir}`).toBeTruthy();

    const crashedTranscript = `${live.sessionFile}.crashed.jsonl`;
    copyFileSync(live.sessionFile!, crashedTranscript);
    const crashedId = "echo-crashed-mid-stream";
    writeFileSync(join(instancesDir, "crashed-instance.json"), JSON.stringify({
      version: 2,
      ownerId: "crashed-instance",
      pid: DEAD_PID,
      startedAt: Date.now() - 60_000,
      heartbeatAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
      cwd: harness.projectDir,
      runs: [{
        ...template,
        id: crashedId,
        status: "running",
        isStreaming: true,
        pendingMessageCount: 1,
        lastError: undefined,
        sessionFile: crashedTranscript,
      }],
    }));
    // The crashed instance's session lock outlived it, stamped with a pid that
    // this very process now happens to own (pid reuse, or — as in the field —
    // an earlier identity of this same instance before its session was replaced).
    writeFileSync(`${crashedTranscript}.lock`, JSON.stringify({
      pid: process.pid,
      ownerId: "identity-before-session-replacement",
      acquiredAt: Date.now() - 60_000,
    }));

    // 3. A session replacement re-configures persistence, which claims the
    //    abandoned run — the same path a restarted pi takes.
    const previousSession = harness.runtime.session;
    submit("/new");
    await harness.waitFor(() => harness?.runtime.session !== previousSession ? true : undefined, 15_000);

    // 4. The recovered run must NOT be a phantom "running" subagent.
    const dock = await waitForViewport((text) => text.includes(crashedId));
    const crashedRow = dock.split("\n").reverse().find((line) => line.includes(crashedId)) ?? "";
    expect(crashedRow).not.toContain("running");
    expect(crashedRow).toMatch(/killed|error/);

    // 5. ...and switching into it must work instead of reporting the session
    //    file as held by "another" live instance (which is this process itself).
    submit(`/agents ${crashedId}`);
    const child = await waitForViewport((text) => text.includes("› echo") && text.includes(crashedId));
    expect(child).toContain("Claude-style Subagent");
    expect(terminal.getScrollBuffer().join("\n")).not.toContain("held by another live pi instance");
    expect(await viewport()).not.toContain("held by another live pi instance");
  }, 60_000);
});
