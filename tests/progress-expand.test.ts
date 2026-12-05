import assert from "node:assert/strict";
import test from "node:test";
import { renderProgress, type ProgressRun, type ProgressView } from "../progress-view.ts";

const run = (name: string, role = "coordinator", children: ProgressRun[] = []): ProgressRun => ({
  id: name, name, role, task: name, status: "RESULT REPORTED", summary: `${name} report`, children,
});
const coordinated = (count: number): ProgressView => ({
  title: "Plan", unassigned: [], tasks: Array.from({ length: count }, (_, i) => ({
    id: `T${i + 1}`, title: `Feature ${i + 1}`, status: "accepted",
    runs: [run(`Coordinator ${i + 1}`, "coordinator", [run(`Worker ${i + 1}`, "worker"), run(`Reviewer ${i + 1}`, "reviewer")])],
  })),
});

test("compact coordinated summary hides the oldest tasks above the seven newest ones", () => {
  for (const count of [8, 10, 15]) {
    const view = coordinated(count);
    const lines = renderProgress(view, 120);
    const first = count === 8 ? 1 : count - 6;
    const ids = (rows: string[]) => rows.flatMap(line => line.match(/\bT\d+(?= Feature)/g) ?? []);
    const range = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => `T${start + i}`);
    assert.equal(lines.length, 10);
    assert.ok(lines[0].includes(`${count}/${count} · 󱙺 ${count * 3}`));
    assert.deepEqual(ids(lines), range(first, count));
    const limited = Math.max(0, count - 12);
    if (first > 1) assert.match(lines[1], new RegExp(`… ${first - 1 - limited} older rows hidden · expand / full`));
    else assert.doesNotMatch(lines.join("\n"), /hidden/);
    if (limited) assert.match(lines[1], /3 more \(limit\)/);
    assert.deepEqual(ids(renderProgress(view, 120, { compact: false })), range(1 + limited, count));
    assert.deepEqual(renderProgress(view, 120, { details: true }).join("\n").match(/(?<=Task )T\d+(?=:)/g), range(1, Math.min(count, 12)));
  }
});

test("compact coordinated summary keeps unassigned rows in order with only their own roles", () => {
  const view = coordinated(6);
  view.incomplete = true;
  view.unassigned = [run("Older standalone", "coordinator", [run("Scout", "scout")]),
    run("Newest standalone", "coordinator", [run("Tester", "tester")])];
  const lines = renderProgress(view, 120, { maxRuns: 1 });
  assert.equal(lines.length, 10);
  assert.match(lines[1], /Incomplete evidence/);
  assert.match(lines[2], /1 older row hidden · expand \/ full · 1 more \(limit\)/);
  assert.match(lines[3], /T2 Feature 2/);
  assert.match(lines[7], /T6 Feature 6/);
  assert.match(lines[8], /Newest standalone\s+⟦ 󰒍 󰂕 ⟧\s+· Newest standalone report/);
  assert.doesNotMatch(lines.join("\n"), /Older standalone|󰆌/);
  const expanded = renderProgress(view, 120, { compact: false, maxRuns: 1 }).join("\n");
  assert.match(expanded, /Newest standalone\s+⟦ 󰒍 󰂕 ⟧/);
  assert.doesNotMatch(expanded, /Older standalone|󰆌/);
});

test("compact Agents summary keeps whole rows across the task and unassigned boundary", () => {
  const view: ProgressView = {
    title: "Plan",
    tasks: Array.from({ length: 15 }, (_, i) => ({ id: `T${i + 1}`, title: "Feature", status: "accepted",
      runs: [{ ...run(`Operation ${i + 1}`, "worker"), model: `model-${i + 1}` }],
    })),
    unassigned: [{ ...run("Standalone", "worker"), model: "standalone-model" }],
  };
  const lines = renderProgress(view, 120);
  assert.equal(lines.length, 10);
  assert.match(lines[2], /10 older rows hidden · expand \/ full · 3 more \(limit\)/);
  for (const [i, name, model] of [[3, /Operation 14/, /model-14/], [5, /Operation 15/, /model-15/],
    [7, /Standalone/, /standalone-model/]] as const) {
    assert.match(lines[i], name);
    assert.match(lines[i + 1], model);
  }
  assert.doesNotMatch(lines.join("\n"), /Operation 13\b/);
});

test("compact Agents rows are a suffix of expand under both configured limits", () => {
  const view = coordinated(2);
  for (const [i, task] of view.tasks.entries()) {
    task.runs = Array.from({ length: 5 }, (_, j) => run(`Run ${i + 1}-${j + 1}`, "worker"));
  }
  const ids = (lines: string[]) => lines.flatMap(line => line.match(/Run \d-\d(?= ·)/g) ?? []);
  const limits = { maxTasks: 1, maxRuns: 4 };
  const compact = renderProgress(view, 120, limits);
  const expanded = renderProgress(view, 120, { ...limits, compact: false });
  assert.deepEqual(ids(compact), ["Run 2-3", "Run 2-4", "Run 2-5"]);
  assert.deepEqual(ids(expanded), ["Run 2-2", ...ids(compact)]);
  assert.match(compact.join("\n"), /1 older row hidden · expand \/ full · 6 more \(limit\)/);
  assert.match(expanded.join("\n"), /6 rows hidden \(limit\)/);
});

for (const mode of ["Solo", "Agents", "Coordinated"]) {
  test(`expand reveals omitted ${mode} summary rows without detailed cards`, () => {
    const view: ProgressView = { title: "Plan", unassigned: [], tasks: Array.from({ length: 12 }, (_, i) => ({
      id: `T${i + 1}`, title: `Feature ${i + 1}`, status: "pending",
      runs: mode === "Solo" ? [] : [{ id: `run-${i}`, name: `Operation ${i + 1}`, task: "Task", status: "SAVED",
        role: mode === "Agents" ? "worker" : "coordinator", summary: "Feedback", children: [] }],
    })) };
    const compact = renderProgress(view, 160, { compact: true, details: false }).join("\n");
    const expanded = renderProgress(view, 160, { compact: false, details: false }).join("\n");
    if (mode === "Solo") { assert.equal(compact, ""); assert.equal(expanded, ""); return; }
    assert.match(compact, /hidden/);
    assert.doesNotMatch(expanded, /hidden|Result:|╭─ Task/);
    assert.match(expanded, /T12|Operation 12/);
    assert.ok(expanded.split("\n").length > compact.split("\n").length);
  });
}
