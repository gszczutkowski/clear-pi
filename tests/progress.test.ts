import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProgressDashboard, PROGRESS_WIDGET } from "../progress.ts";
import { defaultProgress, parseSettings } from "../config.ts";
import { renderProgress, type ProgressView } from "../progress-view.ts";
import type { ProgressChanges, ProgressWatch } from "../progress-data.ts";

function harness() {
  const commands = new Map<string, any>();
  let reads = 0, paints = 0, renders = 0, reports = 0;
  let leaf: string | null = "branch-a";
  const entries = new Map<string, Record<string, unknown>>();
  const requests: (ProgressChanges | undefined)[] = [];
  let blocker: Promise<void> | undefined;
  let widget: any;
  let mode = "tui";
  let directories = ["/scope/history"];
  let extraTargets: ProgressWatch[] = [];
  let view: ProgressView = { title: "Demo", tasks: [{ id: "T1", title: "Feature", status: "pending", runs: [] }], unassigned: [] };
  let broken = false;
  let unavailableDirectory: string | undefined;
  const hiddenWidgets: string[] = [];
  const watches: { path: string; callback: Function; closed: boolean; emitter: EventEmitter }[] = [];
  const ctx: any = { get mode() { return mode; }, hasUI: true, sessionManager: {
    getSessionDir: () => "/scope", getSessionFile: () => "/scope/session-test.jsonl",
    getHeader: () => ({ id: "session-test" }), getLeafId: () => leaf, getEntry: (id: string) => entries.get(id),
  }, ui: {
    setWidget(key: string, factory: any) {
      if (key !== PROGRESS_WIDGET) {
        assert.equal(key, "subagent-plan", "leave the native /subagents-tree widget untouched");
        assert.equal(factory, undefined);
        hiddenWidgets.push(key);
        return;
      }
      paints++;
      widget = factory?.({}, { fg: (_: string, line: string) => line });
    },
    notify() {},
  } };
  const dashboard = createProgressDashboard({ registerCommand: (key: string, command: any) => commands.set(key, command) } as any, {
    createReader: () => async (_manager, changes) => {
      requests.push(changes);
      reads++;
      const snapshot = { view, watches: [...directories.map(directory => ({ directory, filename: /^[a-f0-9]{64}\.json$/ })), ...extraTargets] };
      const waiting = blocker;
      blocker = undefined;
      if (waiting) await waiting;
      if (broken) throw new Error("sensitive raw error");
      return snapshot;
    },
    render: (...args) => { reports++; return renderProgress(...args); },
    watch: ((path: string, callback: Function) => {
      if (path === unavailableDirectory) throw new Error("watch unavailable");
      const emitter = new EventEmitter();
      const item = { path, callback, closed: false, emitter };
      watches.push(item);
      return Object.assign(emitter, { close: () => { item.closed = true; } });
    }) as any,
  });
  return { dashboard, ctx, watches, hiddenWidgets, commands, command: (args: string) => commands.get("clear-progress").handler(args, ctx),
    start: () => dashboard.start(ctx, { ...defaultProgress }, () => renders++),
    rendered: () => widget?.render(100).join("\n"), reads: () => reads, paints: () => paints, renders: () => renders,
    setView: (next: ProgressView) => { view = next; }, setDirectories: (next: string[]) => { directories = next; },
    setMode: (next: string) => { mode = next; }, fail: () => { broken = true; }, setLeaf: (next: string) => { leaf = next; },
    requests, append: (id: string, entry: Record<string, unknown>) => { entries.set(id, { id, parentId: leaf, ...entry }); leaf = id; },
    setExtraTargets: (targets: ProgressWatch[]) => { extraTargets = targets; },
    reports: () => reports, delayNextRead: () => { const deferred = Promise.withResolvers<void>(); blocker = deferred.promise; return deferred.resolve; },
    loseWatch: (index: number) => {
      unavailableDirectory = watches[index].path;
      watches[index].emitter.emit("error", new Error("watch lost"));
    },
    captureOverlays: () => {
      const overlays: string[] = [];
      ctx.ui.custom = async (factory: any) => {
        const component = factory({ terminal: { rows: 30 } }, { fg: (_: string, line: string) => line }, {}, () => {});
        overlays.push(component.render(100).join("\n"));
      };
      return overlays;
    },
  };
}

