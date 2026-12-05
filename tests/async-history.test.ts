import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readAsyncProgress } from "../async-progress.ts";
import { createAsyncHistory } from "../async-history.ts";
import { activityRows } from "../activity-view.ts";
import type { ProgressWatch } from "../progress-data.ts";

const assistant = (call: string, args: object) => ({ role: "assistant", content: [{ type: "toolCall", name: "subagent", id: call, arguments: args }] });
const result = (call: string, details: object) => ({ role: "toolResult", toolName: "subagent", toolCallId: call, details });
const native = (message: object) => ({ type: "message", message });
const record = (runId: string, message: object, childIndex = 0) => ({ version: 1, recordType: "message", runId, childIndex, message });
const jsonl = (entries: object[]) => entries.map(e => JSON.stringify(e)).join("\n") + "\n";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "clear-async-history-"));
  const sessions = join(root, "sessions"), runs = join(root, "async-subagent-runs");
  await mkdir(join(sessions, "subagent-artifacts"), { recursive: true });
  const current = join(sessions, "current.jsonl"), canonical = join(sessions, "old-session", "session.jsonl");
  await mkdir(dirname(canonical));
  const branch: any[] = [];
  const manager: any = { getSessionFile: () => current, getHeader: () => ({ id: "current" }), getBranch: () => branch };
  const receipt = (id: string) => ({ mode: "single", runId: id, asyncDir: join(runs, id), results: [] });
  async function status(id: string, owner: string, step: object) {
    await mkdir(join(runs, id), { recursive: true });
    await writeFile(join(runs, id, "status.json"), JSON.stringify({ runId: id, sessionId: owner, mode: "single", state: "complete", steps: [step] }));
  }
  async function transcript(id: string, messages: object[], agent = "feature-coordinator") {
    const path = join(sessions, "subagent-artifacts", `${id}_${agent}_transcript.jsonl`);
    await writeFile(path, jsonl(messages.map(m => record(id, m))));
    return path;
  }
  async function coordinator(id: string, messages: object[]) {
    branch.push(native(assistant(`launch-${id}`, { action: "resume", id: "old" })), native(result(`launch-${id}`, receipt(id))));
    const transcriptPath = await transcript(id, messages);
    const step = { agent: "feature-coordinator", status: "complete", acceptance: { status: "rejected" }, sessionFile: canonical, transcriptPath };
    await status(id, current, step);
    return step;
  }
  return { root, sessions, runs, canonical, current, branch, manager, receipt, status, transcript, coordinator,
    save: (messages: object[]) => writeFile(canonical, jsonl([{ type: "session", id: "canonical" }, ...messages.map(native)])),
    close: () => rm(root, { recursive: true, force: true }) };
}

