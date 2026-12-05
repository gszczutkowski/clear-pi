import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { readAsyncProgress, createAsyncProgress } from "../async-progress.ts";
import { activityRows } from "../activity-view.ts";
import { renderProgress } from "../progress-view.ts";
import { renderProgressHtml } from "../progress-export.ts";

function manager(details: any = {}, call = "launch") {
  const branch: any[] = [
    { type: "message", id: "a", message: { role: "assistant", content: [{ type: "toolCall", name: "subagent", id: call }] } },
    { type: "message", id: "b", message: { role: "toolResult", toolName: "subagent", toolCallId: call, details } },
  ];
  return { getBranch: () => branch, getSessionFile: () => "/session.jsonl", getHeader: () => ({ id: "session" }) } as any;
}
const source = { agent: "worker", model: "provider/model", thinking: "high", turnCount: 2, tokens: { total: 5900 }, durationMs: 60165, status: "complete" };

test("current metadata and reports discard OSC 8 destinations without losing visible text", async () => {
  for (const end of ["\x07", "\x1b\\"]) {
    const link = `\x1b]8;;https://private.invalid/secret${end}Visible label\x1b]8;;${end}`;
    const snapshot = await readAsyncProgress(manager({ mode: "single", runId: "safe", results: [{
      agent: "worker", task: link, finalOutput: `VERDICT: PASS — ${link}`, exitCode: 0,
    }] }), new Map());
    const view = snapshot!.view;
    assert.equal(view.unassigned[0].task, "Visible label");
    for (const output of [activityRows(view).rows.join("\n"), renderProgress(view, 140, { details: true }).join("\n"), renderProgressHtml(view)]) {
      assert.match(output, /Visible label/);
      assert.doesNotMatch(output, /private\.invalid|secret/);
    }
  }
});

test("foreground native results rebuild flat rows and retain real acceptance independent of exit0", async () => {
  const m = manager({ mode: "single", runId: "one", results: [{ ...source, index: 0, exitCode: 0, acceptance: { status: "rejected" }, finalOutput: "Report" }] });
  const data = await readAsyncProgress(m, new Map());
  assert.ok(data?.view.activity); const rows = activityRows(data.view);
  assert.equal(rows.steps, 1); assert.equal(rows.done, 1); assert.match(rows.rows[0], /acceptance: rejected/);
  assert.equal(data.view.unassigned[0].result, "Report");
});

test("coordinated native results distinguish work, execution and report acceptance", async () => {
  const cases = [
    { id: "fail", structuredOutput: { status: "failed", summary: "Selection failed" } },
    { id: "partial", structuredOutput: { status: "partial", summary: "Only local checks completed" } },
    { id: "reject", structuredOutput: { status: "rejected" }, acceptance: { status: "attested" } },
    { id: "change", agent: "reviewer", structuredOutput: { status: "changes_required", summary: "Adjust the diagnostic" } },
    { id: "pass", agent: "tester", structuredOutput: { status: "passed", summary: "Diagnostic repair only" }, acceptance: { status: "rejected" } },
    { id: "missing", progressText: "STATUS: COMPLETE", acceptance: { status: "attested" }, structuredOutputPath: "/untrusted/report.json" },
    { id: "queued", execution: { status: "queued" } },
    { id: "running", execution: { status: "running" }, finalOutput: "VERDICT: PASS" },
    { id: "paused", execution: { status: "paused" }, structuredOutput: { status: "complete" } },
    { id: "stopped", execution: { status: "stopped" } },
  ];
  const children = cases.map(c => ({ ...source, ...c, label: c.id, exitCode: 0 }));
  const data = await readAsyncProgress(manager({ mode: "single", runId: "coord", results: [{
    agent: "feature-coordinator", sessionName: "Feature", exitCode: 0, structuredOutput: { status: "failed" }, acceptance: { status: "rejected" }, children,
  }] }), new Map());
  const report = activityRows(data!.view);
  assert.deepEqual([report.features, report.steps, report.done], [1, 10, 6]);
  assert.deepEqual(data!.watches, []);
  assert.deepEqual(report.rows, [
    " 󰒍 Feature · acceptance: rejected",
    " ├─ 󰢻 fail · Selection failed · model · high · 2 turns · 5.9k token · 1m0s",
    " ├─ 󰢻 partial · Only local checks completed · model · high · 2 turns · 5.9k token · 1m0s",
    " ├─ 󰢻 reject · odrzucono · model · high · 2 turns · 5.9k token · 1m0s",
    "󰝶 ├─ 󰛐 change · Adjust the diagnostic · model · high · 2 turns · 5.9k token · 1m0s",
    " ├─ 󰂕 pass · Diagnostic repair only · model · high · 2 turns · 5.9k token · 1m0s · acceptance: rejected",
    "? ├─ 󰢻 missing · wynik nieodnotowany · model · high · 2 turns · 5.9k token · 1m0s",
    " ├─ 󰢻 queued · model · high · 2 turns · 5.9k token · 1m0s",
    " ├─ 󰢻 running · model · high · 2 turns · 5.9k token · 1m0s",
    " ├─ 󰢻 paused · model · high · 2 turns · 5.9k token · 1m0s",
    "? └─ 󰢻 stopped · wynik nieodnotowany · model · high · 2 turns · 5.9k token · 1m0s",
  ]);
});

