import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAsyncProgress, createAsyncProgress } from "../async-progress.ts";
import { activityRows } from "../activity-view.ts";
import { createProgressDashboard, PROGRESS_WIDGET } from "../progress.ts";
import { defaultProgress } from "../config.ts";

function manager(details: any = {}) {
  const branch: any[] = [{ type: "message", id: "result", message: { role: "toolResult", toolName: "subagent", toolCallId: "launch", details } }];
  return { getBranch: () => branch, getSessionFile: () => "/session", getHeader: () => ({ id: "session" }) } as any;
}
const worker = { agent: "worker", status: "completed", label: "Child work" };

test("unavailable child launch IDs retain separate workflow keys and use known aliases", async () => {
  for (const known of [false, true]) {
    const m = manager(known ? { mode: "workflow", runId: "root", workflowChildren: { children: [
      { childId: "one", runId: "real-one", agent: "worker", state: "completed" }, { childId: "two", runId: "real-two", agent: "tester", state: "running" },
    ] } } : {});
    m.getBranch().push({ type: "custom_message", id: "notice", customType: "subagent-notify", details: { runs: [{ runId: "root", workflowRunId: "root", status: "completed", childRuns: [
      { runId: "unavailable", workflowKey: "one", agent: "worker", status: "completed" }, { runId: "unavailable", workflowKey: "two", agent: "tester", status: "running" },
    ] }] } });
    const data = await readAsyncProgress(m, new Map());
    assert.deepEqual([activityRows(data!.view).steps, activityRows(data!.view).done], [2, 1]);
    assert.equal(data!.view.unassigned[0].children.some(r => r.id === "unavailable"), false);
  }
});

test("empty workflow validation results leave the legacy reader available", async () => {
  assert.equal(await readAsyncProgress(manager({ mode: "workflow", results: [] }), new Map()), undefined);
});

test("workflow activity duration survives without a separate status file", async () => {
  const data = await readAsyncProgress(manager({ mode: "workflow", workflowChildren: { children: [{ childId: "work", agent: "worker", state: "running", activity: { durationMs: 5432, turnCount: 2, tokens: 1234 } }] } }), new Map());
  assert.equal(data!.view.unassigned[0].children[0].durationMs, 5432);
});

test("foreground and async coordinator summaries retain children without any artifact path", async () => {
  const child = { id: "child", agent: "worker", mode: "single", state: "complete", steps: [worker] };
  const foreground = await readAsyncProgress(manager({ mode: "single", runId: "coord", results: [{ index: 0, agent: "coordinator", task: "Feature", exitCode: 0, children: [child] }] }), new Map());
  assert.deepEqual([activityRows(foreground!.view).features, activityRows(foreground!.view).steps], [1, 1]);
  const asyncView = await readAsyncProgress(manager({ runId: "coord", mode: "single", asyncDir: "/scope/async-subagent-runs/coord" }), new Map(), undefined,
    async () => ({ runId: "coord", sessionId: "/session", mode: "single", steps: [{ agent: "coordinator", status: "running", children: [child] }] }));
  assert.deepEqual([activityRows(asyncView!.view).features, activityRows(asyncView!.view).steps], [1, 1]);
  assert.equal(asyncView!.view.incomplete, false);
});

test("explicit execution outranks interruption flags and roster acceptance-derived state", async () => {
  const data = await readAsyncProgress(manager({ mode: "workflow", runId: "root", results: [
    { index: 0, runId: "paused", workflowKey: "pause", agent: "worker", interrupted: true, execution: { status: "paused" }, exitCode: 0 },
    { index: 1, runId: "done", workflowKey: "work", agent: "worker", execution: { status: "completed" }, acceptance: { status: "rejected" }, exitCode: 0 },
  ], workflowChildren: { children: [{ childId: "pause", runId: "paused", agent: "worker", state: "stopped" }, { childId: "work", runId: "done", agent: "worker", state: "failed" }] } }), new Map());
  const children = data!.view.unassigned[0].children;
  assert.equal(children[0].status, "paused"); assert.equal(children[1].status, "completed");
  assert.equal(children[1].acceptance, "rejected"); assert.equal(activityRows(data!.view).done, 1);
});

test("foreground workflow stages with runId but async:false do not require a separate status file", async () => {
  let loads = 0;
  const data = await readAsyncProgress(manager({ runId: "root", mode: "workflow", asyncDir: "/scope/root" }), new Map(), undefined, async () => {
    loads++; return { runId: "root", sessionId: "/session", mode: "workflow", steps: [{ ...worker, runId: "foreground-stage", async: false }] };
  });
  assert.equal(loads, 1); assert.equal(data!.view.incomplete, false); assert.equal(activityRows(data!.view).steps, 1);
});

test("missing nested owner is not a positive identity match", async () => {
  const data = await readAsyncProgress(manager({ runId: "root", mode: "single", asyncDir: "/scope/async-subagent-runs/root" }), new Map(), undefined, async dir => {
    if (dir.endsWith("root")) return { runId: "root", sessionId: "/session", mode: "single", steps: [{ agent: "coordinator", status: "running", children: [
      { id: "child", agent: "worker", state: "running", asyncDir: "/scope/nested-subagent-runs/root/child" },
    ] }] };
    return { runId: "child", mode: "single", steps: [worker] };
  });
  assert.equal(data!.view.incomplete, true); assert.equal(activityRows(data!.view).done, 0);
});