test("revived coordinators recover only their own launches, statuses and acceptance from a shared old session", async () => {
  const f = await fixture();
  try {
    const first = assistant("work", { agent: "worker" }), second = assistant("repair", { action: "resume", id: "worker1" });
    const review = assistant("review", { agent: "reviewer" }), query = assistant("query", { action: "status", id: "foreign" });
    await f.coordinator("coord1", [first, query]);
    await f.coordinator("coord2", [second, review]);
    const final = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
    const structured = (status: string) => ({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "structured_output", id: "submit",
      arguments: { value: { status, summary: "Saved domain result" }, acceptanceReport: { status: "complete" } },
    }] });
    const validation = (isError: boolean) => ({ role: "toolResult", toolName: "structured_output", toolCallId: "submit", isError });
    await f.status("worker1", f.canonical, { agent: "worker", status: "complete", acceptance: { status: "attested" }, model: "provider/worker",
      sessionFile: f.canonical, transcriptPath: await f.transcript("worker1", [final("**STATUS: PARTIAL — candidate excluded.** Other checks passed.")], "worker") });
    await f.status("worker2", f.canonical, { agent: "worker", status: "complete", acceptance: { status: "attested" },
      sessionFile: f.canonical, transcriptPath: await f.transcript("worker2", [structured("failed"), validation(false)], "worker") });
    await f.status("reviewer", f.canonical, { agent: "reviewer", status: "complete", acceptance: { status: "rejected" },
      sessionFile: f.canonical, transcriptPath: await f.transcript("reviewer", [structured("complete"), validation(true)], "reviewer") });
    await f.save([
      assistant("historic", { agent: "tester" }), result("historic", f.receipt("unrelated")),
      first, result("work", f.receipt("worker1")), query, result("query", f.receipt("foreign")),
      second, result("repair", f.receipt("worker2")), review, result("review", f.receipt("reviewer")),
    ]);
    const snapshot = { version: 1, kind: "pi-subagents.async-status-snapshot", runs: [{ id: "coord1", kind: "subagent", children: [
      { id: "step:0", kind: "step", agent: "feature-coordinator", state: "complete", children: [{ id: "worker1", kind: "subagent", children: [
        { id: "step:0", kind: "step", agent: "worker", state: "complete" },
      ] }] },
    ] }] };
    const data = await readAsyncProgress(f.manager, new Map(), snapshot);
    assert.deepEqual(data!.view.unassigned.map(r => [r.id, r.children.map(c => c.id)]), [["coord1", ["worker1"]], ["coord2", ["worker2", "reviewer"]]]);
    const report = activityRows(data!.view);
    assert.deepEqual([report.features, report.steps, report.done], [2, 3, 3]);
    assert.match(report.rows[0], /^ 󰒍 coord1 · acceptance: rejected$/);
    assert.match(report.rows[1], /^ └─ 󰢻 worker1 · candidate excluded\. · worker$/);
    assert.match(report.rows[3], /^ ├─ 󰢻 worker2 · Saved domain result$/);
    assert.match(report.rows[4], /^\? └─ 󰛐 reviewer · wynik nieodnotowany · acceptance: rejected$/);
    assert.equal(data!.view.incomplete, false);
    assert.equal(data!.view.unassigned[0].children[0].model, "provider/worker");
    assert.equal(data!.view.unassigned[1].children[1].acceptance, "rejected");
    assert.doesNotMatch(JSON.stringify(data!.view), /unrelated|foreign/);
    assert.ok(data!.watches.some(w => w.filename === "session.jsonl"));
    // Disk refresh alone must update a nested run without RPC or a new main-session message.
    await f.status("reviewer", f.canonical, { agent: "reviewer", status: "failed" });
    const refreshed = await readAsyncProgress(f.manager, new Map());
    assert.equal(refreshed!.view.unassigned[1].children[1].status, "failed");
  } finally { await f.close(); }
});

test("history replay recurses through explicitly launched descendants", async () => {
  const f = await fixture();
  try {
    const launch = assistant("work", { agent: "worker" }), nested = assistant("test", { agent: "tester" });
    await f.coordinator("coord", [launch]);
    const sessionFile = join(f.sessions, "worker.jsonl"), transcriptPath = join(f.sessions, "subagent-artifacts", "worker_worker_transcript.jsonl");
    await writeFile(transcriptPath, jsonl([record("worker", nested)]));
    await writeFile(sessionFile, jsonl([{ type: "session", id: "worker" }, native(nested), native(result("test", f.receipt("tester")))]));
    await f.status("worker", f.canonical, { agent: "worker", status: "complete", sessionFile, transcriptPath });
    await f.status("tester", sessionFile, { agent: "tester", status: "complete" });
    await f.save([launch, result("work", f.receipt("worker"))]);
    const data = await readAsyncProgress(f.manager, new Map());
    assert.equal(data!.view.unassigned[0].children[0].children[0].id, "tester");
    assert.equal(data!.view.incomplete, false);
  } finally { await f.close(); }
});

test("run-local workflow child indexes do not mix launches from different stages", async () => {
  const f = await fixture();
  try {
    const a = assistant("a", { agent: "worker" }), b = assistant("b", { agent: "tester" });
    const step = await f.coordinator("coord", []);
    await writeFile(step.transcriptPath, jsonl([record("coord", a, 0), record("coord", b, 1)]));
    await f.save([a, result("a", f.receipt("a")), b, result("b", f.receipt("b"))]);
    const history = createAsyncHistory(f.current, []);
    assert.deepEqual((await history("coord", step, 0)).receipts.map(r => r.call), ["a"]);
    assert.deepEqual((await history("coord", step, 1)).receipts.map(r => r.call), ["b"]);
  } finally { await f.close(); }
});

