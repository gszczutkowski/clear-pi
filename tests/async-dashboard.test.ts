import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createProgressDashboard, PROGRESS_WIDGET } from "../progress.ts";
import { defaultProgress } from "../config.ts";

for (const upstream of [false, true]) test(`async dashboard updates with no upstream panel (${upstream ? "installed tracker" : "observer contract"})`,
  { skip: upstream && !process.env.PI_SUBAGENTS_DIR }, async t => {
    const dir = await mkdtemp(join(tmpdir(), "clear-async-dashboard-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const bus = new EventEmitter(), widgets = new Map<string, any>(), notices: string[] = [];
    let command: any, report = "", status = "running", requests = 0;
    let branch: any[] = ["one", "two"].map(id => ({ type: "message", id, message: {
      role: "toolResult", toolName: "subagent", toolCallId: id,
      details: { mode: "single", runId: id, results: [{ index: 0, agent: "worker", task: "Identical prompt" }] },
    } }));
    const manager: any = { getHeader: () => ({ id: "session" }), getSessionFile: () => join(dir, "session.jsonl"),
      getSessionDir: () => dir, getLeafId: () => branch.at(-1)?.id, getBranch: () => branch };
    const theme = { fg: (_: string, text: string) => text }, tui = { terminal: { rows: 80 }, requestRender() {} };
    const ctx: any = { mode: "tui", hasUI: true, sessionManager: manager, ui: {
      setWidget(key: string, factory: any) {
        if (key !== PROGRESS_WIDGET) { assert.equal(key, "subagent-async"); assert.equal(factory, undefined); }
        if (factory) widgets.set(key, factory(tui, theme)); else widgets.delete(key);
      },
      custom(factory: any) { report = factory(tui, theme, {}, () => {}).render(140).join("\n"); },
      notify(message: string) { notices.push(message); },
    } };
    const pi: any = { on() {}, registerCommand(_: string, c: any) { command = c; }, events: {
      on(name: string, fn: any) { bus.on(name, fn); return () => bus.off(name, fn); },
      emit(name: string, data: any) { bus.emit(name, data); },
    } };
    bus.on("subagents:rpc:v1:request", q => {
      if (q.method === "status") requests++;
      const data = q.method === "ping" ? { version: 1, capabilities: { status: true }, events: { jobsChanged: "subagent:jobs-changed" } } : {
        asyncSnapshot: { version: 1, kind: "pi-subagents.async-status-snapshot", runs: ["one", "two"].map(id => ({
          id, kind: "subagent", state: status, children: [{ id: "step:0", kind: "step", agent: "worker", task: "Identical prompt", state: status }],
        })) },
      };
      bus.emit(`subagents:rpc:v1:reply:${q.requestId}`, { version: 1, requestId: q.requestId, success: true, data });
    });
    let changed = () => bus.emit("subagent:jobs-changed", { version: 1 });
    if (upstream) {
      // Exercise the installed producer's disabled-widget path, not a copied implementation.
      const root = process.env.PI_SUBAGENTS_DIR!;
      const { createAsyncJobTracker } = await import(pathToFileURL(join(root, "src/runs/background/async-job-tracker.js")).href);
      const state = { asyncJobs: new Map([["one", { asyncId: "one", status: "running" }]]), cleanupTimers: new Map(),
        lastUiContext: ctx, widgetsSuspended: false, resultFileCoalescer: { clear() {} } };
      const tracker = createAsyncJobTracker(pi, state, dir, { widgetEnabled: false });
      changed = () => tracker.refreshWidget(ctx);
      t.after(() => tracker.dispose());
      const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      assert.equal(manifest.version, "0.90.0", "reverify the producer contract after an upgrade");
    }
    const dashboard = createProgressDashboard(pi);
    t.after(() => dashboard.stop());
    const output = () => widgets.get(PROGRESS_WIDGET)?.render(140).join("\n") ?? "";
    await dashboard.start(ctx, defaultProgress, () => {});
    assert.deepEqual([...widgets.keys()], [PROGRESS_WIDGET]);
    assert.match(output(), /steps 2 · 0\/2 done/);
    assert.equal((output().match(/Identical prompt/g) ?? []).length, 2, "different run IDs survive identical prompts");
    // No transcript/branch change: the producer event alone must refresh observer status.
    status = "complete";
    const before = requests;
    changed();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.ok(requests > before);
    assert.match(output(), /steps 2 · 2\/2 done/);
    // Same run is already present in native results and RPC; a notice must not duplicate it.
    branch.push({ type: "custom_message", id: "notice", customType: "subagent-notify", details: { runs: [{ runId: "one", agent: "worker", status: "completed" }] } });
    dashboard.update(ctx);
    await command.handler("refresh", ctx);
    assert.match(output(), /steps 2 · 2\/2 done/);
    await command.handler("full", ctx);
    assert.equal((report.match(/worker: Identical prompt/g) ?? []).length, 2);
    await command.handler("export", ctx);
    const exports = join(dir, "artifacts", "session", "clear-progress");
    const html = await readFile(join(exports, (await readdir(exports))[0]), "utf8");
    assert.equal((html.match(/worker: Identical prompt/g) ?? []).length, 2);
    assert.match(notices.join("\n"), /Progress exported:/);
    await command.handler("off", ctx);
    assert.equal(widgets.size, 0, "static upstream configuration does not restore a native panel");
    assert.equal(bus.listenerCount("subagent:jobs-changed"), 0);
    const offRequests = requests;
    changed(); await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(requests, offRequests);
    await dashboard.start(ctx, { ...defaultProgress, enabled: false }, () => {});
    assert.equal(widgets.size, 0);
    assert.equal(requests, offRequests);
    await command.handler("expand", ctx);
    assert.match(report, /steps 2/);
    assert.equal(widgets.size, 0);
    await command.handler("refresh", ctx);
    assert.match(output(), /steps 2 · 2\/2 done/);
    // Runtime replacement reconstructs saved activity; another branch has no inherited panel.
    dashboard.stop(); await dashboard.start(ctx, defaultProgress, () => {});
    assert.match(output(), /steps 2/);
    branch = [];
    dashboard.update(ctx, true);
    await command.handler("refresh", ctx);
    assert.equal(widgets.size, 0);
    // Only obsolete entries: no legacy reader, watchers, summary or plan data in the full report.
    branch = [{ type: "custom", id: "legacy", customType: "pi-subagents-plan/v1", data: { title: "Obsolete plan" } }];
    await command.handler("refresh", ctx);
    await command.handler("full", ctx);
    assert.equal(widgets.size, 0);
    assert.doesNotMatch(report, /Obsolete plan|Identical prompt/);
  });