test("explicit final verdicts preserve scope; unrelated checks and unfinished reports do not become outcomes", async () => {
  const cases = [
    ["inline", { finalOutput: "**STATUS: PARTIAL — candidate excluded.** Other checks passed." }, "", "candidate excluded."],
    ["mixed", { finalOutput: "## Result\n\n**Diagnostic checks: PASSED. Candidate qualification: FAILED** — expected rejection." }, "", "Diagnostic checks: PASSED; Candidate qualification: FAILED"],
    ["multiline", { finalOutput: "## Wynik\n\nDiagnostics: PASSED\nCandidate: REJECTED\n## Supporting tests\nValidation: FAILED" }, "", "Diagnostics: PASSED; Candidate: REJECTED"],
    ["scoped review", { finalOutput: "## Verdict: PASS — diagnostic repair only\n\nThe candidate still failed qualification." }, "", "diagnostic repair only"],
    ["review", { finalOutput: "Saved evidence.\n\n**NEEDS CHANGES:** redo calibration" }, "󰝶", "redo calibration"],
    ["formatted verdict", { finalOutput: "Notes.\n**Verdict:** `NEEDS CHANGES` — refine evidence" }, "󰝶", "refine evidence"],
    ["prose", { finalOutput: "Tests mention PASS, the candidate should FAIL.\n## Checks\nDiagnostic tests: PASSED" }, "?", "wynik nieodnotowany"],
    ["fence", { finalOutput: "```md\n**VERDICT:** APPROVED\n```" }, "?", "wynik nieodnotowany"],
    ["crossing a fence", { finalOutput: "## Verdict:\n```md\nexample\n```\nAPPROVED" }, "?", "wynik nieodnotowany"],
    ["unfinished", { finalOutput: "VERDICT: PASS", outputPartial: true }, "?", "wynik nieodnotowany"],
  ] as const;
  const children = cases.map(([label, output], i) => ({ id: `step-${i}`, label, ...source, ...output }));
  const data = await readAsyncProgress(manager({ mode: "single", runId: "coord", results: [{ agent: "coordinator", exitCode: 0, children }] }), new Map());
  const { rows, done } = activityRows(data!.view);
  assert.equal(done, cases.length);
  for (const [index, [label, , mark, description]] of cases.entries()) {
    assert.ok(rows[index + 1].startsWith(`${mark} ${index < cases.length - 1 ? "├─" : "└─"} 󰢻 ${label} · ${description} · model`), rows[index + 1]);
  }
});

test("foreground initial exit0 never completes running, interrupted, detached or unknown partial results", async () => {
  for (const [extra, expected] of [
    [{ progress: { status: "running", durationMs: 1200 } }, "running"],
    [{ interrupted: true, progress: { status: "completed" } }, "unknown"],
    [{ detached: true, exitCode: -2 }, "unknown"],
    [{}, "unknown"],
    [{ timedOut: true }, "failed"],
    [{ stopped: true }, "stopped"],
  ] as const) {
    const m = manager();
    const data = await readAsyncProgress(m, new Map([["launch", { mode: "single", activityPartial: true, results: [{ index: 0, agent: "worker", exitCode: 0, ...extra }] }]]));
    assert.equal(data!.view.unassigned[0].status, expected);
    assert.equal(activityRows(data!.view).done, 0);
    if (expected === "running") assert.equal(data!.view.unassigned[0].durationMs, 1200);
  }
});

test("foreground keyed results and workflow roster without run IDs remain one stage", async () => {
  const data = await readAsyncProgress(manager({ mode: "workflow", results: [{ index: 0, workflowKey: "work", agent: "worker", exitCode: 0, progressSummary: { durationMs: 7000 } }],
    workflowChildren: { workflowState: "completed", children: [{ childId: "work", agent: "worker", state: "completed" }] } }), new Map());
  assert.equal(activityRows(data!.view).steps, 1);
  assert.equal(data!.view.unassigned[0].children[0].durationMs, 7000);
});

test("grouped saved custom_message notifications rebuild both runs", async () => {
  const m = manager();
  m.getBranch().push({ type: "custom_message", id: "notice", customType: "subagent-notify", details: { runs: [
    { runId: "worker-1", agent: "worker", status: "completed" }, { runId: "tester-1", agent: "tester", status: "failed" },
  ] } });
  const data = await readAsyncProgress(m, new Map());
  assert.deepEqual([activityRows(data!.view).steps, activityRows(data!.view).done], [2, 1]);
});