function savedRun(name: string): ProgressView {
  return { title: null, tasks: [], unassigned: [
    { id: name, name, role: "worker", task: "Example", status: "SAVED", children: [] },
  ] };
}

const eventFilename = `${"a".repeat(64)}.json`;

test("export saves the cached detailed report without reads, UI changes or re-enabling watchers", async () => {
  const root = await mkdtemp(join(tmpdir(), "clear-progress-command-"));
  const h = harness();
  const notices: string[] = [];
  h.ctx.sessionManager.getSessionDir = () => root;
  h.ctx.ui.notify = (message: string) => notices.push(message);
  try {
    await h.start();
    h.setView(savedRun("Not yet projected"));
    h.watches[0].callback("change", eventFilename);
    await h.command("off");
    const reads = h.reads(), paints = h.paints(), watches = h.watches.length;
    await h.command("export");
    assert.equal(h.reads(), reads);
    assert.equal(h.paints(), paints);
    assert.equal(h.watches.length, watches);
    assert.ok(h.watches.every(w => w.closed));
    assert.equal(h.rendered(), undefined);
    const directory = join(root, "artifacts", "session-test", "clear-progress");
    const names = await readdir(directory);
    assert.equal(names.length, 1);
    const html = await readFile(join(directory, names[0]), "utf8");
    assert.match(html, /Main Agent/);
    assert.doesNotMatch(html, /Not yet projected/);
    assert.match(notices[0], /^Progress exported:/);
    assert.deepEqual(h.commands.get("clear-progress").getArgumentCompletions("ex").map((item: any) => item.value), ["expand", "export"]);
    h.ctx.sessionManager.getHeader = () => ({ id: "../bad" });
    await h.command("export");
    assert.match(notices[1], /Progress export failed/);
    assert.equal((await readdir(directory)).length, 1);
  } finally { h.dashboard.stop(); await rm(root, { recursive: true, force: true }); }
});

test("in-memory branch changes hide old data and reject a read started on another leaf", async () => {
  const h = harness();
  h.ctx.sessionManager.getSessionFile = () => undefined;
  h.setView(savedRun("memory-A"));
  try {
    await h.start(); assert.match(h.rendered()!, /memory-A/);
    const release = h.delayNextRead(), pending = h.command("refresh");
    await Promise.resolve();
    h.setLeaf("memory-B"); h.setView(savedRun("memory-B")); h.dashboard.update(h.ctx, true);
    release(); await pending;
    assert.doesNotMatch(h.rendered() ?? "", /memory-A/);
    await h.command("refresh"); assert.match(h.rendered()!, /memory-B/);
  } finally { h.dashboard.stop(); }
});

test("progress settings are independent, bounded and default-enabled", () => {
  assert.deepEqual(parseSettings(undefined).progress, defaultProgress);
  assert.deepEqual(parseSettings({ progress: { enabled: false, details: false, maxTasks: 5, maxRuns: 90 } }).progress,
    { enabled: false, maxTasks: 5, maxRuns: 90 });
  assert.deepEqual(parseSettings({ progress: { enabled: "false", details: null, maxTasks: 0, maxRuns: 101 } }).progress, defaultProgress);
});

