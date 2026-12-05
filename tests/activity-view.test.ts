import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { activityComponent, activityRows, activityState, renderActivity } from "../activity-view.ts";
import { defaultActivityIcons, parseSettings } from "../config.ts";
import { frameWidth } from "../frame-layout.ts";
import { renderProgress, type ProgressRun, type ProgressView } from "../progress-view.ts";
import { renderProgressHtml } from "../progress-export.ts";

const run = (id: string, role = "worker", status = "complete", children: ProgressRun[] = []): ProgressRun =>
  ({ id, name: id, role, status, task: id, children, model: "provider/test-model", thinking: "high", turns: 2, tokens: 5900, durationMs: 60165 });
const view = (...unassigned: ProgressRun[]): ProgressView => ({ title: null, tasks: [], unassigned, activity: true });

test("activity defaults match every requested codepoint without changing legacy status icons", () => {
  const expected = { queued: 0xf10c, running: 0xf01d, complete: 0xf05d, failed: 0xf05c, partial: 0xf042, paused: 0xf28c, stopped: 0xf28e, rejected: 0xf05e, changes_required: 0xf0776 };
  const shipped = parseSettings(JSON.parse(requireFile())).progressIcons;
  for (const [key, point] of Object.entries(expected)) {
    assert.equal(defaultActivityIcons[key as keyof typeof defaultActivityIcons].codePointAt(0), point);
    assert.equal(shipped.activity[key as keyof typeof expected].codePointAt(0), point);
  }
  assert.equal(activityState("pending"), "queued"); assert.equal(activityState("completed"), "complete");
  assert.equal(activityState("invented"), "unknown");
  const custom = parseSettings({ progress: { icons: { activity: { running: "R", failed: "\x1b[31mX", changes_required: "Δ" } } } });
  assert.equal(custom.progressIcons.activity.running, "R"); assert.equal(custom.progressIcons.activity.failed, "");
  assert.equal(custom.progressIcons.status.failed, "");
  const review = { ...run("Review", "reviewer"), workOutcome: { status: "changes_required" as const } };
  assert.match(activityRows(view(run("Feature", "coordinator", "complete", [review])), custom.progressIcons).rows[1], /^Δ └─ 󰛐 Review · wymagane zmiany/);
});
import { readFileSync } from "node:fs";
const requireFile = () => readFileSync(new URL("../config.json", import.meta.url), "utf8");

test("Full and HTML preserve activity lifecycle states without changing legacy labels", () => {
  for (const status of ["paused", "stopped", "rejected"]) {
    const data = view(run("work", "worker", status));
    const expected = new RegExp(`Delivery: +${status}`);
    assert.match(renderProgress(data, 120, { details: true, portable: true }).join("\n"), expected);
    assert.match(renderProgressHtml(data), expected);
    data.activity = false;
    assert.match(renderProgress(data, 120, { details: true, portable: true }).join("\n"), /Delivery: +unknown/);
  }
});

test("flat rows have exact compact runtime; workflows and coordinators are not steps", () => {
  const wrapper = { ...run("workflow"), kind: "workflow" as const, children: [run("F1 worker 20s"), run("F1 sesja 20s", "tester", "running")] };
  const report = activityRows(view(wrapper));
  assert.equal(report.features, 0); assert.equal(report.steps, 2); assert.equal(report.done, 1);
  assert.equal(report.rows[0], " worker · F1 worker 20s · test-model · high · 2 turns · 5.9k token · 1m0s");
  const output = renderActivity(view(wrapper), 160).lines.join("\n");
  assert.match(output, /Async activity 󰁝 󰁅/); assert.match(output, /steps 2 · 1\/2 done/);
  assert.doesNotMatch(output, /features|workflow/);
});

