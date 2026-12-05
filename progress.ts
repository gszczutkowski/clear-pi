import { watch, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { createAsyncProgress } from "./async-progress.ts";
import { activityComponent, activityScrollClick, renderActivity } from "./activity-view.ts";
import { defaultProgress, defaultProgressIcons, type ProgressIcons, type ProgressOptions } from "./config.ts";
import { createProgressReader, isProgressEntry, type ProgressChanges, type ProgressSnapshot, type ProgressWatch } from "./progress-data.ts";
import { saveProgressExport } from "./progress-export.ts";
import { prepareProgress, renderProgress, type PreparedProgress, type ProgressView } from "./progress-view.ts";

export const PROGRESS_WIDGET = "clear-pi-progress";
const FULL_REPORT_LIMITS = { maxTasks: 100, maxRuns: 100 };
const MAX_ON_DEMAND_READS = 3;
const ACTIONS = ["expand", "full", "compact", "off", "refresh", "export"] as const;
const actionList = ACTIONS.join("|");
const summaryHint = "/clear-progress expand — summary · /clear-progress full — full report";
const empty: ProgressView = { title: null, tasks: [], unassigned: [] };

type Manager = ExtensionContext["sessionManager"];
const managerIds = new WeakMap<Manager, number>();
let nextManagerId = 0;
function branchPoint(manager: Manager) {
  if (!managerIds.has(manager)) managerIds.set(manager, ++nextManagerId);
  const scope = JSON.stringify([managerIds.get(manager), manager.getHeader()?.id, manager.getSessionFile()]);
  const leaf = manager.getLeafId?.() ?? null;
  return { manager, scope, leaf, key: JSON.stringify([scope, leaf]) };
}
const branchKey = (manager: Manager) => branchPoint(manager).key;

function extendsWithoutProgress(manager: Manager, from: string | null, leaf: string | null) {
  // Walk only newly appended entries. A rewind, sibling branch, or unknown path fails closed.
  for (let count = 0; leaf !== from && count < 256; count++) {
    const entry = leaf ? manager.getEntry?.(leaf) : undefined;
    if (!entry || isProgressEntry(entry)) return false;
    leaf = entry.parentId;
  }
  return leaf === from;
}

interface DashboardDependencies {
  createReader?: () => (manager: Manager, changes?: ProgressChanges) => Promise<ProgressSnapshot>;
  watch?: typeof watch;
  render?: typeof renderProgress;
}

/** Presentation only: no transcript writes, tools, model requests, or control bus. */
export function createProgressDashboard(pi: ExtensionAPI, dependencies: DashboardDependencies = {}) {
  const asyncProgress = dependencies.createReader ? undefined : createAsyncProgress(pi, () => { invalidate(); });
  const readFactory = dependencies.createReader ?? (() => {
    const legacy = createProgressReader();
    return async (manager: Manager, changes?: ProgressChanges): Promise<ProgressSnapshot> => {
      const native = await asyncProgress!.read(manager);
      return native?.view.activity ? native : legacy(manager, changes, native?.view.incomplete);
    };
  });
  const renderReport = dependencies.render ?? renderProgress;
  let context: ExtensionContext | undefined;
  let options = { ...defaultProgress };
  let icons: ProgressIcons = defaultProgressIcons;
  const reports = new WeakMap<ProgressView, PreparedProgress>();
  const prepared = (view: ProgressView) => {
    let report = reports.get(view);
    if (!report) { report = prepareProgress(view); reports.set(view, report); }
    return report;
  };
  let projection: { key: string | undefined; view: ProgressView; exportable: boolean; generation: number; covered: boolean } | undefined;
  let read: ReturnType<typeof readFactory> | undefined;
  const watchers = new Map<string, { watcher: FSWatcher; targets: ProgressWatch[] }>();
  let pending: ReturnType<typeof setTimeout> | undefined;
  let inFlight: { manager: ExtensionContext["sessionManager"]; key: string | undefined; generation: number; done: Promise<void> } | undefined;
  let generation = 0;
  let branch: ReturnType<typeof branchPoint> | undefined;
  // undefined requests a full reconciliation; a map coalesces trusted exact file events.
  let dirty: Map<string, ReadonlySet<string>> | undefined;
  let lifecycle = 0;
  let mounted = false;
  let stopped = true;
  let requestRender: (() => void) | undefined;

  const currentProjection = () => projection && context && projection.key === branchKey(context.sessionManager) ? projection : undefined;
  const currentView = () => currentProjection()?.view ?? empty;
  const reportRows = (mode: "compact" | "expand" | "full") => {
    let cache: { view: ProgressView; width: number; lines: string[] } | undefined;
    return (width: number) => {
      const view = currentView();
      if (cache?.view === view && cache.width === width) return cache.lines;
      const limits = mode === "full" ? FULL_REPORT_LIMITS : options;
      const lines = view.activity && mode !== "full" ? renderActivity(view, width, { ...limits, icons, height: mode === "compact" ? 10 : 1000 }).lines :
        renderReport(view, width, { ...limits, details: mode === "full", compact: mode === "compact", icons, prepared: prepared(view) });
      if (mode === "compact" && lines.length) lines.push(truncateToWidth(summaryHint, width, ""));
      cache = { view, width, lines };
      return lines;
    };
  };
  const closeWatch = (directory: string) => {
    const entry = watchers.get(directory);
    watchers.delete(directory);
    entry?.watcher.close();
  };
  const clearWatchers = () => { for (const directory of watchers.keys()) closeWatch(directory); };
  const clearPending = () => { if (pending) clearTimeout(pending); pending = undefined; };
  const paint = () => {
    const ctx = context;
    if (!ctx || ctx.mode !== "tui" || typeof ctx.ui.setWidget !== "function") return;
    const view = currentView();
    // Only observed runs produce a summary; explicit expand cannot reveal a Solo panel.
    const visible = options.enabled && (view.unassigned.length > 0 || view.tasks.some(task => task.runs.length > 0));
    if (!visible) {
      if (mounted) ctx.ui.setWidget(PROGRESS_WIDGET, undefined);
      mounted = false;
      return;
    }
    // Replace herdr's plan summary, but leave the explicitly opened history tree alone.
    ctx.ui.setWidget("subagent-plan", undefined);
    if (mounted) return;
    ctx.ui.setWidget(PROGRESS_WIDGET, (tui, theme) => {
      const rows = reportRows("compact");
      const activity = activityComponent(currentView, () => ({ ...options, icons,
        height: Math.max(4, Math.min(10, Math.floor((tui.terminal?.rows ?? 40) * 0.3))) }), () => tui.requestRender());
      return {
        render: (width: number) => (currentView().activity ? activity.render(width) : rows(width)).map(line => theme.fg("muted", line)),
        handleMouse: event => currentView().activity ? activity.handleMouse?.(event) : undefined,
        invalidate() { activity.invalidate(); },
      };
    });
    mounted = true;
  };
  const schedule = () => {
    if (stopped || pending || !options.enabled) return;
    pending = setTimeout(() => {
      pending = undefined;
      if (!inFlight) void refresh(); // An active read schedules a follow-up if invalidated.
    }, 80);
    pending.unref();
  };
  const invalidate = (file?: { directory: string; name: string } | "artifact") => {
    if (!file) dirty = undefined;
    else if (file !== "artifact" && dirty) {
      const names = new Set([...(dirty.get(file.directory) ?? []), file.name]);
      if (names.size > 256) dirty = undefined;
      else dirty.set(file.directory, names);
    }
    generation++;
    schedule();
  };
  const syncBranch = (manager: Manager, force = false) => {
    const next = branchPoint(manager);
    const previous = branch;
    branch = next;
    if (!previous) return;
    if (!force && previous.manager === manager && previous.scope === next.scope) {
      if (previous.leaf === next.leaf) return;
      if (next.scope && extendsWithoutProgress(manager, previous.leaf, next.leaf)) {
        if (projection && projection.key === previous.key) projection.key = next.key;
        if (inFlight?.manager === manager && inFlight.key === previous.key) inFlight.key = next.key;
        return;
      }
    }
    invalidate();
  };
  const observe = (targets: ProgressWatch[]) => {
    const desired = new Map<string, ProgressWatch[]>();
    let covered = targets.length > 0;
    for (const target of targets) {
      const { directory } = target;
      if (!desired.has(directory)) {
        if (desired.size >= 32) { covered = false; continue; }
        desired.set(directory, []);
      }
      desired.get(directory)!.push(target);
    }
    for (const directory of watchers.keys()) {
      if (!desired.has(directory)) closeWatch(directory);
    }
    const filterKey = ({ filename, artifact }: ProgressWatch) => typeof filename === "string" ? `${artifact ? "file" : "dir"}:${filename}` : filename.toString();
    let added = false;
    for (const [directory, filters] of desired) {
      const existing = watchers.get(directory);
      if (existing) {
        const previous = new Set(existing.targets.map(filterKey));
        if (filters.some(filter => !previous.has(filterKey(filter)))) added = true;
        existing.targets = filters;
        continue;
      }
      try {
        const watcher = (dependencies.watch ?? watch)(directory, (event, filename) => {
          const entry = watchers.get(directory);
          if (entry?.watcher !== watcher) return;
          const name = filename?.toString();
          // Some platforms omit filenames. Reconcile conservatively in that case.
          if (!name) { invalidate(); return; }
          const matchesName = (candidate: string) => process.platform === "win32"
            ? candidate.toLowerCase() === name.toLowerCase() : candidate === name;
          if (event === "rename" && matchesName(basename(directory))) {
            // A watcher can stay attached to the old inode after the directory is replaced.
            closeWatch(directory);
            if (projection) projection.covered = false;
            invalidate();
            return;
          }
          for (const { filename: filter, artifact } of entry.targets) {
            const matches = typeof filter === "string" ? matchesName(filter) : filter.test(name);
            if (matches) {
              // Manifest/profile reads are always fresh; ancestor changes need full discovery.
              invalidate(typeof filter !== "string" ? { directory, name } : artifact ? "artifact" : undefined);
              break;
            }
          }
        });
        const lost = () => {
          if (watchers.get(directory)?.watcher !== watcher) return;
          watchers.delete(directory);
          if (projection) projection.covered = false;
          invalidate();
        };
        watcher.on("close", lost);
        watcher.on("error", () => { lost(); watcher.close(); });
        watchers.set(directory, { watcher, targets: filters });
        added = true;
      } catch { covered = false; }
    }
    // Catch writes between discovery and installing a new watch or filter.
    if (added) invalidate();
    return covered;
  };
  const refresh = (oneShot = false, forceFull = false) => {
    const reader = read;
    if (stopped || !context || (!options.enabled && !oneShot) || !reader) { paint(); return Promise.resolve(); }
    const manager = context.sessionManager;
    syncBranch(manager);
    clearPending();
    const job = { manager, key: branch!.key, generation, done: Promise.resolve() };
    const changes = !forceFull && options.enabled && currentProjection()?.covered && dirty ? new Map(dirty) : undefined;
    inFlight = job;
    const current = () => {
      if (inFlight !== job || context?.sessionManager !== manager) return false;
      syncBranch(manager);
      return branch!.key === job.key;
    };
    job.done = (async () => {
      try {
        const next = await reader(manager, changes);
        if (!current()) return;
        const covered = options.enabled && observe(next.watches);
        projection = { key: job.key, view: next.view, exportable: !!manager.getSessionFile() && !!manager.getHeader()?.id, generation: job.generation, covered };
        if (generation === job.generation) dirty = covered ? new Map() : undefined;
      } catch {
        if (!current()) return;
        dirty = undefined;
        projection = { key: job.key, view: { ...empty, notice: "Progress data unavailable; no completion inferred.", incomplete: true },
          exportable: false, generation: job.generation, covered: false };
        clearWatchers();
      } finally {
        if (inFlight === job) {
          const active = current();
          inFlight = undefined;
          if (active) { paint(); requestRender?.(); }
          if (!active || generation !== job.generation) schedule();
        }
      }
    })();
    return job.done;
  };
  const stop = () => {
    stopped = true;
    lifecycle++;
    inFlight = undefined;
    clearPending();
    clearWatchers();
    asyncProgress?.stop();
    if (mounted) context?.ui.setWidget(PROGRESS_WIDGET, undefined);
    mounted = false;
    context = undefined;
    requestRender = undefined;
    read = undefined;
    projection = undefined;
    branch = undefined;
    dirty = undefined;
  };
  const command: Parameters<ExtensionAPI["registerCommand"]>[1] = {
    description: `Show/export plan and agent progress without model calls: ${actionList}`,
    getArgumentCompletions: prefix => ACTIONS
      .filter(value => value.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") { if (ctx.hasUI) ctx.ui.notify("Progress dashboard: TUI only", "info"); return; }
      if (stopped || !context) return;
      const arg = args.trim();
      const action = arg ? ACTIONS.find(candidate => candidate === arg) : "expand";
      if (!action) {
        ctx.ui.notify(`Usage: /clear-progress [${actionList}]`, "warning"); return;
      }
      syncBranch(ctx.sessionManager);
      if (action === "export") {
        const manager = ctx.sessionManager;
        const key = branchKey(manager);
        const current = () => !stopped && context?.sessionManager === manager && branchKey(manager) === key;
        const stale = () => ctx.ui.notify("Progress snapshot is not current. Run /clear-progress refresh before exporting.", "warning");
        try {
          const id = manager.getHeader()?.id;
          if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Unavailable session identity");
          if (!key || !projection?.exportable || projection.key !== key || !current()) { stale(); return; }
          const directory = join(manager.getSessionDir(), "artifacts", id, "clear-progress");
          // Export only the already projected snapshot, without reading history again.
          const { view } = projection;
          const file = await saveProgressExport(view, directory, { ...options, prepared: prepared(view) }, current);
          if (file && current()) ctx.ui.notify(`Progress exported: ${file}`, "info");
          else if (!file && !stopped && context?.sessionManager === manager) stale();
        } catch {
          if (current()) ctx.ui.notify("Progress export failed: cannot write the report to session artifacts.", "error");
        }
        return;
      }
      context = ctx;
      if (action === "off") {
        options.enabled = false;
        clearPending();
        lifecycle++;
        inFlight = undefined;
        clearWatchers();
        asyncProgress?.stop();
        dirty = undefined;
        if (projection) projection.covered = false;
        paint();
        requestRender?.();
        return;
      }
      if (action === "compact" || action === "refresh") {
        if (!options.enabled) asyncProgress?.start(ctx.sessionManager);
        options.enabled = true;
        asyncProgress?.invalidate();
        read ??= readFactory();
        await refresh(false, true);
        return;
      }
      if (typeof ctx.ui.custom === "function") {
        const manager = ctx.sessionManager;
        const key = branchKey(manager);
        const started = lifecycle;
        const current = () => lifecycle === started && context?.sessionManager === manager && branchKey(manager) === key;
        let snapshot = currentProjection();
        // A same-leaf projection is reusable only while its watch coverage is intact and clean.
        if (!options.enabled || !snapshot?.covered || snapshot.generation !== generation) {
          const previous = snapshot;
          // Without full coverage, a read already underway may have missed an unobserved write.
          const earlier = options.enabled && snapshot?.covered ? undefined : inFlight;
          for (let attempt = 0; attempt < MAX_ON_DEMAND_READS; attempt++) {
            read ??= readFactory();
            const job = inFlight;
            if (job && job !== earlier && job.manager === manager && job.key === key && job.generation === generation) await job.done;
            else await refresh(!options.enabled);
            if (!current()) return;
            snapshot = currentProjection();
            if (snapshot && snapshot !== previous && snapshot.generation === generation) break;
          }
          if (!snapshot || snapshot === previous || snapshot.generation !== generation) {
            ctx.ui.notify("Progress is still changing. Try the command again in a moment.", "info");
            return;
          }
        }
        if (action === "expand" && prepared(snapshot.view).mode === "Solo") return;
        await ctx.ui.custom<void>((tui, theme, keys, done) => {
          const rows = reportRows(action);
          let top = 0;
          let page = 1;
          let total = 0;
          let header = "";
          return {
            invalidate() {},
            render(width: number) {
              if (action === "expand" && currentView().activity) {
                page = Math.max(3, Math.floor(tui.terminal.rows * 0.7) - 1);
                const result = renderActivity(currentView(), width, { ...options, icons, height: page, top });
                top = result.top; total = result.maxTop + page; header = result.lines[0] ?? "";
                return [...result.lines.map(line => theme.fg("muted", line)),
                  theme.fg("dim", truncateToWidth("Esc close · ↑↓ PgUp/PgDn Home/End", width, ""))];
              }
              const lines = rows(width);
              total = lines.length;
              page = Math.max(0, Math.floor(tui.terminal.rows * 0.7) - 1);
              top = Math.min(top, Math.max(0, total - page));
              return [...lines.slice(top, top + page).map(line => theme.fg("muted", line)),
                theme.fg("dim", truncateToWidth(`Esc close · ${page && total ? top + 1 : 0}–${Math.min(top + page, total)}/${total} · ↑↓ PgUp/PgDn Home/End`, width, ""))];
            },
            handleInput(data: string) {
              if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm")) { done(); return; }
              if (keys.matches(data, "tui.select.up")) top--;
              else if (keys.matches(data, "tui.select.down")) top++;
              else if (matchesKey(data, "pageUp")) top -= page;
              else if (matchesKey(data, "pageDown")) top += page;
              else if (matchesKey(data, "home")) top = 0;
              else if (matchesKey(data, "end")) top = total;
              else return;
              top = Math.max(0, Math.min(top, Math.max(0, total - page)));
              tui.requestRender();
            },
            handleMouse(event: TuiMouseEvent) {
              const delta = action === "expand" && currentView().activity ? activityScrollClick(header, event) : 0;
              if (!delta && event.type !== "wheel") return;
              top = Math.max(0, Math.min(top + (delta || Math.sign(event.wheelDelta ?? 0) * 3), Math.max(0, total - page)));
              tui.requestRender();
              return { handled: true };
            },
          };
        }, { overlay: true, overlayOptions: { width: "95%" } });
      }
    },
  };
  pi.registerCommand("clear-progress", command);
  return {
    start(ctx: ExtensionContext, settings: ProgressOptions, render: () => void, palette: ProgressIcons = defaultProgressIcons) {
      stop();
      if (ctx.mode !== "tui" || typeof ctx.ui.setWidget !== "function") return;
      context = ctx;
      options = { ...settings };
      icons = palette;
      requestRender = render;
      stopped = false;
      if (options.enabled) { asyncProgress?.start(ctx.sessionManager); read = readFactory(); }
      return refresh();
    },
    update(ctx: ExtensionContext, force = false) { if (!stopped) { context = ctx; syncBranch(ctx.sessionManager, force); } },
    stop,
  };
}
