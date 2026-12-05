import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, InteractiveMode, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { createProgressDashboard } from "../progress.ts";
import { defaultProgress } from "../config.ts";
import type { ProgressView } from "../progress-view.ts";

test("Pi 1.8 fullscreen dispatches actual widget header clicks; overlay owns arrows, editor does not", { timeout: 15000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), "clear-activity-tui-")), agentDir = join(cwd, "agent");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", () => { throw new Error("No network in TUI test"); });
  process.env.PI_OFFLINE = "1"; process.env.PI_CODING_AGENT_DIR = agentDir;
  let input!: (s: string) => void, rows = 40, columns = 140;
  const terminal: Terminal = {
    get columns() { return columns; }, get rows() { return rows; }, kittyProtocolActive: false,
    start(fn) { input = fn; }, stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const runs = Array.from({ length: 20 }, (_, i) => ({ id: `agent-${i}`, name: `Assignment ${i}`, role: "worker", task: "Task", status: i < 10 ? "complete" : "pending", children: [], model: "test-model", thinking: "high", turns: 2, tokens: 5900, durationMs: 60165,
    workOutcome: { status: "changes_required" as const, explanation: "Adjust the diagnostic" } }));
  let view: ProgressView = { title: null, tasks: [], unassigned: runs, activity: true };
  const model = { provider: "fixture", id: "fixture", name: "Fixture", api: "fixture-api", baseUrl: "http://unused.invalid", reasoning: false, input: ["text" as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
  let editorText = () => "";
  const runtime = await createAgentSessionRuntime(async ({ sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir, settingsManager: SettingsManager.inMemory({ quietStartup: true, compaction: { enabled: false } }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, extensionFactories: [pi => {
        pi.registerProvider("fixture", { api: model.api, baseUrl: model.baseUrl, apiKey: "unused", models: [model], streamSimple: () => { throw new Error("No model calls"); } });
        const dashboard = createProgressDashboard(pi, { createReader: () => async () => ({ view, watches: [] }) });
        let repaint = () => {};
        pi.on("session_start", (_e, ctx) => { ctx.ui.setFooter(tui => { repaint = () => tui.requestRender(); return { render: () => ["Fixture footer"], invalidate() {} }; }); editorText = () => ctx.ui.getEditorText(); });
        pi.on("session_shutdown", () => dashboard.stop());
        pi.registerCommand("fixture-activity", { description: "Fixture", handler: async (arg, ctx) => {
          if (arg === "coordinated") view = { title: null, tasks: [], activity: true, unassigned: [{ id: "coord", name: "Feature auth", role: "coordinator", task: "Feature auth", status: "running", children: runs }] };
          await dashboard.start(ctx, defaultProgress, repaint);
        } });
      }] } });
    return { ...await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, tools: [] }), services, diagnostics: services.diagnostics };
  }, { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) });
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
  const internal = mode as unknown as { renderer: { renderNow(): void; getScreenLines(): string[] }; switchTuiMode(mode: "regular" | "fullscreen"): boolean };
  const screen = () => { internal.renderer.renderNow(); return internal.renderer.getScreenLines().map(stripTerminalSequences); };
  const text = () => screen().join("\n");
  try {
    await mode.init(); await runtime.session.prompt("/fixture-activity");
    assert.match(text(), /Async activity 󰁝 󰁅/); assert.match(text(), /steps 20 · 10\/20 done/);
    assert.match(text(), /worker · Assignment 0/);
    const lines = screen(), y = lines.findIndex(l => l.includes("Async activity")), x = visibleWidth(lines[y].split("󰁅")[0]);
    input(`\x1b[<0;${x + 1};${y + 1}M`); input(`\x1b[<0;${x + 1};${y + 1}m`);
    assert.doesNotMatch(text(), /worker · Assignment 0 ·/); assert.match(text(), /│ \.\.\./);
    input("draft"); input("\x1b[A");
    assert.equal(editorText(), "draft");
    const afterEditor = text(); assert.doesNotMatch(afterEditor, /worker · Assignment 0 ·/);
    rows = 24;
    const expanded = runtime.session.prompt("/clear-progress expand");
    try {
      await new Promise<void>(r => setImmediate(r));
      assert.match(text(), /Esc close/);
      input("\x1b[F"); assert.match(text(), /Assignment 19/);
      input("\x1b[H"); assert.match(text(), /Assignment 0/);
      input("\x1b[B"); assert.doesNotMatch(text(), /worker · Assignment 0 ·/);
      columns = 60; rows = 20; assert.match(text(), /Async activity/);
      assert.ok(screen().every(l => visibleWidth(l) <= columns));
    } finally { input("\r"); await expanded; }
    columns = 140; rows = 40;
    await runtime.session.prompt("/fixture-activity coordinated");
    assert.match(text(), /features 1 · steps 20 · 10\/20 done/);
    assert.match(text(), /󰒍 Feature auth/);
    assert.match(text(), /󰝶 ├─ 󰢻 Assignment 0 · Adjust the diagnostic · test-model · high · 2 turns · 5.9k token · 1m0s/);
    columns = 48; rows = 20;
    assert.match(text(), /󰁝 󰁅/);
    assert.ok(screen().every(l => visibleWidth(l) <= columns));
    assert.equal(internal.switchTuiMode("regular"), true);
    await runtime.session.prompt("/clear-progress off");
    assert.equal(internal.switchTuiMode("fullscreen"), true);
    assert.doesNotMatch(text(), /Async activity/);
  } finally { mode.stop(); await runtime.dispose(); }
});