test("controller has no startup side effects and uses display-only commands", async () => {
  const h = harness();
  assert.equal(h.reads(), 0);
  assert.equal(h.watches.length, 0);
  await h.start();
  assert.equal(h.reads(), 1);
  assert.equal(h.rendered(), undefined);
  const initialPaints = h.paints();
  h.setView({ title: "Updated", tasks: [{ id: "T1", title: "Feature", status: "accepted", runs: [] }], unassigned: [] });
  await h.command("compact");
  assert.equal(h.rendered(), undefined);
  assert.deepEqual(h.hiddenWidgets, []);
  assert.deepEqual([...h.commands.keys()], ["clear-progress"]);
  assert.equal(h.paints(), initialPaints); // No component churn on refresh.
  assert.ok(h.renders() >= 2);
  await h.command("off");
  assert.equal(h.rendered(), undefined);
  assert.ok(h.watches.every(w => w.closed));
  const reads = h.reads();
  h.dashboard.update(h.ctx);
  assert.equal(h.reads(), reads);
  await h.command("expand");
  assert.equal(h.rendered(), undefined);
  h.dashboard.stop();
  assert.equal(h.rendered(), undefined);
  assert.ok(h.watches.every(w => w.closed));
});

test("widget summarizes top-level assignments without nested runtime cards", async () => {
  const h = harness();
  try {
    await h.start();
    h.setView({ title: "Demo", tasks: [{ id: "T1", title: "Feature", status: "in_review", runs: [
      { id: "worker-id", name: "Implement Feature", role: "worker", status: "RESULT REPORTED", task: "Implement Feature",
        model: "test-model", thinking: "high", children: [] },
      { id: "review-id", name: "Review Feature", role: "reviewer", status: "RESULT REPORTED", task: "Review Feature",
        model: "test-model", thinking: "xhigh", children: [] },
    ] }], unassigned: [] });
    await h.command("refresh");
    const rows = h.rendered().split("\n").slice(1, -2).map((line: string) => line.slice(2, -2).trimEnd());
    assert.match(h.rendered(), /Main Agent ─+ 󰗡 2\/2 · 󱙺 2/);
    assert.equal(rows[0].trim(), "");
    assert.equal(rows.length, 5);
    assert.match(rows[1], /Implement Feature · completed · T1: in_review/);
    assert.match(rows[3], /Review Feature · completed · T1: in_review/);
    assert.match(rows[2], /\u{F17A9} 󰢻  test-model ·  high/u);
    assert.match(rows[4], /\u{F17A9} 󰛐  test-model ·  xhigh/u);
  } finally { h.dashboard.stop(); }
});

test("Solo stays unmounted until observed runs arrive, and removes the panel when they disappear", async () => {
  const h = harness();
  try {
    await h.start();
    await h.command("expand");
    assert.equal(h.rendered(), undefined);
    assert.deepEqual(h.hiddenWidgets, []);
    assert.ok(h.watches.some(watch => !watch.closed));
    h.setView({ title: "Delegated", tasks: [], unassigned: [{ id: "run", name: "Implement", role: "worker",
      task: "Saved task", status: "SAVED", children: [] }] });
    h.watches[0].callback("change", null);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.match(h.rendered(), /Main Agent ─+ 󰗡/);
    assert.match(h.rendered(), /󰋼 Implement · saved/);
    assert.match(h.rendered(), /clear-progress expand/);
    h.setView({ title: "Solo again", tasks: [], unassigned: [] });
    await h.command("refresh");
    assert.equal(h.rendered(), undefined);
    const suppressions = h.hiddenWidgets.length;
    await h.command("expand");
    assert.equal(h.hiddenWidgets.length, suppressions);
  } finally { h.dashboard.stop(); }
});

test("expand waits for same-leaf evidence after a matching file event, without waiting for debounce", async () => {
  const h = harness();
  const overlays = h.captureOverlays();
  try {
    await h.start();
    await h.command("refresh"); // Settle initial watch installation.
    await h.command("expand");
    assert.deepEqual(overlays, []);
    const reads = h.reads();
    h.setView(savedRun("Newly delegated"));
    h.watches[0].callback("rename", eventFilename);
    assert.equal(h.reads(), reads);
    await h.command("expand");
    assert.match(overlays[0] ?? "", /Newly delegated/);
    assert.equal(h.reads(), reads + 1);
  } finally { h.dashboard.stop(); }
});