test("a nested intermediate symlink cannot escape its canonical base", async () => {
  const root = await mkdtemp(join(tmpdir(), "clear-async-isolation-"));
  try {
    const directory = join(root, "async-subagent-runs", "coord"), base = join(root, "nested-subagent-runs", "coord"), outside = join(root, "outside");
    await mkdir(directory, { recursive: true }); await mkdir(base, { recursive: true }); await mkdir(join(outside, "child"), { recursive: true });
    await symlink(outside, join(base, "escape"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(join(directory, "status.json"), JSON.stringify({ runId: "coord", sessionId: "/session", mode: "single", steps: [{ agent: "coordinator", status: "running", sessionFile: "/child-owner", children: [
      { id: "child", agent: "worker", state: "running", asyncDir: join(base, "escape", "child") },
    ] }] }));
    await writeFile(join(outside, "child", "status.json"), JSON.stringify({ runId: "child", sessionId: "/child-owner", mode: "single", steps: [worker] }));
    const data = await readAsyncProgress(manager({ runId: "coord", mode: "single", asyncDir: directory }), new Map());
    assert.equal(data!.view.incomplete, true); assert.equal(activityRows(data!.view).done, 0);
    assert.equal(data!.watches.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("non-file status artifacts fail before being opened", async () => {
  const root = await mkdtemp(join(tmpdir(), "clear-async-nonfile-"));
  try {
    await mkdir(join(root, "run", "status.json"), { recursive: true });
    const data = await readAsyncProgress(manager({ runId: "run", asyncDir: join(root, "run") }), new Map());
    assert.equal(data!.view.incomplete, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("POSIX FIFO status artifacts cannot block the reader", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "clear-async-fifo-")), dir = join(root, "run");
  try {
    await mkdir(dir); execFileSync("mkfifo", [join(dir, "status.json")]);
    const code = `import {readAsyncProgress} from ${JSON.stringify(new URL("../async-progress.ts", import.meta.url).href)};
      const m={getHeader:()=>({id:'session'}),getSessionFile:()=>'/session',getBranch:()=>[{type:'message',id:'r',message:{role:'toolResult',toolName:'subagent',toolCallId:'c',details:{runId:'run',asyncDir:${JSON.stringify(dir)}}}}]};
      const r=await readAsyncProgress(m,new Map());if(!r?.view.incomplete)throw new Error('Expected incomplete artifact');`;
    execFileSync(process.execPath, ["--experimental-strip-types", "--import", fileURLToPath(new URL("./register-pi.ts", import.meta.url)), "--input-type=module", "--eval", code], { timeout: 3000, stdio: "pipe" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("only the latest concurrent status request can replace the cached snapshot", async () => {
  const bus = new EventEmitter(), pending: any[] = [];
  const pi: any = { events: { on(name: string, fn: any) { bus.on(name, fn); return () => bus.off(name, fn); }, emit: (name: string, data: any) => bus.emit(name, data) }, on() {} };
  bus.on("subagents:rpc:v1:request", q => {
    if (q.method === "ping") bus.emit(`subagents:rpc:v1:reply:${q.requestId}`, { version: 1, requestId: q.requestId, success: true, data: { version: 1, capabilities: { status: true } } });
    else pending.push(q);
  });
  const m = manager({ runId: "run", mode: "single" }), source = createAsyncProgress(pi, () => {}); source.start(m);
  try {
    const first = source.read(m); await new Promise<void>(r => setImmediate(r));
    source.invalidate(); const second = source.read(m); await new Promise<void>(r => setImmediate(r));
    assert.equal(pending.length, 2);
    const q = pending[1];
    bus.emit(`subagents:rpc:v1:reply:${q.requestId}`, { version: 1, requestId: q.requestId, success: true, data: { asyncSnapshot: { version: 1, kind: "pi-subagents.async-status-snapshot", runs: [{ id: "run", kind: "subagent", state: "paused", children: [{ id: "step:0", kind: "step", agent: "worker", state: "paused" }] }] } } });
    await second;
    bus.emit(`subagents:rpc:v1:reply:${pending[0].requestId}`, { version: 1, requestId: pending[0].requestId, success: false });
    await first;
    assert.equal((await source.read(m))!.view.unassigned[0].status, "paused");
  } finally { source.stop(); }
});

test("node capacity yields incomplete evidence instead of dereferencing a rejected wrapper", async () => {
  const m = manager({ mode: "parallel", results: Array.from({ length: 2000 }, (_, index) => ({ index, agent: "worker", exitCode: 0 })) });
  m.getBranch().push({ type: "message", id: "overflow", message: { role: "toolResult", toolName: "subagent", toolCallId: "overflow", details: { mode: "workflow", runId: "overflow", workflowChildren: { children: [{ childId: "work", agent: "worker", state: "running" }] } } } });
  const data = await readAsyncProgress(m, new Map());
  assert.equal(data!.view.incomplete, true); assert.equal(activityRows(data!.view).steps, 2000);
});

test("over 256 sequential foreground calls retain the latest live progress after persisted completions", async () => {
  const bus = new EventEmitter(), hooks = new Map<string, Function>();
  const pi: any = { events: { on(name: string, fn: any) { bus.on(name, fn); return () => bus.off(name, fn); }, emit: (name: string, data: any) => bus.emit(name, data) }, on: (name: string, fn: Function) => hooks.set(name, fn) };
  bus.on("subagents:rpc:v1:request", q => bus.emit(`subagents:rpc:v1:reply:${q.requestId}`, { version: 1, requestId: q.requestId, success: true, data: { version: 1, capabilities: { status: false } } }));
  const m = manager(), source = createAsyncProgress(pi, () => {}); source.start(m);
  try {
    for (let index = 0; index < 260; index++) {
      const details = { mode: "single", runId: `run-${index}`, results: [{ index: 0, agent: "worker", exitCode: 0 }] };
      hooks.get("tool_execution_end")!({ type: "tool_execution_end", toolName: "subagent", toolCallId: `call-${index}`, result: { details } }, { sessionManager: m });
      m.getBranch().push({ type: "message", id: `result-${index}`, message: { role: "toolResult", toolName: "subagent", toolCallId: `call-${index}`, details } });
      await source.read(m);
    }
    m.getBranch().push({ type: "message", id: "new-launch", message: { role: "assistant", content: [{ type: "toolCall", name: "subagent", id: "new-call" }] } });
    hooks.get("tool_execution_update")!({ type: "tool_execution_update", toolName: "subagent", toolCallId: "new-call", partialResult: { details: { mode: "single", runId: "latest", results: [{ index: 0, agent: "tester", exitCode: 0, progress: { status: "running" } }] } } }, { sessionManager: m });
    const data = await source.read(m);
    assert.equal(data!.view.incomplete, false); assert.equal(data!.view.unassigned.find(r => r.id === "latest")?.status, "running");
  } finally { source.stop(); }
});

function calls(...pairs: [string, any, any][]) {
  const branch = pairs.flatMap(([call, args, details], index) => [
    { type: "message", id: `a${index}`, message: { role: "assistant", content: [{ type: "toolCall", name: "subagent", id: call, arguments: args }] } },
    { type: "message", id: `r${index}`, message: { role: "toolResult", toolName: "subagent", toolCallId: call, details } },
  ]);
  return { getBranch: () => branch, getSessionFile: () => "/session", getHeader: () => ({ id: "session" }) } as any;
}
const foreignStatus = { mode: "single", runId: "foreign", toolCallId: "elsewhere", results: [], workflowChildren: { workflowRunId: "foreign", workflowState: "running", children: [
  { childId: "work", runId: "foreign-child", agent: "worker", state: "completed" },
] } };

test("status queries for a foreign workflow never enter the branch view or counters", async () => {
  const own = { mode: "single", runId: "own", results: [{ index: 0, agent: "worker", exitCode: 0 }] };
  for (const action of ["status", " status ", "debug.run"]) {
    const data = await readAsyncProgress(calls(["launch", { agent: "worker", task: "x" }, own], ["query", { action, id: "foreign" }, foreignStatus]), new Map());
    const report = activityRows(data!.view);
    assert.deepEqual([report.steps, report.done], [1, 1]);
    assert.doesNotMatch(JSON.stringify(data!.view), /foreign/);
    // Live progress for a query is filtered the same way.
    const live = await readAsyncProgress(calls(["query", { action, id: "foreign" }, {}]), new Map([["query", foreignStatus]]));
    assert.equal(live, undefined);
  }
  assert.equal(await readAsyncProgress(calls(["query", { action: "status", id: "foreign" }, foreignStatus]), new Map()), undefined);
});

test("status queries may still enrich the branch's own workflow without adding children", async () => {
  const launch = { mode: "workflow", runId: "own", workflowChildren: { workflowState: "running", children: [{ childId: "work", runId: "own-child", agent: "worker", state: "running" }] } };
  const status = { mode: "single", runId: "own", results: [], workflowChildren: { workflowRunId: "own", workflowState: "completed", children: [
    { childId: "work", runId: "own-child", agent: "worker", state: "completed" }, { childId: "extra", runId: "stranger", agent: "tester", state: "completed" },
  ] } };
  const data = await readAsyncProgress(calls(["launch", { workflow: true }, launch], ["query", { action: "status", id: "own" }, status]), new Map());
  const report = activityRows(data!.view);
  assert.deepEqual([report.steps, report.done], [1, 1]);
  assert.equal(data!.view.unassigned[0].status, "completed");
  assert.doesNotMatch(JSON.stringify(data!.view), /stranger/);
});

test("empty parallel and chain start receipts are wrappers, and their real children count once", async () => {
  for (const mode of ["parallel", "chain"]) {
    const receipt = { mode, runId: "group", asyncId: "group", asyncDir: "/scope/async-subagent-runs/group", results: [] };
    const missing = await readAsyncProgress(calls(["launch", { tasks: [] }, receipt]), new Map(), undefined, async () => { throw new Error("gone"); });
    const empty = activityRows(missing!.view);
    assert.deepEqual([empty.steps, empty.done], [0, 0]);
    assert.equal(missing!.view.unassigned[0].kind, "workflow"); assert.equal(missing!.view.incomplete, true);
    const loaded = await readAsyncProgress(calls(["launch", { tasks: [] }, receipt]), new Map(), undefined, async () => ({ runId: "group", sessionId: "/session", mode, state: "running",
      steps: [{ agent: "worker", status: "completed" }, { agent: "tester", status: "running" }] }));
    assert.deepEqual([activityRows(loaded!.view).steps, activityRows(loaded!.view).done], [2, 1]);
    const snapshot = { version: 1, kind: "pi-subagents.async-status-snapshot", runs: [{ id: "group", kind: "subagent", state: "running", children: [
      { id: "step:0", kind: "step", agent: "worker", state: "complete" }, { id: "step:1", kind: "step", agent: "tester", state: "running" },
    ] }] };
    const both = await readAsyncProgress(calls(["launch", { tasks: [] }, receipt]), new Map(), snapshot, async () => ({ runId: "group", sessionId: "/session", mode, state: "running",
      steps: [{ agent: "worker", status: "completed" }, { agent: "tester", status: "running" }] }));
    assert.deepEqual([activityRows(both!.view).steps, activityRows(both!.view).done], [2, 1]);
  }
});

test("a plain launch with action \"null\" is not a status query", async () => {
  const own = { mode: "single", runId: "own", results: [{ index: 0, agent: "worker", exitCode: 0 }] };
  const data = await readAsyncProgress(calls(["launch", { action: "null", agent: "worker", task: "x" }, own]), new Map());
  assert.deepEqual([activityRows(data!.view).steps, activityRows(data!.view).done], [1, 1]);
});

test("a status result whose call fell before the 20000-entry window is still classified by its out-of-window call", async () => {
  const filler = (index: number) => ({ type: "message", id: `f${index}`, message: { role: "user", content: "x" } });
  const m = calls(["query", { action: "status", id: "foreign" }, foreignStatus]);
  const branch = m.getBranch(); // [call, result]; keep the call before the window and the result inside it.
  const padded = [branch[0], ...Array.from({ length: 19999 }, (_, index) => filler(index)), branch[1]];
  const data = await readAsyncProgress({ ...m, getBranch: () => padded } as any, new Map());
  assert.equal(data?.view.activity, false);
  assert.equal(data.view.incomplete, true);
  assert.deepEqual(data.view.unassigned, []);
  const own = { mode: "single", runId: "own", results: [{ index: 0, agent: "worker", exitCode: 0 }] };
  const withOwn = [...padded, ...calls(["launch", { agent: "worker" }, own]).getBranch()];
  const view = (await readAsyncProgress({ ...m, getBranch: () => withOwn } as any, new Map()))!.view;
  assert.doesNotMatch(JSON.stringify(view), /foreign/); assert.equal(view.incomplete, true);
  assert.deepEqual([activityRows(view).steps, activityRows(view).done], [1, 1]);
});

const windowPadding = () => Array.from({ length: 19999 }, (_, index) => ({ type: "message", id: `pad-${index}`, message: { role: "user", content: "x" } }));

test("dashboard legacy fallback retains the scan limit when only a status reply remains", async t => {
  const dir = await mkdtemp(join(tmpdir(), "clear-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const m = calls(["launch", { agent: "worker", task: "x" }, { mode: "single", runId: "queried" }],
    ["query", { action: "status", id: "queried" }, { mode: "single", runId: "queried", results: [] }]);
  const branch = m.getBranch();
  branch.unshift({ type: "custom", customType: "pi-subagents-plan/v1", data: { schemaVersion: 1, revision: 1, planId: "plan", title: "Legacy plan",
    authority: { sessionId: "session", branchInstanceId: "branch" }, tasks: [] } });
  branch.splice(-1, 0, ...windowPadding());
  m.getSessionDir = () => dir;
  m.getSessionFile = () => join(dir, "session.jsonl");
  let command: any, report = "";
  const dashboard = createProgressDashboard({ registerCommand: (_: string, c: any) => { command = c; } } as any);
  t.after(() => dashboard.stop());
  const ctx: any = { mode: "tui", sessionManager: m, ui: { setWidget() {}, custom(factory: any) {
    report = factory({ terminal: { rows: 80 } }, { fg: (_: string, s: string) => s }, {}, () => {}).render(120).join("\n");
  } } };
  await dashboard.start(ctx, { ...defaultProgress, enabled: false }, () => {});
  await command.handler("full", ctx);
  assert.match(report, /Legacy plan/);
  assert.doesNotMatch(report, /queried/);
  assert.match(report, /Incomplete evidence; run counts are a lower bound/);
  branch[0].data.authority.sessionId = "other";
  await command.handler("full", ctx);
  assert.match(report, /Foreign inherited plan/);
  assert.match(report, /counts are a lower bound/);
});

for (const [mode, agent] of [["parallel", "parallel:worker+tester"], ["chain", "chain:worker->tester"]]) {
  test(`notification-only ${mode} group does not count its aggregate as a stage`, async () => {
    const asyncDir = "/scope/async-subagent-runs/group";
    const m = calls(["launch", { [mode === "parallel" ? "tasks" : "chain"]: [{ agent: "worker" }, { agent: "tester" }] }, { mode, runId: "group", asyncId: "group", asyncDir, results: [] }]);
    const notice = { runId: "group", asyncDir, agent, status: "completed" };
    // RPC launches may have no tool receipt at all.
    m.getBranch().push(...windowPadding(), { type: "custom_message", customType: "subagent-notify", details: { runs: [notice, { runId: "rpc", agent, status: "completed" }] } });
    const data = await readAsyncProgress(m, new Map(), undefined, async () => undefined);
    const report = activityRows(data!.view);
    assert.deepEqual([report.steps, report.done, report.incomplete], [0, 0, true]);
  });
}

test("a one-agent group notification needs step evidence even when its agent label is plain", async () => {
  const asyncDir = "/scope/async-subagent-runs/group";
  const m = calls(["launch", { tasks: [{ agent: "worker" }] }, { mode: "parallel", runId: "group", asyncId: "group", asyncDir, results: [] }]);
  m.getBranch().push(...windowPadding(), { type: "custom_message", customType: "subagent-notify", details: { runs: [
    { runId: "group", asyncDir, agent: "worker", status: "completed", childRuns: [{ runId: "real", agent: "worker", status: "running" }] },
    { runId: "other", agent: "chain:inspector", status: "completed" },
  ] } });
  const data = await readAsyncProgress(m, new Map(), undefined, async () => undefined);
  const report = activityRows(data!.view);
  assert.deepEqual([report.steps, report.done], [2, 1]);
  assert.equal(data!.view.unassigned.find(r => r.id === "group")?.kind, "workflow");
});

test("matching public IDs cannot erase distinct artifact stages or assign a child by guesswork", async () => {
  const m = manager({ mode: "workflow", runId: "group", asyncDir: "/scope/group" });
  const snapshot = { version: 1, kind: "pi-subagents.async-status-snapshot", runs: [{ kind: "workflow", id: "group", children: [
    { kind: "step", id: "shared", children: [{ kind: "subagent", id: "nested", children: [{ kind: "step", id: "step:0", agent: "tester", state: "complete" }] }] },
    { kind: "step", id: "shared" },
  ] }] };
  const data = await readAsyncProgress(m, new Map(), snapshot, async () => ({ runId: "group", sessionId: "/session", mode: "workflow", steps: [
    { workflowKey: "shared", agent: "worker", status: "completed" }, { runId: "shared", agent: "reviewer", status: "running" },
  ] }));
  const report = activityRows(data!.view);
  assert.deepEqual([report.steps, report.done, report.incomplete], [3, 2, true]);
  assert.deepEqual(data!.view.unassigned[0].children.map(r => r.id).sort(), ["group:shared", "nested", "shared"]);
});

test("a snapshot workflowKey matching another stage's runId retains its stage and descendant", async () => {
  const m = manager({ mode: "workflow", runId: "group", asyncDir: "/scope/group" });
  const snapshot = { version: 1, kind: "pi-subagents.async-status-snapshot", runs: [{ kind: "workflow", id: "group", children: [
    { kind: "step", id: "shared", agent: "worker", children: [{ kind: "subagent", id: "nested", children: [{ kind: "step", id: "step:0", agent: "tester", state: "complete" }] }] },
    { kind: "step", id: "verify", agent: "reviewer" },
  ] }] };
  const data = await readAsyncProgress(m, new Map(), snapshot, async dir => dir.endsWith("group") ? { runId: "group", sessionId: "/session", mode: "workflow", steps: [
    { workflowKey: "shared", agent: "worker", status: "completed" }, { workflowKey: "verify", runId: "shared", agent: "reviewer", status: "running" },
  ] } : { runId: "nested", sessionId: "/session", mode: "single", steps: [{ agent: "tester", status: "completed" }] });
  const report = activityRows(data!.view);
  assert.deepEqual([report.steps, report.done], [3, 2]);
  assert.deepEqual(data!.view.unassigned[0].children.map(r => [r.id, r.children.map(c => c.id)]), [["group:shared", ["nested"]], ["shared", []]]);
});

test("a one-step parallel or chain group in a snapshot stays one stage", async () => {
  for (const mode of ["parallel", "chain"]) {
    const m = calls(["launch", { tasks: [] }, { mode, runId: "g", asyncDir: "/x/async-subagent-runs/g", results: [] }]);
    m.getBranch().push({ type: "message", id: "late", message: { role: "toolResult", toolName: "subagent", toolCallId: "launch", details: { mode, runId: "g", results: [{ index: 0, agent: "worker", exitCode: 0, status: "completed" }] } } });
    const snapshot = { version: 1, kind: "pi-subagents.async-status-snapshot", runs: [{ id: "g", kind: "subagent", state: "complete", children: [{ id: "step:0", kind: "step", agent: "worker", state: "complete" }] }] };
    const data = await readAsyncProgress(m, new Map(), snapshot, async () => undefined);
    assert.deepEqual([activityRows(data!.view).steps, activityRows(data!.view).done], [1, 1]);
  }
});

test("a group receipt just inside the window keeps its wrapper when its call was cut off", async () => {
  const receipt = { mode: "parallel", runId: "g", asyncDir: "/x/async-subagent-runs/g", results: [] };
  const [call, result] = calls(["launch", { tasks: [] }, receipt]).getBranch();
  const notice = { type: "custom_message", id: "notice", customType: "subagent-notify", details: { runs: [{ runId: "g", agent: "parallel:worker+tester", status: "completed" }] } };
  const filler = Array.from({ length: 19998 }, (_, index) => ({ type: "message", id: `f${index}`, message: { role: "user", content: "x" } }));
  const m = { getBranch: () => [call, ...filler, result, notice], getSessionFile: () => "/session", getHeader: () => ({ id: "session" }) } as any;
  const data = await readAsyncProgress(m, new Map(), undefined, async () => undefined);
  assert.deepEqual([activityRows(data!.view).steps, activityRows(data!.view).done], [0, 0]);
  assert.equal(data!.view.incomplete, true);
});

test("a one-step group whose snapshot step is identified by runId counts once with its artifact", async () => {
  for (const mode of ["parallel", "chain"]) {
    const m = calls(["launch", { tasks: [] }, { mode, runId: "g", asyncDir: "/x/async-subagent-runs/g", results: [] }]);
    const snapshot = { version: 1, kind: "pi-subagents.async-status-snapshot", runs: [{ id: "g", kind: "subagent", state: "complete", children: [{ id: "child", kind: "step", agent: "worker", state: "complete" }] }] };
    const data = await readAsyncProgress(m, new Map(), snapshot, async () => ({ runId: "g", sessionId: "/session", mode, state: "complete", steps: [{ agent: "worker", status: "completed", runId: "child" }] }));
    assert.deepEqual([activityRows(data!.view).steps, activityRows(data!.view).done], [1, 1]);
  }
});

test("workflow stages keyed \"undefined\" and \"verify\" without run IDs are both counted", async () => {
  const m = calls(["launch", { workflow: true }, { mode: "workflow", runId: "g", asyncDir: "/x/async-subagent-runs/g", results: [] }]);
  const data = await readAsyncProgress(m, new Map(), undefined, async () => ({ runId: "g", sessionId: "/session", mode: "workflow", state: "running",
    steps: [{ agent: "worker", status: "completed", workflowKey: "undefined" }, { agent: "tester", status: "running", workflowKey: "verify" }] }));
  assert.deepEqual([activityRows(data!.view).steps, activityRows(data!.view).done], [2, 1]);
});

const rpcSnapshot = (...runs: object[]) => ({ version: 1, kind: "pi-subagents.async-status-snapshot", runs });
const rpcLane = (id: string, agent: string, state: string, children?: object[]) => ({ id, kind: "step", label: id, agent, state, children });
const rpcNested = { id: "nested", kind: "subagent", label: "tester", state: "complete", children: [rpcLane("step:0", "tester", "complete")] };

test("repair 1: a roster alias cannot steal descendants of a colliding public stage", async () => {
  const m = manager({ mode: "workflow", runId: "group", asyncDir: "/scope/group", workflowChildren: { children: [
    { childId: "shared", runId: "first", agent: "worker", state: "completed" },
  ] } });
  const snapshot = rpcSnapshot({ kind: "workflow", id: "group", children: [
    rpcLane("shared", "worker", "complete"), rpcLane("shared", "reviewer", "running", [rpcNested]),
  ] });
  for (const explicit of [true, false]) {
    const data = (await readAsyncProgress(m, new Map(), snapshot, async () => ({ runId: "group", sessionId: "/session", mode: "workflow", steps: [
      { workflowKey: "shared", runId: "first", agent: "worker", status: "completed" },
      { runId: "shared", agent: "reviewer", status: "running", children: explicit ? [{ id: "nested", mode: "single", agent: "tester", state: "completed" }] : [] },
    ] })))!;
    assert.deepEqual(data.view.unassigned.map(r => r.id), ["group"]);
    const group = data.view.unassigned[0];
    assert.deepEqual(group.children.find(r => r.id === "first")?.children.map(r => r.id), []);
    assert.deepEqual(group.children.find(r => r.id === "shared")?.children.map(r => r.id), explicit ? ["nested"] : []);
    assert.equal(group.children.some(r => r.id === "nested"), !explicit);
    if (!explicit) assert.equal(data.view.incomplete, true);
    const report = activityRows(data.view);
    assert.deepEqual([report.steps, report.done], [3, 2]);
  }
});

test("review 1: a capped workflow snapshot cannot route a descendant through an unproven roster alias", async () => {
  const m = manager({ mode: "workflow", runId: "group", asyncDir: "/scope/group", workflowChildren: { children: [
    { childId: "shared", runId: "first", agent: "worker", state: "completed" },
  ] } });
  const ordinary = Array.from({ length: 7 }, (_, index) => ({ workflowKey: `plain-${index}`, agent: "worker", status: "complete" }));
  const snapshot = {
    ...rpcSnapshot({ kind: "workflow", id: "group", state: "running", children: [
      ...ordinary.map(step => rpcLane(step.workflowKey, step.agent, step.status)), rpcLane("shared", "reviewer", "running", [rpcNested]),
    ] }),
    caps: { maxChildrenPerNode: 8 }, omitted: { runs: 0, children: 1, byteLimitExceeded: false },
  };
  const proof = [{ id: "nested", mode: "single", agent: "tester", state: "complete" }];
  for (const [owner, sessionId] of [["shared", "/session"], ["first", "/session"], [null, "/session"], ["shared", "foreign"], [null, null]] as const) {
    const data = (await readAsyncProgress(m, new Map(), snapshot, async () => sessionId ? ({ runId: "group", sessionId, mode: "workflow", state: "running", steps: [
      ...ordinary,
      { runId: "shared", agent: "reviewer", status: "running", children: owner === "shared" ? proof : [] },
      { workflowKey: "shared", runId: "first", agent: "worker", status: "completed", children: owner === "first" ? proof : [] },
    ] }) : undefined))!;
    assert.deepEqual(data.view.unassigned.map(r => r.id), ["group"]);
    const group = data.view.unassigned[0], trusted = sessionId === "/session";
    const parent = trusted ? owner ?? "group" : "group";
    assert.deepEqual([group, ...group.children].flatMap(r => r.children.filter(c => c.id === "nested").map(() => r.id)), [parent]);
    assert.deepEqual(group.children.map(r => r.id).sort(), ["first", ...ordinary.map(s => `group:${s.workflowKey}`), ...(trusted ? ["shared"] : []), ...(parent === "group" ? ["nested"] : [])].sort());
    assert.equal(group.children.find(r => r.id === "first")?.name, "");
    const report = activityRows(data.view);
    assert.equal(data.view.incomplete, true);
    assert.deepEqual([report.features, report.steps, report.done, report.incomplete], [0, trusted ? 10 : 9, 9, true]);
  }
  const unique = (await readAsyncProgress(m, new Map(), snapshot, async () => ({ runId: "group", sessionId: "/session", mode: "workflow", steps: [
    ...ordinary, { workflowKey: "shared", runId: "first", agent: "worker", status: "completed" }, { runId: "unrelated", agent: "reviewer", status: "running" },
  ] })))!.view;
  const first = unique.unassigned[0].children.find(r => r.id === "first");
  assert.deepEqual(first?.children.map(r => r.id), ["nested"]);
  assert.equal(first?.name, "shared");
  const report = activityRows(unique);
  assert.deepEqual([report.steps, report.done, report.incomplete], [10, 9, true]);
});

test("review 3: a promoted workflow lane cannot claim a colliding step's descendant with zero omissions", async () => {
  const launch = { mode: "workflow", runId: "group", asyncDir: "/scope/group", workflowChildren: { children: [
    { childId: "shared", runId: "first", agent: "worker", state: "running" },
  ] } };
  const first = { id: "first", kind: "subagent", state: "running", children: [
    { ...rpcLane("step:0", "worker", "running"), activity: { turnCount: 7 } },
  ] };
  const groupRoot = { id: "group", kind: "workflow", state: "complete", children: [rpcLane("shared", "reviewer", "complete", [rpcNested])] };
  // pi-subagents 0.90.0 projects first as a separate root before counting omitted children.
  const snapshot = { ...rpcSnapshot(first, groupRoot), caps: { maxChildrenPerNode: 8 }, omitted: { runs: 0, children: 0, byteLimitExceeded: false } };
  const proof = [{ id: "nested", mode: "single", agent: "tester", state: "complete" }];
  for (const [label, sessionId, children, expectedParent] of [
    ["own proof", "/session", proof, "shared"], ["own without proof", "/session", [], "group"],
    ["foreign artifact and replies", "foreign", proof, "group"], ["missing artifact", null, [], "group"],
  ] as const) {
    const foreign = sessionId === "foreign";
    const m = foreign ? calls(["launch", { workflow: true }, launch], ["query", { action: "status", id: "group" }, {
      ...launch, workflowChildren: { children: [{ childId: "shared", runId: "foreign", state: "complete" }] },
      results: [{ runId: "foreign", workflowKey: "shared", agent: "reviewer", children: proof }],
    }]) : manager(launch);
    const data = (await readAsyncProgress(m, new Map(), foreign ? { ...snapshot, runs: [
      ...snapshot.runs, { ...first, id: "foreign", children: [rpcLane("step:0", "worker", "running", [rpcNested])] },
    ] } : snapshot, async () => sessionId ? ({ runId: "group", sessionId, mode: "workflow", state: "complete", steps: [
      { workflowKey: "shared", runId: "first", agent: "worker", status: "running" },
      { runId: "shared", agent: "reviewer", status: "complete", children },
    ] }) : undefined))!;
    assert.deepEqual(data.view.unassigned.map(r => [r.id, r.status]), [["group", "complete"]], label);
    const group = data.view.unassigned[0], own = sessionId === "/session";
    assert.deepEqual([group, ...group.children].flatMap(r => r.children.filter(c => c.id === "nested").map(() => r.id)), [expectedParent], label);
    assert.deepEqual(group.children.map(r => r.id).sort(), ["first", ...(own ? ["shared"] : []), ...(expectedParent === "group" ? ["nested"] : [])].sort(), label);
    assert.deepEqual(group.children.find(r => r.id === "first")?.children, [], label);
    assert.equal(group.children.find(r => r.id === "first")?.turns, 7, label);
    assert.equal(data.watches.length, own ? 1 : 0, label);
    const report = activityRows(data.view);
    assert.deepEqual([report.features, report.steps, report.done], [0, own ? 3 : 2, own ? 2 : 1], label);
    if (expectedParent === "group") assert.equal(report.incomplete, true, label);
  }
});

test("repair 2: a repeated run at group level keeps the coordinator stage as its parent", async () => {
  const m = manager({ mode: "parallel", runId: "group" });
  const snapshot = rpcSnapshot({ kind: "subagent", id: "group", state: "running", children: [
    rpcLane("step:0", "coordinator", "running", [rpcNested]), rpcNested,
  ] });
  const data = (await readAsyncProgress(m, new Map(), snapshot))!;
  const group = data.view.unassigned[0];
  assert.deepEqual(group.children.map(r => [r.id, r.role]), [["group:step:0", "coordinator"]]);
  assert.deepEqual(group.children[0].children.map(r => r.id), ["nested"]);
  const report = activityRows(data.view);
  assert.deepEqual([report.features, report.steps, report.done], [1, 1, 1]);
  assert.match(report.rows[1], /└─ .*step:0/);
});

test("repair 3: separate live RPC roots refresh only proven descendants without changing their parent", async () => {
  for (const evidence of ["roster", "artifact", "roster and notice"]) {
    const m = manager({ mode: "workflow", runId: "group", state: "complete", ...(evidence === "artifact" ? { asyncDir: "/scope/group" } : {
      workflowChildren: { children: [{ childId: "work", runId: "owned-child", agent: "worker", state: "completed" }, { childId: "verify", agent: "reviewer", state: "completed" }] },
    }) });
    if (evidence === "roster and notice") m.getBranch().push({ type: "custom_message", id: "notice", customType: "subagent-notify", details: {
      runs: [{ runId: "owned-child", agent: "worker", status: "completed" }],
    } });
    const separate = (id: string) => ({ kind: "subagent", id, state: "running", children: [{ ...rpcLane("step:0", "worker", "running"), model: "fixture/actual", activity: { turnCount: 7 }, children: [rpcNested] }] });
    // Upstream omits the materialized lane from its completed workflow when it promotes the child.
    const snapshot = rpcSnapshot(separate("owned-child"), separate("foreign"), separate("group:verify"), { kind: "workflow", id: "group", state: "complete" });
    const data = (await readAsyncProgress(m, new Map(), snapshot, async () => ({ runId: "group", sessionId: "/session", mode: "workflow", state: "complete", steps: [
      { workflowKey: "work", runId: "owned-child", agent: "worker", status: "completed" }, { workflowKey: "verify", agent: "reviewer", status: "completed" },
    ] })))!;
    assert.deepEqual(data.view.unassigned.map(r => [r.id, r.status]), [["group", "complete"]]);
    const group = data.view.unassigned[0];
    assert.deepEqual(group.children.map(r => [r.id, r.status]), [["owned-child", "running"], ["group:verify", "completed"]]);
    assert.deepEqual(group.children[0].children.map(r => r.id), ["nested"]);
    assert.equal(group.children[0].model, "fixture/actual");
    assert.equal(group.children[0].turns, 7);
    const report = activityRows(data.view);
    assert.deepEqual([report.steps, report.done], [3, 2]);
    assert.doesNotMatch(JSON.stringify(data.view), /foreign/);
  }
});

test("review 2: a cached active RPC root enriches an owned child without rolling back its newer completion", async t => {
  const dir = await mkdtemp(join(tmpdir(), "clear-activity-cached-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "group"));
  await mkdir(join(dir, "owned-child"));
  const save = (id: string, data: object) => writeFile(join(dir, id, "status.json"), JSON.stringify(data));
  await save("group", { runId: "group", sessionId: "/session", mode: "workflow", state: "complete", steps: [
    { workflowKey: "work", runId: "owned-child", agent: "worker", status: "running", async: true },
    { workflowKey: "test", runId: "owned-live", agent: "tester", status: "completed", endedAt: 75 },
  ] });
  const ownStatus = { runId: "owned-child", sessionId: "/session", parentWorkflowRunId: "group", mode: "single" };
  await save("owned-child", { ...ownStatus, state: "running", steps: [{ agent: "worker", status: "running", startedAt: 50 }] });
  const separate = (id: string, agent: string, children?: object[]) => ({ id, kind: "subagent", state: "running", updatedAt: 100, children: [
    { ...rpcLane("step:0", agent, "running", children), model: "fixture/actual", activity: { turnCount: 7 } },
  ] });
  const snapshot = { ...rpcSnapshot(separate("owned-child", "worker"), separate("owned-live", "tester", [rpcNested]),
    { id: "group", kind: "workflow", state: "complete" }), generatedAt: 100 };
  const bus = new EventEmitter();
  const pi: any = { events: { on(name: string, fn: any) { bus.on(name, fn); return () => bus.off(name, fn); }, emit: (name: string, data: any) => bus.emit(name, data) }, on() {} };
  let statusRequests = 0;
  bus.on("subagents:rpc:v1:request", q => {
    if (q.method === "status") statusRequests++;
    const data = q.method === "ping" ? { version: 1, capabilities: { status: true } } : { asyncSnapshot: snapshot };
    bus.emit(`subagents:rpc:v1:reply:${q.requestId}`, { version: 1, requestId: q.requestId, success: true, data });
  });
  const m = manager({ mode: "workflow", runId: "group", asyncDir: join(dir, "group") });
  const observer = createAsyncProgress(pi, () => {});
  observer.start(m); t.after(() => observer.stop());
  const before = (await observer.read(m))!.view;
  assert.deepEqual(before.unassigned[0].children.map(r => [r.id, r.status]), [["owned-child", "running"], ["owned-live", "running"]]);
  assert.deepEqual([activityRows(before).steps, activityRows(before).done], [3, 1]);
  await save("owned-child", { ...ownStatus, state: "complete", endedAt: 200, steps: [
    { agent: "worker", status: "complete", startedAt: 50, endedAt: 200, model: "fixture/final" },
  ] });
  // An artifact refresh can reread files without invalidating the cached RPC status.
  const after = (await observer.read(m))!.view;
  assert.equal(statusRequests, 1);
  assert.deepEqual(after.unassigned.map(r => [r.id, r.status]), [["group", "complete"]]);
  const children = after.unassigned[0].children;
  assert.deepEqual(children.map(r => [r.id, r.status, r.model, r.turns, r.children.map(c => c.id)]), [
    ["owned-child", "complete", "fixture/final", 7, []], ["owned-live", "running", "fixture/actual", 7, ["nested"]],
  ]);
  assert.equal(children[0].durationMs, 150);
  const report = activityRows(after);
  assert.deepEqual([report.features, report.steps, report.done, report.incomplete], [0, 3, 2, false]);
  // Regenerating a snapshot from lagging in-memory facts does not advance this run's own clock.
  snapshot.generatedAt = 250;
  observer.invalidate();
  const refreshed = (await observer.read(m))!.view;
  assert.equal(statusRequests, 2);
  assert.equal(refreshed.unassigned[0].children.find(r => r.id === "owned-child")?.status, "complete");
  assert.equal(activityRows(refreshed).done, 2);
});

test("repair 4: a classified group without stages still shows the warning on the dashboard", async t => {
  const dir = await mkdtemp(join(tmpdir(), "clear-activity-empty-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const m = manager({ runId: "group", mode: "parallel", asyncDir: join(dir, "group"), results: [] });
  let widget: any, command: any, expanded = "";
  const dashboard = createProgressDashboard({ registerCommand: (_: string, c: any) => { command = c; } } as any);
  t.after(() => dashboard.stop());
  const tui = { terminal: { rows: 40 } }, theme = { fg: (_: string, s: string) => s };
  const ctx: any = { mode: "tui", sessionManager: m, ui: { setWidget(key: string, factory: any) {
    if (key === PROGRESS_WIDGET) widget = factory?.(tui, theme);
  }, custom(factory: any) { expanded = factory(tui, theme, {}, () => {}).render(120).join("\n"); } } };
  await dashboard.start(ctx, defaultProgress, () => {});
  const compact = widget.render(120).join("\n");
  await command.handler("expand", ctx);
  for (const output of [compact, expanded]) {
    assert.match(output, /Async activity/);
    assert.match(output, /Incomplete evidence; counts are lower bounds/);
    assert.match(output, /steps 0\+ · 0\/0\+ done/);
  }
});
