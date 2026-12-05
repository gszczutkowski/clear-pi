import { stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { defaultProgressIcons, normalizeRoleKey, roleIcon, type ProgressIcons } from "./config.ts";
import { frameWidth } from "./frame-layout.ts";
import type { WorkOutcome } from "./progress-outcome.ts";
import type { ProgressRun, ProgressView } from "./progress-view.ts";

export const ACTIVITY_TITLE = "Async activity 󰁝 󰁅";
const clean = (s: string | undefined) => stripTerminalSequences((s ?? "").slice(0, 8192))
  .replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, " ").trim().toWellFormed();
const fit = (s: string, w: number) => w > 0 ? truncateToWidth(s, w, "…") : "";
const count = (n: number | undefined) => n !== undefined && Number.isFinite(n) && n >= 0;
const shortCount = (n: number) => n >= 1e6 ? `${+(n / 1e6).toFixed(1)}m` : n >= 1000 ? `${+(n / 1000).toFixed(1)}k` : `${n}`;
const duration = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}h${Math.floor(seconds % 3600 / 60)}m` : seconds >= 60 ? `${Math.floor(seconds / 60)}m${seconds % 60}s` : `${seconds}s`;
};
export const coordinatorRole = (role: string) => ["coordinator", "feature-coordinator"].includes(normalizeRoleKey(role));
export function activityState(status: string): keyof ProgressIcons["activity"] {
  switch (status.toLowerCase()) {
    case "pending": case "queued": return "queued";
    case "completed": case "complete": return "complete";
    case "running": case "failed": case "partial": case "paused": case "stopped": case "rejected": return status.toLowerCase() as keyof ProgressIcons["activity"];
    default: return "unknown";
  }
}

const workLabel = {
  complete: "wynik pozytywny", failed: "niepowodzenie", partial: "wynik częściowy", rejected: "odrzucono",
  blocked: "zablokowano", not_verified: "niezweryfikowano", changes_required: "wymagane zmiany", stopped: "zatrzymano",
} satisfies Record<WorkOutcome["status"], string>;

export function activityRows(view: ProgressView, icons: ProgressIcons = defaultProgressIcons, maxTasks = 100, maxRuns = 100) {
  type Entry = { run: ProgressRun; children: Entry[]; taskId: string; underCoordinator: boolean };
  const seen = new Set<string>(), features = new Set<string>();
  let incomplete = !!view.incomplete, steps = 0, done = 0, total = 0;
  function tree(runs: ProgressRun[], taskId?: string, depth = 0, underCoordinator = false): Entry[] {
    const result: Entry[] = [];
    for (const run of runs) {
      if (seen.has(run.id) || depth >= 24 || seen.size >= 2000) { incomplete = true; continue; }
      seen.add(run.id);
      if (run.kind === "workflow") { result.push(...tree(run.children, taskId, depth + 1, underCoordinator)); continue; }
      const assignment = run.taskId ?? taskId ?? run.id, coord = coordinatorRole(run.role);
      if (coord) features.add(assignment);
      else { steps++; if (activityState(run.status) === "complete") done++; }
      total++;
      result.push({ run, taskId: assignment, underCoordinator, children: tree(run.children, taskId, depth + 1, underCoordinator || coord) });
    }
    return result;
  }
  const roots = [...view.tasks.flatMap(task => tree(task.runs, task.id)), ...tree(view.unassigned)];
  const selected = new Set<Entry>(), selectedFeatures = new Set<string>();
  let selectedSteps = 0;
  function reserve(path: Entry[]) {
    const features = new Set<string>();
    let steps = 0;
    for (const entry of path) if (!selected.has(entry)) {
      if (!coordinatorRole(entry.run.role)) steps++;
      else if (!selectedFeatures.has(entry.taskId)) features.add(entry.taskId);
    }
    if (selectedFeatures.size + features.size > maxTasks || selectedSteps + steps > maxRuns) return false;
    for (const entry of path) selected.add(entry);
    for (const feature of features) selectedFeatures.add(feature);
    selectedSteps += steps;
    return true;
  }
  // Reserve whole paths to running work before history uses the budgets; keep display order.
  function selectRunning(entries: Entry[], parents: Entry[] = []) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i], path = [...parents, entry];
      selectRunning(entry.children, path);
      if (!coordinatorRole(entry.run.role) && activityState(entry.run.status) === "running") reserve(path);
    }
  }
  selectRunning(roots);
  function select(entries: Entry[]): Entry[] {
    return entries.flatMap(entry => reserve([entry]) ? [{ ...entry, children: select(entry.children) }] : []);
  }
  const rows: string[] = [];
  function emit(entries: Entry[], prefix = "", nested = false) {
    for (const [index, entry] of entries.entries()) {
      const { run } = entry, coord = coordinatorRole(run.role), last = index === entries.length - 1;
      const state = activityState(run.status), role = normalizeRoleKey(run.role);
      const showWork = entry.underCoordinator && !coord && state !== "queued" && state !== "running" && state !== "paused";
      const outcome = showWork ? run.workOutcome : undefined;
      const outcomeState = outcome?.status === "blocked" || outcome?.status === "not_verified" ? "partial" : outcome?.status;
      const mark = icons.activity[showWork ? outcomeState ?? "unknown" : state];
      const fields = [clean(run.name || run.task || run.id)];
      if (showWork) {
        const explanation = outcome && stripTerminalSequences(fit(clean(outcome.explanation).replace(/\s+/gu, " "), 96));
        fields.push(explanation || (outcome ? workLabel[outcome.status] : "wynik nieodnotowany"));
      }
      if (!coord) {
        const normalized = (model: string) => clean(model).replace(/:(off|minimal|low|medium|high|xhigh|max)$/, "");
        const short = (model: string) => normalized(model).split("/").at(-1)!;
        const actual = run.model && normalized(run.model), requested = run.requestedModel && normalized(run.requestedModel);
        const mismatch = requested && (!actual || (actual.includes("/") && requested.includes("/") ? actual !== requested : short(actual) !== short(requested)));
        const collision = mismatch && actual && requested && short(actual) === short(requested);
        if (actual) fields.push(collision ? actual : short(actual));
        if (mismatch) fields.push(`requested ${collision ? requested : short(requested!)}`);
        if (run.thinking) fields.push(clean(run.thinking));
        if (count(run.turns) && (state !== "queued" || run.turns! > 0)) fields.push(`${run.turns} turns`);
        if (count(run.tokens) && (state !== "queued" || run.tokens! > 0)) fields.push(`${shortCount(run.tokens!)} token`);
        if (count(run.durationMs)) fields.push(duration(run.durationMs!));
      }
      if (run.acceptance === "rejected" && (showWork || state !== "rejected")) fields.push("acceptance: rejected");
      if (run.notice) fields.push(clean(run.notice));
      const branch = nested ? prefix + (last ? "└─ " : "├─ ") : "";
      const leading = features.size ? `${branch}${roleIcon(icons.roles, role, false)} ` : `${clean(run.role)} · `;
      rows.push(`${mark}${mark ? " " : ""}${leading}${fields.join(" · ")}`);
      emit(entry.children, nested ? prefix + (last ? "   " : "│  ") : "", true);
    }
  }
  emit(select(roots));
  if (rows.length < total) rows.push("… display limits (maxTasks/maxRuns)");
  if (view.notice) rows.unshift(clean(view.notice));
  else if (incomplete) rows.unshift("Incomplete evidence; counts are lower bounds");
  return { rows, steps, done, features: features.size, incomplete };
}

export interface ActivityOptions { icons?: ProgressIcons; maxTasks?: number; maxRuns?: number; height?: number; top?: number }
export function renderActivity(view: ProgressView, width: number, options: ActivityOptions = {}) {
  width = frameWidth(width);
  const report = activityRows(view, options.icons, options.maxTasks, options.maxRuns);
  const height = Math.max(0, Math.min(1000, Math.floor(options.height ?? 10)));
  const top = Math.max(0, Math.min(Number.isFinite(options.top) ? Math.floor(options.top!) : 0, Math.max(0, report.rows.length - 1)));
  if (!width || !height || !report.rows.length) return { lines: [] as string[], top: 0, maxTop: 0 };
  const framed = width >= 12 && height >= 3;
  const bodyHeight = Math.max(1, height - (framed ? 2 : 1));
  // The final page reserves its leading marker but needs no trailing marker.
  const capacity = Math.max(1, bodyHeight - (bodyHeight >= 3 ? 1 : 0));
  const maxTop = report.rows.length <= bodyHeight ? 0 : Math.max(0, report.rows.length - capacity);
  const offset = Math.min(top, maxTop);
  const above = offset > 0 && bodyHeight >= 3;
  const available = bodyHeight - (above ? 1 : 0);
  const below = bodyHeight >= 3 && offset + available < report.rows.length;
  const body = [...(above ? ["..."] : []), ...report.rows.slice(offset, offset + Math.max(1, available - (below ? 1 : 0))), ...(below ? ["..."] : [])].slice(0, bodyHeight);
  const suffix = report.incomplete ? "+" : "";
  const stats = `${report.features ? `features ${report.features}${suffix} · ` : ""}steps ${report.steps}${suffix} · ${report.done}/${report.steps}${suffix} done`;
  const title = ACTIVITY_TITLE + (bodyHeight < 3 && maxTop ? " ..." : "");
  if (!framed) return { lines: [fit("Async activity" + (maxTop ? " ..." : ""), width), ...body.map(s => fit(s, width))].slice(0, height), top: offset, maxTop };
  const lhs = visibleWidth(title) <= width - 8 ? title : fit("󰁝 󰁅" + (maxTop ? " ..." : ""), width - 8);
  const rhs = fit(stats, Math.max(0, width - 8 - visibleWidth(lhs)));
  const head = `╭─ ${lhs} ${"─".repeat(Math.max(0, width - visibleWidth(lhs) - visibleWidth(rhs) - 8))} ${rhs} ─╮`;
  const lines = [head, ...body.map(s => { const line = fit(s, width - 4); return `│ ${line}${" ".repeat(Math.max(0, width - 4 - visibleWidth(line)))} │`; }), `╰${"─".repeat(width - 2)}╯`];
  return { lines, top: offset, maxTop };
}

export function activityScrollClick(header: string, event: TuiMouseEvent): number {
  if (event.type !== "click" || event.button !== "left" || event.y !== 0) return 0;
  for (const [glyph, delta] of [["󰁝", -1], ["󰁅", 1]] as const) {
    const index = header.indexOf(glyph);
    if (index < 0) continue;
    const x = visibleWidth(header.slice(0, index));
    if (event.x >= x && event.x < x + visibleWidth(glyph)) return delta;
  }
  return 0;
}

/** A widget owns only its header clicks; keyboard focus stays in Pi's editor. */
export function activityComponent(view: () => ProgressView, options: () => ActivityOptions, repaint: () => void): Component {
  let top = 0, maxTop = 0;
  let header = "";
  return {
    render(width) {
      const result = renderActivity(view(), width, { ...options(), top });
      top = result.top; maxTop = result.maxTop; header = result.lines[0] ?? "";
      return result.lines;
    },
    invalidate() {},
    handleMouse(event: TuiMouseEvent) {
      const delta = activityScrollClick(header, event);
      if (!delta) return;
      top = Math.max(0, Math.min(top + delta, maxTop)); repaint();
      return { handled: true };
    },
  };
}