test("full shares a current in-flight read but waits again if a newer file event arrives", async () => {
  const h = harness();
  const overlays = h.captureOverlays();
  try {
    h.setView(savedRun("Before event"));
    await h.start();
    await h.command("refresh");
    const reads = h.reads();
    h.watches[0].callback("change", eventFilename);
    const release = h.delayNextRead();
    const pending = h.command("refresh");
    const report = h.command("full");
    assert.deepEqual(overlays, []);
    assert.equal(h.reads(), reads + 1);
    h.setView(savedRun("After event"));
    h.watches[0].callback("change", eventFilename);
    release();
    await Promise.all([pending, report]);
    assert.equal(overlays.length, 1);
    assert.match(overlays[0], /After event/);
    assert.doesNotMatch(overlays[0], /Before event/);
    assert.equal(h.reads(), reads + 2);
  } finally { h.dashboard.stop(); }
});

test("manual reports yield with a notice when changes repeatedly race every read", { timeout: 2_000 }, async () => {
  const h = harness();
  const overlays = h.captureOverlays();
  const notices: string[] = [];
  h.ctx.ui.notify = (message: string) => notices.push(message);
  try {
    await h.start();
    await h.command("refresh");
    const reads = h.reads();
    h.watches[0].callback("change", eventFilename);
    let release = h.delayNextRead();
    const report = h.command("full");
    for (let i = 0; i < 3; i++) {
      assert.equal(h.reads(), reads + i + 1);
      h.watches[0].callback("change", eventFilename);
      const nextRelease = h.delayNextRead();
      release();
      release = nextRelease;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    await report;
    assert.deepEqual(overlays, []);
    assert.match(notices.join("\n"), /still changing/);
  } finally { h.dashboard.stop(); }
});

for (const reason of ["lost watcher", "watch limit"]) test(`manual reports re-read same-leaf evidence without full coverage (${reason})`, async () => {
  const h = harness();
  const overlays = h.captureOverlays();
  const lost = reason === "lost watcher";
  if (!lost) h.setDirectories(Array.from({ length: 33 }, (_, i) => `/scope/history-${i}`));
  try {
    await h.start();
    await h.command("refresh");
    if (lost) h.loseWatch(0);
    const reads = h.reads();
    h.setView(savedRun("First unseen update"));
    await h.command("expand");
    assert.match(overlays[0] ?? "", /First unseen update/);
    h.setView(savedRun("Second unseen update"));
    await h.command("full");
    assert.match(overlays[1] ?? "", /Second unseen update/);
    assert.doesNotMatch(overlays[1], /First unseen update/);
    assert.equal(h.reads(), reads + 2);
    assert.equal(h.watches.filter(watch => !watch.closed).length, lost ? 0 : 32);
  } finally { h.dashboard.stop(); }
});

test("full does not reuse a read started before the request when a watch is unavailable", async () => {
  const h = harness();
  const overlays = h.captureOverlays();
  try {
    h.setView(savedRun("Before loss"));
    await h.start();
    await h.command("refresh");
    h.loseWatch(0);
    const release = h.delayNextRead();
    const pending = h.command("refresh");
    h.setView(savedRun("After loss"));
    const report = h.command("full");
    release();
    await Promise.all([pending, report]);
    assert.equal(overlays.length, 1);
    assert.match(overlays[0], /After loss/);
    assert.doesNotMatch(overlays[0], /Before loss/);
  } finally { h.dashboard.stop(); }
});

test("watch scopes reconcile atomically, errors close watchers, shutdown ignores late callbacks", async () => {
  const h = harness(); await h.start();
  const original = h.watches[0];
  h.setDirectories(["/scope/new"]);
  await h.command("refresh");
  assert.ok(original.closed);
  assert.equal(h.watches[1].path, "/scope/new");
  h.watches[1].emitter.emit("error", new Error("gone"));
  assert.ok(h.watches[1].closed);
  await h.command("refresh");
  assert.equal(h.watches.length, 3);
  h.dashboard.stop();
  original.callback();
  const reads = h.reads();
  await h.command("expand");
  assert.equal(h.reads(), reads);
});

test("file/native refresh bursts coalesce and pending work is cancelled on shutdown", async () => {
  const h = harness(); await h.start();
  const initial = h.reads();
  h.watches[0].callback(); h.watches[0].callback(); h.dashboard.update(h.ctx);
  assert.equal(h.reads(), initial);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(h.reads(), initial + 1);
  h.watches[0].callback();
  h.dashboard.stop();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(h.reads(), initial + 1);
});

test("ordinary branch appends preserve the dashboard without disk reads; evidence and rewinds reconcile", async () => {
  const h = harness();
  try {
    h.setView(savedRun("Original evidence"));
    await h.start();
    await h.command("refresh");
    const original = h.rendered();
    const before = h.reads();
    assert.match(original, /Original evidence/);
    h.append("user", { type: "message", message: { role: "user" } });
    h.append("ordinary-tool", { type: "message", message: { role: "toolResult" } });
    h.dashboard.update(h.ctx);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.rendered(), original);
    assert.equal(h.reads(), before);
    h.setView(savedRun("Updated plan evidence"));
    h.append("plan", { type: "custom", customType: "pi-subagents-plan/v1" });
    h.append("assistant", { type: "message", message: { role: "assistant" } });
    h.dashboard.update(h.ctx);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.match(h.rendered(), /Updated plan evidence/);
    assert.equal(h.reads(), before + 1);
    assert.equal(h.requests.at(-1), undefined);
    h.setLeaf("user");
    h.setView(savedRun("Branch evidence"));
    h.dashboard.update(h.ctx);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.match(h.rendered(), /Branch evidence/);
    assert.equal(h.reads(), before + 2);
    assert.equal(h.requests.at(-1), undefined);
  } finally { h.dashboard.stop(); }
});