test("workflow root, public aliases and materialized children dedup to five agents, not features inferred from F1", async () => {
  const keys = ["f1-worker", "f1-check-a", "f1-check-b", "f2-check-a", "f2-check-b"];
  const m = manager({ mode: "workflow", runId: "root", asyncDir: "/tmp/scope/async-subagent-runs/root", workflowChildren: { children: keys.map((k, i) => ({ childId: k, runId: `child-${i}`, agent: "worker", state: "completed" })) } });
  const root = { runId: "root", sessionId: "/session.jsonl", mode: "workflow", state: "complete", steps: keys.map((k, i) => ({ ...source, label: k, workflowKey: k, runId: `child-${i}`, async: true })) };
  const files = new Map<string, any>([["root", root], ...keys.map((k, i): [string, any] => [`child-${i}`, { runId: `child-${i}`, parentWorkflowRunId: "root", mode: "single", steps: [{ ...source, label: k, acceptance: { status: i ? "not-required" : "rejected" } }] }])]);
  const snapshot = { version: 1, kind: "pi-subagents.async-status-snapshot", runs: [{ id: "root", kind: "workflow", children: keys.map(k => ({ id: k, kind: "step", label: k, agent: "worker", state: "complete" })) }] };
  const data = await readAsyncProgress(m, new Map(), snapshot, async dir => files.get(basename(dir)));
  assert.ok(data); const report = activityRows(data.view);
  assert.deepEqual([report.steps, report.done, report.features, report.rows.length], [5, 5, 0, 5]);
  assert.match(report.rows[0], /5.9k token · 1m0s · acceptance: rejected/);
  assert.equal(data.watches.length, 6);
  const missing = await readAsyncProgress(m, new Map(), snapshot, async () => undefined);
  assert.deepEqual([activityRows(missing!.view).steps, activityRows(missing!.view).done], [5, 5]);
  assert.equal(missing!.view.incomplete, true);
});

test("owned coordinator snapshot discovers only explicitly identified nested run under anchored nested root", async () => {
  const m = manager({ mode: "single", runId: "coord", asyncDir: "/tmp/scope/async-subagent-runs/coord" });
  const snapshot = { kind: "pi-subagents.async-status-snapshot", version: 1, runs: [{ id: "coord", kind: "subagent", state: "running", children: [
    { id: "step:0", kind: "step", agent: "coordinator", state: "running", label: "Feature", children: [{ id: "nested", kind: "subagent", children: [{ id: "step:0", kind: "step", agent: "worker", state: "complete" }] }] },
  ] }] };
  const paths: string[] = [];
  const data = await readAsyncProgress(m, new Map(), snapshot, async path => {
    paths.push(path);
    if (path.endsWith("coord")) return { runId: "coord", sessionId: "/session.jsonl", mode: "single", steps: [{ ...source, agent: "coordinator", sessionFile: "/child-session.jsonl", label: "Feature", status: "running" }] };
    return { runId: "nested", sessionId: "/child-session.jsonl", mode: "single", steps: [{ ...source, label: "Implementation" }] };
  });
  assert.ok(data); assert.deepEqual([activityRows(data.view).features, activityRows(data.view).steps], [1, 1]);
  assert.ok(paths.some(path => path.replaceAll("\\", "/") === "/tmp/scope/nested-subagent-runs/coord/nested"));
  assert.match(activityRows(data.view).rows.join("\n"), /├─|└─/);
});

test("foreign snapshots do not enter a branch; absent/foreign/corrupt artifacts never become success", async () => {
  assert.equal(await readAsyncProgress(manager(), new Map(), { kind: "pi-subagents.async-status-snapshot", version: 1, runs: [{ id: "foreign", kind: "step", agent: "worker", state: "complete" }] }), undefined);
  const m = manager({ runId: "run", asyncDir: "/scope/run" });
  const data = await readAsyncProgress(m, new Map(), undefined, async () => ({ runId: "run", sessionId: "other", steps: [{ ...source }] }));
  assert.equal(data?.view.incomplete, true); assert.equal(activityRows(data!.view).done, 0);
  const unavailable = await readAsyncProgress(m, new Map(), undefined, async () => { throw new Error("private path"); });
  assert.equal(unavailable?.view.incomplete, true); assert.doesNotMatch(JSON.stringify(unavailable), /private path/);
});