test("final report recovery uses only completed assistant text from the same run and child index", async () => {
  const f = await fixture();
  try {
    const launch = assistant("work", { agent: "worker" });
    await f.coordinator("coord", [launch]);
    const transcriptPath = join(f.sessions, "subagent-artifacts", "worker_worker_transcript.jsonl");
    const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "VERDICT: PASS" }] };
    await f.save([launch, result("work", f.receipt("worker")), answer]);
    await writeFile(transcriptPath, jsonl([record("worker", answer, 1), record("worker", { ...answer, stopReason: "aborted" })]));
    await f.status("worker", f.canonical, { agent: "worker", status: "complete", sessionFile: f.canonical, transcriptPath });
    const data = await readAsyncProgress(f.manager, new Map());
    assert.equal(data!.view.incomplete, false);
    assert.match(activityRows(data!.view).rows[1], /^\? └─ 󰢻 worker · wynik nieodnotowany$/);
    await writeFile(transcriptPath, jsonl([record("worker", answer)]));
    await f.status("worker", f.canonical, { agent: "worker", status: "complete", sessionFile: f.canonical, transcriptPath,
      structuredOutput: { status: "rejected", summary: "Candidate excluded" } });
    const refreshed = await readAsyncProgress(f.manager, new Map());
    assert.match(activityRows(refreshed!.view).rows[1], /^ └─ 󰢻 worker · Candidate excluded$/);
  } finally { await f.close(); }
});

test("invalid, missing, oversized or foreign history is incomplete, never an invented success", async () => {
  for (const kind of ["foreign-run", "missing", "malformed", "oversized", "missing-receipt", "foreign-owner", "outside", "symlink"]) {
    const f = await fixture();
    try {
      const launch = assistant("work", { agent: "worker" }), step = await f.coordinator("coord", [launch]);
      await f.save([launch, result("work", f.receipt("worker"))]);
      await f.status("worker", kind === "foreign-owner" ? "/other-session" : f.canonical, { agent: "worker", status: "complete" });
      if (kind === "foreign-run") await writeFile(step.transcriptPath, jsonl([record("foreign", launch)]));
      if (kind === "missing") await rm(step.transcriptPath);
      if (kind === "malformed") await writeFile(step.transcriptPath, "{broken\n");
      if (kind === "oversized") await writeFile(step.transcriptPath, " ".repeat(2 * 1024 * 1024 + 1));
      if (kind === "missing-receipt") await f.save([launch]);
      if (kind === "outside") {
        step.sessionFile = join(f.root, "outside.jsonl");
        await writeFile(step.sessionFile, jsonl([{ type: "session" }, native(launch), native(result("work", f.receipt("worker")))]));
        await f.status("coord", f.current, step);
      }
      if (kind === "symlink") {
        const target = join(f.sessions, "target");
        await mkdir(target);
        await writeFile(join(target, "coord_feature-coordinator_transcript.jsonl"), jsonl([record("coord", launch)]));
        await rm(step.transcriptPath); await rm(dirname(step.transcriptPath), { recursive: true });
        await symlink(target, dirname(step.transcriptPath), process.platform === "win32" ? "junction" : "dir");
      }
      const data = await readAsyncProgress(f.manager, new Map());
      assert.equal(data!.view.incomplete, true, kind);
      assert.equal(activityRows(data!.view).done, 0, kind);
    } finally { await f.close(); }
  }
});

test("read limits and non-file history retain the safe artifact reader's protections", async () => {
  const f = await fixture();
  try {
    const step = await f.coordinator("coord", [assistant("work", { agent: "worker" })]);
    const watches: ProgressWatch[] = [];
    await writeFile(step.transcriptPath, jsonl(Array.from({ length: 20001 }, () => record("coord", {}))));
    await assert.rejects(createAsyncHistory(f.current, watches)("coord", step, 0), /entry limit/);
    await rm(step.transcriptPath); await mkdir(step.transcriptPath);
    await assert.rejects(createAsyncHistory(f.current, [])("coord", step, 0), /Invalid artifact/);
  } finally { await f.close(); }
});