test("harmless appends during a file refresh do not discard the new snapshot", async () => {
  const h = harness();
  try {
    await h.start();
    await h.command("refresh");
    const before = h.reads();
    const release = h.delayNextRead();
    h.setView(savedRun("Newly observed"));
    h.watches[0].callback("rename", eventFilename);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.reads(), before + 1);
    assert.deepEqual(h.requests.at(-1), new Map([["/scope/history", new Set([eventFilename])]]));
    h.append("assistant", { type: "message", message: { role: "assistant" } });
    h.dashboard.update(h.ctx);
    release();
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.match(h.rendered(), /Newly observed/);
    assert.equal(h.reads(), before + 1);
  } finally { h.dashboard.stop(); }
});

test("non-TUI and empty sessions remain untouched; manual view can show empty state", async () => {
  const h = harness();
  h.setMode("rpc"); await h.start();
  await h.command("expand");
  assert.equal(h.reads(), 0);
  assert.equal(h.watches.length, 0);
  h.setMode("tui"); h.setView({ title: null, tasks: [], unassigned: [] }); await h.start();
  assert.equal(h.rendered(), undefined);
  await h.command("");
  assert.equal(h.rendered(), undefined);
  h.dashboard.stop();
});

test("tall plans have a bounded preview and a keyboard/mouse scrollable full view", async () => {
  const h = harness();
  h.setView({ title: "Long plan", tasks: Array.from({ length: 101 }, (_, i) => ({
    id: `T${i + 1}`, title: `Feature ${i + 1}`, status: "pending", runs: [],
  })), unassigned: [] });
  await h.start();
  assert.equal(h.rendered(), undefined);
  let closed = false;
  h.ctx.ui.custom = async (factory: any) => {
    const component = factory({ terminal: { rows: 20 }, requestRender() {} },
      { fg: (_: string, text: string) => text },
      { matches: (data: string, action: string) => data === action }, () => { closed = true; });
    const reports = h.reports();
    const first = component.render(80).join("\n");
    assert.match(first, /Main Agent/);
    assert.ok(first.split("\n").length <= 14);
    component.handleInput("\x1b[F"); // End
    const last = component.render(80).join("\n");
    assert.match(last, /Task T100: Feature 100/);
    assert.doesNotMatch(last, /Task T101: Feature 101/);
    assert.match(last, /1 tasks hidden \(maxTasks\)/);
    assert.notEqual(last, first);
    component.handleInput("\x1b[H"); // Home
    assert.equal(component.render(80).join("\n"), first);
    component.handleMouse({ type: "wheel", wheelDelta: 1 });
    assert.notEqual(component.render(80).join("\n"), first);
    component.handleInput("tui.select.down");
    component.render(80);
    component.handleInput("\x1b[6~"); // Page Down
    component.render(80);
    component.handleInput("\x1b[5~"); // Page Up
    component.render(80);
    assert.equal(h.reports(), reports + 1);
    component.render(90);
    assert.equal(h.reports(), reports + 2);
    h.setView({ title: "Changed", tasks: [], unassigned: [] });
    await h.command("refresh");
    component.handleInput("\x1b[H");
    assert.match(component.render(90).join("\n"), /Changed/);
    assert.equal(h.reports(), reports + 3);
    component.handleInput("tui.select.cancel");
  };
  await h.command("expand");
  assert.equal(h.rendered(), undefined);
  assert.equal(closed, false);
  await h.command("compact");
  assert.equal(h.rendered(), undefined);
  await h.command("full");
  assert.ok(closed);
  h.dashboard.stop();
});