test("bounded real artifact reads reject symlinks, oversized JSON and mismatched identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "clear-async-test-"));
  try {
    const dir = join(root, "run"); await mkdir(dir);
    const m = manager({ runId: "run", asyncDir: dir, mode: "single" });
    await writeFile(join(dir, "status.json"), JSON.stringify({ runId: "run", sessionId: "/session.jsonl", mode: "single", steps: [source] }));
    const data = await readAsyncProgress(m, new Map()); assert.equal(activityRows(data!.view).steps, 1); assert.equal(data?.view.incomplete, false);
    await writeFile(join(dir, "status.json"), " ".repeat(2 * 1024 * 1024 + 1));
    assert.equal((await readAsyncProgress(m, new Map()))?.view.incomplete, true);
    await writeFile(join(dir, "status.json"), "{broken");
    assert.equal((await readAsyncProgress(m, new Map()))?.view.incomplete, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function api() {
  const bus = new EventEmitter(), hooks = new Map<string, Function>();
  const pi: any = { events: { on(name: string, fn: Function) { bus.on(name, fn as any); return () => bus.off(name, fn as any); }, emit: (name: string, value: any) => bus.emit(name, value) }, on: (name: string, fn: Function) => hooks.set(name, fn) };
  return { pi, bus, hooks };
}

test("artifact ancestors may be symlinks, but the final run directory may not", async () => {
  const root = await mkdtemp(join(tmpdir(), "clear-async-links-"));
  try {
    const real = join(root, "real"), alias = join(root, "alias");
    await mkdir(join(real, "run"), { recursive: true });
    await symlink(real, alias, process.platform === "win32" ? "junction" : "dir");
    await writeFile(join(real, "run", "status.json"), JSON.stringify({ runId: "run", sessionId: "/session.jsonl", mode: "single", steps: [source] }));
    const data = await readAsyncProgress(manager({ runId: "run", mode: "single", asyncDir: join(alias, "run") }), new Map());
    assert.equal(data!.view.incomplete, false); assert.equal(activityRows(data!.view).done, 1);
    await mkdir(join(real, "actual"));
    await symlink(join(real, "actual"), join(root, "run"), process.platform === "win32" ? "junction" : "dir");
    await writeFile(join(real, "actual", "status.json"), JSON.stringify({ runId: "run", sessionId: "/session.jsonl", mode: "single", steps: [source] }));
    const rejected = await readAsyncProgress(manager({ runId: "run", asyncDir: join(root, "run") }), new Map());
    assert.equal(rejected!.view.incomplete, true); assert.equal(activityRows(rejected!.view).done, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("observer RPC subscribes before snapshot, refreshes on events and cleans pending replies on stop", async () => {
  const { pi, bus, hooks } = api();
  let changes = 0, reads = 0;
  const requests: string[] = [];
  bus.on("subagents:rpc:v1:request", q => {
    requests.push(q.method);
    bus.emit(`subagents:rpc:v1:reply:${q.requestId}`, { version: 1, requestId: q.requestId, success: true, data: q.method === "ping" ? { version: 1, capabilities: { status: true } } : { asyncSnapshot: { kind: "pi-subagents.async-status-snapshot", version: 1, runs: [] } } });
    if (q.method === "status") reads++;
  });
  const source = createAsyncProgress(pi, () => changes++);
  const m = manager({ mode: "single", results: [{ agent: "worker", exitCode: 0 }] });
  source.start(m);
  assert.equal(bus.listenerCount("subagent:jobs-changed"), 1);
  await source.read(m); assert.deepEqual(requests, ["ping", "status"]);
  await source.read(m); assert.equal(reads, 1);
  bus.emit("subagent:jobs-changed", { version: 1 }); await source.read(m); assert.equal(reads, 2);
  hooks.get("tool_execution_update")!({ toolName: "subagent", toolCallId: "launch", partialResult: { details: { mode: "single", results: [{ agent: "worker", status: "running", index: 0 }] } } }, { sessionManager: m });
  assert.ok(changes >= 2);
  source.stop(); assert.equal(bus.listenerCount("subagent:jobs-changed"), 0);
  assert.equal(bus.eventNames().filter(x => String(x).startsWith("subagents:rpc:v1:reply:")).length, 0);
  // One-shot reads while disabled do not restart subscriptions or RPC.
  await source.read(m); assert.equal(reads, 2);
});

test("session replacement cancels an outstanding RPC and ignores its late reply", async () => {
  const { pi, bus } = api(); let last: any;
  bus.on("subagents:rpc:v1:request", q => { last = q; });
  const source = createAsyncProgress(pi, () => {}), first = manager(), second = manager();
  source.start(first); const pending = source.read(first);
  assert.equal(last.method, "ping");
  source.start(second);
  bus.emit(`subagents:rpc:v1:reply:${last.requestId}`, { version: 1, requestId: last.requestId, success: true, data: { version: 1, capabilities: { status: true } } });
  assert.equal(await pending, undefined);
  source.stop();
});