test("coordinated trees keep hierarchy, task identity and all hidden counts", () => {
  const coord = run("Feature", "coordinator", "completed", [run("worker"), run("tester", "tester", "running"), run("reviewer", "reviewer", "pending")]);
  coord.taskId = "F1";
  const retry = run("Feature retry", "feature-coordinator", "running", [run("fix", "worker", "failed")]); retry.taskId = "F1";
  const report = activityRows(view(coord, retry), undefined, 12, 1);
  assert.deepEqual([report.features, report.steps, report.done], [1, 4, 1]);
  assert.match(report.rows.join("\n"), / 󰒍 Feature/);
  assert.match(report.rows.join("\n"), / └─ 󰂕 tester/);
  assert.doesNotMatch(report.rows.join("\n"), /worker|reviewer|fix/);
  const history = { ...coord, children: coord.children.map(child => child.id === "tester" ? { ...child, status: "completed" } : child) };
  const limited = activityRows(view(history, retry), undefined, 12, 1);
  assert.match(limited.rows.join("\n"), /\? └─ 󰢻 worker · wynik nieodnotowany/);
  assert.doesNotMatch(limited.rows.join("\n"), /tester|reviewer|fix/);
  const all = activityRows(view(coord, retry));
  assert.match(all.rows.join("\n"), /\? ├─ 󰢻 worker · wynik nieodnotowany/);
  assert.match(all.rows.join("\n"), / └─ 󰛐 reviewer/);
  assert.match(all.rows.join("\n"), / 󰒍 Feature retry/);
  const nested = activityRows(view(run("outer", "coordinator", "running", [run("inner", "coordinator", "running", [run("nested-worker")])])));
  assert.deepEqual([nested.features, nested.steps], [2, 1]);
  assert.match(nested.rows[2], /└─ 󰢻 nested-worker/);
});

test("maxTasks omits an entire coordinator subtree without relabelling its workers", () => {
  const data = view(run("feature-one", "coordinator", "running", [run("child-one")]),
    run("feature-two", "coordinator", "running", [run("child-two"), run("nested-coord", "coordinator", "running", [run("grandchild")])]));
  const report = activityRows(data, undefined, 1, 100);
  assert.deepEqual([report.features, report.steps], [3, 3]);
  assert.match(report.rows.join("\n"), /feature-one[\s\S]*child-one/);
  assert.doesNotMatch(report.rows.join("\n"), /feature-two|child-two|nested-coord|grandchild/);
  assert.match(report.rows.at(-1)!, /display limits/);
});

test("requested model mismatch is explicit and queued initialization zeros stay absent", () => {
  const r = run("work"); r.requestedModel = "provider/other-model:high";
  assert.match(activityRows(view(r)).rows[0], /test-model · requested other-model/);
  r.requestedModel = "provider/test-model:high";
  assert.doesNotMatch(activityRows(view(r)).rows[0], /requested/);
  r.status = "pending"; r.turns = 0; r.tokens = 0;
  assert.doesNotMatch(activityRows(view(r)).rows[0], /0 turns|0 token/);
});

test("flattened workflow children use visible sibling connectors and preserve provider collisions", () => {
  const a = { ...run("A"), workOutcome: { status: "partial" as const } };
  const wrapped = { ...run("wrapper"), kind: "workflow" as const, children: [a] };
  const data = view(run("Feature", "coordinator", "running", [wrapped, run("B")]));
  const rows = activityRows(data).rows;
  assert.match(rows[1], /^ ├─ 󰢻 A · wynik częściowy/); assert.match(rows[2], /^\? └─ 󰢻 B/);
  const r = run("model-change"); r.model = "provider-a/model"; r.requestedModel = "provider-b/model:high";
  assert.match(activityRows(view(r)).rows[0], /provider-a\/model · requested provider-b\/model/);
});

test("coordinated narrow and tiny-height frames retain clickable arrows and a hidden-row marker", () => {
  const children = Array.from({ length: 20 }, (_, i) => ({ ...run(`child-${i}`), workOutcome: {
    status: "changes_required" as const, explanation: "Fix\nthis\x1b]0;title\x07\x1b[2J\u202e\u2028 now: " + "界".repeat(150),
  } }));
  const data = view(run("Feature", "coordinator", "running", children));
  const fullRow = activityRows(data).rows[1];
  assert.doesNotMatch(fullRow, /[\x00-\x1f\u2028\u202e]|title/);
  assert.match(fullRow, /^󰝶 ├─ 󰢻 child-0 · Fix this now: 界+… · test-model · high · 2 turns · 5.9k token · 1m0s$/);
  assert.ok(visibleWidth(fullRow.split(" · ")[1]) <= 96);
  for (const width of [32, 60, 80]) for (const height of [3, 4, 5, 10]) {
    const component = activityComponent(() => data, () => ({ height }), () => {});
    const first = component.render(width);
    assert.match(first[0], /󰁝 󰁅/);
    if (height < 5) assert.match(first[0], /\.\.\./);
    const x = visibleWidth(first[0].split("󰁅")[0]);
    assert.deepEqual(component.handleMouse?.({ type: "click", button: "left", x, y: 0 } as any), { handled: true });
    const second = component.render(width);
    assert.notDeepEqual(first, second);
    assert.ok(second.every(l => visibleWidth(l) === frameWidth(width)));
    const up = visibleWidth(second[0].split("󰁝")[0]);
    assert.deepEqual(component.handleMouse?.({ type: "click", button: "left", x: up, y: 0 } as any), { handled: true });
    assert.deepEqual(component.render(width), first);
  }
});