test("full view shows up to 100 run cards without raising the expanded summary limit", async () => {
  const h = harness();
  h.setView({ title: null, tasks: [], unassigned: Array.from({ length: 101 }, (_, i) => ({
    id: `run-${i + 1}`, name: `Run ${i + 1}`, role: "worker", task: "Saved task", status: "SAVED", children: [],
  })) });
  try {
    await h.start();
    await h.command("refresh"); // Reconcile after watch installation before checking cache reuse.
    const compact = h.rendered();
    const reads = h.reads();
    let first = "", last = "";
    h.ctx.ui.custom = async (factory: any, options: { overlay: boolean }) => {
      assert.equal(options.overlay, true);
      const component = factory({ terminal: { rows: 24 }, requestRender() {} },
        { fg: (_: string, line: string) => line }, { matches: () => false }, () => {});
      const top = component.render(80);
      assert.ok(top.length <= 16);
      first = top.join("\n");
      component.handleInput("\x1b[F"); // End
      last = component.render(80).join("\n");
      assert.match(last, /Esc close/);
    };
    await h.command("expand");
    assert.match(first, /Run 82 · saved/);
    assert.doesNotMatch(first, /Run 81 · saved/);
    assert.match(last, /Run 101 · saved/);
    assert.match(last, /81 rows hidden \(limit\)/);
    assert.equal(h.rendered(), compact);
    await h.command("full");
    assert.match(last, /worker: Run 100\b/);
    assert.doesNotMatch(last, /worker: Run 101\b/);
    assert.match(last, /runs hidden \(display limits\)/);
    assert.equal(h.rendered(), compact);
    assert.equal(h.reads(), reads);
  } finally { h.dashboard.stop(); }
});

test("while off, each on-demand report sees updated evidence without restarting watches", async () => {
  const h = harness();
  const overlays = h.captureOverlays();
  try {
    await h.start();
    await h.command("off");
    const reads = h.reads();
    h.setView(savedRun("Previous"));
    await h.command("full");
    assert.match(overlays[0], /Previous/);
    h.setView(savedRun("Current"));
    await h.command("expand");
    assert.match(overlays[1], /Current/);
    assert.doesNotMatch(overlays[1], /Previous/);
    assert.equal(h.reads(), reads + 2);
    assert.ok(h.watches.every(watch => watch.closed));
    assert.equal(h.rendered(), undefined);
  } finally { h.dashboard.stop(); }
});