test("viewport indicators stay inside frame; all rows remain reachable and offsets clamp", () => {
  const data = view(...Array.from({ length: 30 }, (_, i) => run(`item-${i}`)));
  const seen = new Set<string>();
  for (let top = 0; top < 40; top++) {
    const result = renderActivity(data, 140, { height: 7, top });
    assert.ok(result.lines.length <= 7);
    for (const match of result.lines.join("\n").matchAll(/item-\d+/g)) seen.add(match[0]);
    if (result.top > 0) assert.match(result.lines[1], /^│ \.\.\./);
    if (result.top < result.maxTop) assert.match(result.lines.at(-2)!, /^│ \.\.\./);
  }
  assert.equal(seen.size, 30);
  assert.equal(renderActivity(view(run("only")), 100, { top: 999 }).top, 0);
  assert.match(renderActivity(data, 140, { top: 999 }).lines.join("\n"), /steps 30 · 30\/30 done/);
});

test("repair 5: the 21st running stage is scrollable within the limits, with its ancestry and full counters", () => {
  const history = Array.from({ length: 20 }, (_, i) => run(`history-${i}`));
  const active = run("live-21", "tester", "running");
  for (const [data, features] of [[view(...history, active), 0], [view(
    run("coord-history", "coordinator", "completed", history),
    run("coord-live", "coordinator", "completed", [run("parent", "worker", "completed", [active])]),
  ), 2]] as const) {
    const options = { maxRuns: 20, maxTasks: 1, height: 7 };
    const initial = renderActivity(data, 140, options);
    const pages = Array.from({ length: initial.maxTop + 1 }, (_, top) => renderActivity(data, 140, { ...options, top }).lines.join("\n"));
    const all = pages.join("\n");
    assert.match(all, / .*live-21/);
    assert.match(pages.at(-1)!, /live-21/);
    assert.match(all, /display limits/);
    const report = activityRows(data, undefined, options.maxTasks, options.maxRuns);
    assert.deepEqual([report.features, report.steps, report.done], [features, 21 + Number(!!features), 20 + Number(!!features)]);
    if (features) {
      assert.match(all, /features 2 · steps 22 · 21\/22 done/);
      assert.match(all, /coord-live[^\n]*\n[^\n]*└─ .*parent[^\n]*\n[^\n]*└─ .*live-21/);
      assert.doesNotMatch(all, /coord-history|history-\d+/);
    } else {
      assert.match(all, /steps 21 · 20\/21 done/);
      assert.equal(new Set(all.match(/history-\d+/g)).size, 19);
    }
  }
});

test("actual widget mouse handler owns only primary header arrows, never editor keys", () => {
  let paints = 0;
  const data = view(...Array.from({ length: 20 }, (_, i) => run(`item-${i}`)));
  const c = activityComponent(() => data, () => ({ height: 7 }), () => paints++);
  const lines = c.render(150), x = visibleWidth(lines[0].split("󰁅")[0]);
  assert.equal(c.handleInput, undefined);
  const click: any = { type: "click", button: "left", x, y: 0 };
  assert.deepEqual(c.handleMouse?.(click), { handled: true });
  assert.equal(paints, 1); assert.match(c.render(150)[1], /\.\.\./);
  assert.equal(c.handleMouse?.({ ...click, y: 1 }), undefined);
  assert.equal(c.handleMouse?.({ ...click, button: "right" }), undefined);
  assert.equal(c.handleMouse?.({ ...click, type: "wheel", wheelDelta: 1 }), undefined);
  assert.equal(c.handleMouse?.({ ...click, x: 0 }), undefined);
});

test("untrusted text, missing runtime, acceptance mismatch, cycles and all widths/heights are safe", () => {
  const r = run("evil\x1b]0;title\x07\nمرحبا中文");
  r.model = undefined; r.thinking = undefined; r.turns = undefined; r.tokens = undefined; r.durationMs = undefined;
  r.acceptance = "rejected";
  const data = view(r);
  assert.match(activityRows(data).rows[0], /acceptance: rejected/);
  assert.doesNotMatch(activityRows(data).rows[0], /0 turns|token|undefined|\x1b/);
  for (let width = 0; width < 180; width++) for (const height of [0, 1, 2, 3, 4, 5, 10]) {
    const result = renderActivity(data, width, { height, top: 999 });
    assert.ok(result.lines.length <= height);
    for (const line of result.lines) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
  }
  r.children.push(r); assert.equal(activityRows(data).incomplete, true);
  assert.deepEqual(renderActivity(view(), 100).lines, []);
});