test("unavailable data clears old accepted state and sanitizes observer failures", async () => {
  const h = harness(); await h.start(); h.fail();
  await h.command("refresh");
  assert.equal(h.rendered(), undefined);
  assert.ok(h.watches.every(w => w.closed));
  h.dashboard.stop();
});

for (const enabled of [false, true]) test(`export rejects the old leaf (${enabled ? "pending refresh" : "panel off"})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "clear-progress-stale-"));
  const h = harness();
  h.ctx.sessionManager.getSessionDir = () => root;
  const notices: string[] = [];
  h.ctx.ui.notify = (message: string) => notices.push(message);
  try {
    await h.start();
    if (!enabled) await h.command("off");
    h.setLeaf("branch-b");
    h.setView({ title: "Branch B", tasks: [], unassigned: [] });
    h.dashboard.update(h.ctx);
    const reads = h.reads();
    await h.command("export");
    assert.match(notices[0], /\/clear-progress refresh/);
    assert.equal(h.reads(), reads);
    assert.deepEqual(await readdir(root), []);
    await h.command("refresh");
    await h.command("refresh"); // Finish watch reconciliation if the panel was off.
    const refreshed = h.reads();
    await h.command("export");
    assert.equal(h.reads(), refreshed);
    const dir = join(root, "artifacts", "session-test", "clear-progress");
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    const html = await readFile(join(dir, files[0]), "utf8");
    assert.match(html, /Branch B/);
    assert.doesNotMatch(html, /Demo/);
  } finally { h.dashboard.stop(); await rm(root, { recursive: true, force: true }); }
});

test("watch events are filtered by exact filenames, with a fallback for missing names", async () => {
  const h = harness();
  try {
    await h.start();
    await h.command("refresh"); // No initial watcher reconciliation still pending.
    const count = h.reads();
    const callback = h.watches[0].callback;
    callback("rename", "unrelated.txt");
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.reads(), count);
    callback("change", eventFilename);
    callback("change", null);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.reads(), count + 1);
    assert.equal(h.requests.at(-1), undefined); // The unnamed event supersedes the exact filename.
    callback("rename", null);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.reads(), count + 2);
  } finally { h.dashboard.stop(); }
});

test("known artifacts can refresh alongside batched history paths, but ancestor changes reconcile", async () => {
  const h = harness();
  h.setExtraTargets([{ directory: "/scope/runtime", filename: "manifest.json", artifact: true },
    { directory: "/scope", filename: "new-history" }]);
  const other = `${"b".repeat(64)}.json`;
  try {
    await h.start();
    await h.command("refresh");
    const before = h.reads();
    h.watches[0].callback("change", eventFilename);
    h.watches[1].callback("rename", "manifest.json");
    h.watches[0].callback("rename", other);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.reads(), before + 1);
    assert.deepEqual(h.requests.at(-1), new Map([["/scope/history", new Set([eventFilename, other])]]));
    h.watches[2].callback("rename", "new-history");
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(h.reads(), before + 2);
    assert.equal(h.requests.at(-1), undefined);
  } finally { h.dashboard.stop(); }
});

test("in-flight snapshots neither repaint another branch nor remount an off panel", async () => {
  const h = harness();
  try {
    await h.start();
    const stale = h.delayNextRead();
    const a = h.command("refresh");
    h.setLeaf("branch-b");
    h.setView({ title: "Branch B", tasks: [], unassigned: [] });
    stale(); await a;
    assert.equal(h.rendered(), undefined);
    await h.command("refresh");
    assert.equal(h.rendered(), undefined);
    const overlays = h.captureOverlays();
    h.setView(savedRun("Late run"));
    h.watches[0].callback("change", eventFilename);
    const late = h.delayNextRead();
    const b = h.command("full");
    await h.command("off");
    const count = h.renders();
    late(); await b;
    assert.deepEqual(overlays, []);
    assert.equal(h.renders(), count);
    assert.equal(h.rendered(), undefined);
    assert.ok(h.watches.every(w => w.closed));
  } finally { h.dashboard.stop(); }
});
