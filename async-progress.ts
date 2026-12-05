import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolExecutionEndEvent, ToolExecutionUpdateEvent } from "@earendil-works/pi-coding-agent";
import { safeTitle } from "./config.ts";
import { createAsyncHistory } from "./async-history.ts";
import { readProgressArtifact, type ProgressSnapshot } from "./progress-data.ts";
import { activityWorkOutcome } from "./progress-outcome.ts";
import type { ProgressRun, ProgressView } from "./progress-view.ts";

type Manager = ExtensionContext["sessionManager"];
type Data = Record<string, any>;
const obj = (x: unknown): x is Data => !!x && typeof x === "object" && !Array.isArray(x);
const list = (x: unknown): Data[] => Array.isArray(x) ? x.slice(0, 2000).filter(obj) : [];
const id = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(x);
const launchId = (x: unknown): x is string => id(x) && x !== "unavailable";
const text = (x: unknown) => typeof x === "string" ? safeTitle(x) : undefined;
const number = (x: unknown) => typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined;
const groupMode = (mode: unknown) => mode === "parallel" || mode === "chain";
const terminal = (x: string) => ["complete", "completed", "failed", "partial", "paused", "stopped", "rejected"].includes(x);
const samePath = (a: string, b: string) => process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

/** Only explicitly referenced run directories are read; never enumerate sessions or temp roots. */
async function readStatus(directory: string, base?: string): Promise<Data | undefined> {
  const canonical = await realpath(directory);
  if (base) {
    const rel = relative(await realpath(base), canonical);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("Run escaped artifact base");
  }
  const parent = await realpath(dirname(directory));
  if (!samePath(canonical, join(parent, basename(directory)))) throw new Error("Symlink run directory");
  const path = join(canonical, "status.json");
  if (!samePath(await realpath(path), path)) throw new Error("Symlink status");
  const data = await readProgressArtifact(path, 2 * 1024 * 1024);
  return obj(data) ? data : undefined;
}

function runFields(source: Data, fallback: string): ProgressRun {
  const resolved = obj(source.resolvedModel) && text(source.resolvedModel.model);
  const state = text(source.execution?.status ?? source.status ?? source.state) ?? "unknown";
  return {
    id: fallback, name: text(source.label ?? source.sessionName ?? source.name) ?? "",
    role: text(source.agent ?? source.role) ?? "unknown", task: text(source.task ?? source.description) ?? "",
    status: state, children: [],
    model: resolved ? `${text(source.resolvedModel.provider) ?? ""}/${resolved}` : text(source.model),
    requestedModel: text(source.requestedModel), thinking: text(source.thinking),
    turns: number(source.turnCount ?? source.activity?.turnCount ?? source.progress?.turnCount ?? source.usage?.turns),
    tokens: number(source.tokens?.total ?? source.activity?.tokens ?? source.progress?.tokens) ?? (number(source.usage?.input) !== undefined && number(source.usage?.output) !== undefined ? source.usage.input + source.usage.output : undefined),
    durationMs: number(source.durationMs ?? source.activity?.durationMs ?? source.progress?.durationMs ?? source.progressSummary?.durationMs) ?? (terminal(state) && number(source.startedAt) !== undefined && number(source.endedAt) !== undefined && source.endedAt >= source.startedAt ? source.endedAt - source.startedAt : undefined),
    acceptance: text(source.acceptance?.status), taskId: text(source.planTask?.taskId),
    result: typeof source.finalOutput === "string" ? source.finalOutput.slice(0, 4096) : undefined,
    workOutcome: !source.activityPartial ? activityWorkOutcome(
      source.structuredOutputFailed ? undefined : source.structuredOutput,
      !source.outputPartial && (source.outputState === undefined || source.outputState === "present") ? source.finalOutput ?? source.output : undefined,
    ) : undefined,
    summary: text(source.progressText), notice: source.error ? "execution error" : undefined,
  };
}
const merge = (a: ProgressRun, b: ProgressRun): ProgressRun => {
  const defined = Object.fromEntries(Object.entries(b).filter(([k, v]) => v !== undefined && v !== "" && k !== "children"));
  if (b.role === "unknown") delete defined.role;
  if (b.status === "unknown") delete defined.status;
  if (a.workOutcome?.structured && !b.workOutcome?.structured) delete defined.workOutcome;
  return { ...a, ...defined, children: a.children };
};

/** Native metadata is branch-scoped; snapshot roots must correlate to that branch. */
export async function readAsyncProgress(manager: Manager, live: ReadonlyMap<string, Data>, snapshot?: unknown,
  load: (directory: string, base?: string) => Promise<Data | undefined> = readStatus): Promise<ProgressSnapshot | undefined> {
  if (!manager.getHeader()?.id && !manager.getSessionFile()) return undefined;
  const nodes = new Map<string, ProgressRun>(), parents = new Map<string, string>(), directories = new Map<string, string>();
  const allowedCalls = new Set<string>(), roots = new Set<string>(), snapshotRuns = new Set<string>(), watches: ProgressSnapshot["watches"] = [];
  const aliases = new Map<string, string>(), stateEvidence = new Map<string, { rank: number; artifactAt?: number }>();
  const materialized = new Set<string>();
  const olderGroups = new Set<string>();
  let incomplete = false, modern = false;
  const nonempty = (x: unknown): x is string => typeof x === "string" && x.length > 0;
  const owned = (s: Data) => nonempty(s.sessionId) && (s.sessionId === manager.getSessionFile() || s.sessionId === manager.getHeader()?.id);
  const upsert = (key: string, source: Data, rank = 1, time?: { artifactAt?: number; snapshotAt?: number }) => {
    if (nodes.size >= 2000 && !nodes.has(key)) { incomplete = true; return; }
    const next = runFields(source, key), previous = nodes.get(key), evidence = stateEvidence.get(key);
    // Artifact watches can refresh independently of the RPC cache; older RPC may only fill missing fields.
    if (previous && evidence?.artifactAt !== undefined && time?.snapshotAt !== undefined && time.snapshotAt <= evidence.artifactAt) {
      const enriched = merge(next, previous);
      nodes.set(key, enriched);
      return enriched;
    }
    if (previous && rank < (evidence?.rank ?? 0)) next.status = previous.status;
    else if (next.status !== "unknown") stateEvidence.set(key, { rank, artifactAt: time?.artifactAt });
    nodes.set(key, previous ? merge(previous, next) : next);
    return nodes.get(key)!;
  };
  const below = (key: string, ancestor: string) => {
    for (let cursor = parents.get(key), depth = 0; cursor && depth < 24; cursor = parents.get(cursor), depth++) {
      if (cursor === ancestor) return true;
    }
    return false;
  };
  function attach(key: string, parent: string) {
    const known = parents.get(key);
    // Upstream also publishes step-owned descendants directly on the enclosing group.
    if (known === parent || known && below(known, parent)) return;
    if (key === parent || below(parent, key) || known && !below(parent, known)) { incomplete = true; return; }
    parents.set(key, parent);
  }
  function summary(child: Data, parent: string, depth = 0) {
    if (!id(child.id) || depth >= 24) { incomplete = true; return; }
    const steps = list(child.steps), wrapper = ["workflow", "parallel", "chain"].includes(child.mode) || steps.length > 1;
    const node = upsert(child.id, { ...child, tokens: child.totalTokens ?? child.tokens });
    if (!node) return;
    attach(child.id, parent);
    if (wrapper && steps.length) node.kind = "workflow";
    for (const [index, step] of steps.entries()) {
      const key: string = wrapper ? launchId(step.runId) ? step.runId : `${child.id}:${step.workflowKey ?? `step:${index}`}` : child.id;
      if (!upsert(key, step)) continue;
      if (key !== child.id) parents.set(key, child.id);
      else aliases.set(`${child.id}:step:0`, child.id);
      for (const nested of list(step.children)) summary(nested, key, depth + 1);
    }
    for (const nested of list(child.children)) summary(nested, child.id, depth + 1);
  }
  function details(d: Data, call: string, parentKey?: string) {
    if (!obj(d)) return;
    const admitted = new Set<string>();
    const admitRoot = (key: string) => { admitted.add(key); if (parentKey) attach(key, parentKey); else roots.add(key); };
    const rootId = launchId(d.runId) ? d.runId : launchId(d.asyncId) ? d.asyncId : undefined;
    if (rootId) {
      admitRoot(rootId); modern = true;
      const root = upsert(rootId, { state: d.state });
      // Group receipts carry no agent; real children come from results, RPC or the artifact.
      if (root && groupMode(d.mode)) root.kind = "workflow";
      if (typeof d.asyncDir === "string" && isAbsolute(d.asyncDir) && basename(d.asyncDir) === rootId) directories.set(rootId, d.asyncDir);
    }
    const parent = rootId ?? `call:${call}`;
    const children = list(d.workflowChildren?.children);
    if (children.length || d.mode === "workflow" && (rootId || list(d.results).length)) {
      modern = true;
      const wrapper = upsert(parent, { label: "Workflow", state: d.workflowChildren?.workflowState ?? d.state });
      if (wrapper) wrapper.kind = "workflow";
      admitRoot(parent);
    }
    for (const child of children) if (launchId(child.runId) && typeof child.childId === "string") aliases.set(`${parent}:${child.childId}`, child.runId);
    for (const [index, result] of list(d.results).entries()) {
      if (typeof result.agent !== "string") continue;
      modern = true;
      const roster = children.find(child => typeof result.workflowKey === "string" && child.childId === result.workflowKey);
      if (children.length && !launchId(result.runId) && !roster) { incomplete = true; continue; }
      const key = launchId(result.runId) ? result.runId : launchId(roster?.runId) ? roster.runId : roster ? `${parent}:${roster.childId}` : rootId && d.mode === "single" && list(d.results).length === 1 ? rootId : `${parent}:step:${number(result.index) ?? index}`;
      // exitCode starts at zero upstream, so progress and control evidence must win.
      const status = result.execution?.status ?? (result.detached || result.interrupted ? "unknown" : result.timedOut ? "failed" : result.stopped ? "stopped" :
        result.status ?? result.state ?? result.progress?.status ??
        (d.activityPartial ? "unknown" : result.exitCode === 0 ? "complete" : typeof result.exitCode === "number" ? "failed" : "unknown"));
      if (!upsert(key, { ...result, status, activityPartial: d.activityPartial }, result.execution?.status ? 4 : 2)) continue;
      if (typeof result.workflowKey === "string") aliases.set(`${parent}:${result.workflowKey}`, key);
      for (const child of list(result.children)) summary(child, key);
      if (nodes.get(parent)?.kind === "workflow" && key !== parent) {
        parents.set(key, parent);
        if (launchId(result.runId)) materialized.add(key);
      } else admitRoot(key);
      if (obj(result.artifactPaths)) {
        // Output paths are display references, never authority to read another session.
        const node = nodes.get(key);
        if (node && result.outputState === "missing") node.notice = "output unavailable";
      }
    }
    for (const child of children) {
      const key = launchId(child.runId) ? child.runId : typeof child.childId === "string" ? `${parent}:${child.childId}` : undefined;
      if (!key) { incomplete = true; continue; }
      upsert(key, { ...child, label: child.sessionName, status: child.state });
      parents.set(key, parent);
      if (launchId(child.runId)) materialized.add(key);
    }
    for (const notice of list(d.runs)) {
      const key = launchId(notice.runId) ? notice.runId : launchId(notice.workflowRunId) ? notice.workflowRunId : undefined;
      if (!key) continue;
      modern = true; admitRoot(key);
      const node = upsert(key, { agent: notice.agent, state: notice.status });
      if (typeof notice.asyncDir === "string" && isAbsolute(notice.asyncDir) && basename(notice.asyncDir) === key) directories.set(key, notice.asyncDir);
      // Notifications omit mode; multi-agent runners publish an aggregate agent label instead.
      const aggregate = typeof notice.agent === "string" && /^(?:parallel:(?:$|.*\+)|chain:(?:$|.*->))/.test(notice.agent);
      if (node && (notice.workflowRunId || olderGroups.has(key) || aggregate)) node.kind = "workflow";
      for (const child of list(notice.childRuns)) {
        const alias = id(child.workflowKey) ? `${key}:${child.workflowKey}` : undefined;
        const childKey = launchId(child.runId) ? child.runId : alias && (aliases.get(alias) ?? alias);
        if (!childKey) { incomplete = true; continue; }
        if (alias) aliases.set(alias, childKey);
        upsert(childKey, child); parents.set(childKey, key);
        if (launchId(child.runId)) materialized.add(childKey);
      }
    }
    return admitted;
  }
  /** Status replies may describe any visible run, so they only refresh runs this branch already holds. */
  function enrich(d: Data) {
    const rootId = launchId(d.runId) ? d.runId : undefined;
    if (!rootId || !nodes.has(rootId)) return;
    const roster = obj(d.workflowChildren) ? d.workflowChildren : {};
    if (typeof roster.workflowState === "string") upsert(rootId, { state: roster.workflowState });
    for (const child of list(roster.children)) {
      const key = launchId(child.runId) ? child.runId : typeof child.childId === "string" ? aliases.get(`${rootId}:${child.childId}`) ?? `${rootId}:${child.childId}` : undefined;
      if (key && nodes.has(key) && parents.get(key) === rootId) upsert(key, { ...child, label: child.sessionName, status: child.state });
    }
  }
  const calls = new Map<string, Data>();
  // pi-subagents keeps action top-level, trims it and treats "null" as unset.
  const query = (call: string) => { const action = calls.get(call)?.action; return typeof action === "string" && ["status", "debug.run"].includes(action.trim()); };
  const apply = (d: Data, call: string) => query(call) ? enrich(d) : details(d, call);
  const branch = manager.getBranch(), truncated = branch.length > 20000;
  // Older entries only classify retained results/notices. They never admit roots, children or directories.
  for (const entry of branch.slice(0, -20000)) {
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "assistant") for (const block of list(m.content))
      if (block.type === "toolCall" && block.name === "subagent" && typeof block.id === "string" && obj(block.arguments)) calls.set(block.id, block.arguments);
    if (m.role === "toolResult" && m.toolName === "subagent" && !query(m.toolCallId)) {
      const receipt: unknown = m.details;
      if (obj(receipt) && groupMode(receipt.mode) && launchId(receipt.asyncId)) olderGroups.add(receipt.asyncId);
    }
  }
  for (const entry of branch.slice(-20000)) {
    if (nodes.size >= 2000) { incomplete = true; break; }
    const m: any = entry.type === "custom_message" ? entry : entry.type === "message" ? entry.message : undefined;
    if (!m) continue;
    if (m.role === "assistant") for (const block of list(m.content)) if (block.type === "toolCall" && block.name === "subagent" && typeof block.id === "string") {
      allowedCalls.add(block.id); if (obj(block.arguments)) calls.set(block.id, block.arguments);
    }
    if (m.role === "toolResult" && m.toolName === "subagent" && typeof m.toolCallId === "string") {
      allowedCalls.add(m.toolCallId); if (obj(m.details)) apply(m.details, m.toolCallId);
    }
    if (m.customType === "subagent-notify" && obj(m.details)) details(m.details, entry.id);
  }
  if (truncated) incomplete = true;
  for (const [call, d] of live) {
    if (nodes.size >= 2000) { incomplete = true; break; }
    if (allowedCalls.has(call)) apply(d, call);
  }

  const status = obj(snapshot) && snapshot.kind === "pi-subagents.async-status-snapshot" && snapshot.version === 1 ? snapshot : undefined;
  const childCap = number(status?.caps?.maxChildrenPerNode);
  const confirmedAliases = new Map<string, string>(), deferredLanes = new Map<string, { source: Data; depth: number }[]>();
  let publicVisits = 0;
  function publicChildren(children: Data[], parent: string, depth: number, unscoped = false) {
    if (depth >= 24) { if (children.length) incomplete = true; return; }
    const mayHideSibling = status?.omitted?.children > 0 && (childCap === undefined || children.length >= childCap);
    const counts = new Map<string, number>();
    for (const child of children) if (child.kind === "step" && id(child.id)) counts.set(child.id, (counts.get(child.id) ?? 0) + 1);
    for (const child of children) if (id(child.id)) {
      if (++publicVisits > 2000) { incomplete = true; break; }
      const alias = `${parent}:${child.id}`, target = aliases.get(alias) ?? alias;
      if (child.kind === "step") {
        // Promoted lanes are removed before counting omissions; their aliases cannot identify a retained step.
        const promoted = target !== alias && liveRootIds.has(target) && parents.get(target) === parent;
        const ambiguous = unscoped || promoted || (counts.get(child.id) ?? 0) > 1;
        // An omitted sibling could use the same public ID as a retained lane; a roster alias is not proof.
        const deferred = !ambiguous && mayHideSibling && target !== alias && !confirmedAliases.has(alias);
        if (deferred) {
          const lanes = deferredLanes.get(parent) ?? [];
          lanes.push({ source: child, depth }); deferredLanes.set(parent, lanes);
        }
        if (ambiguous || deferred) {
          incomplete = true;
          publicChildren(list(child.children), parent, depth + 1, true);
          continue;
        }
      }
      publicNode(child, child.kind === "step" ? target : child.id, parent, depth);
    }
  }
  function publicNode(source: Data, key: string, parent?: string, depth = 0, separate = false) {
    if (depth >= 24 || nodes.size >= 2000) { incomplete = true; return; }
    if (source.kind === "host-step") return;
    // A root already marked as a workflow (parallel/chain receipt) keeps its single step as a child instead of merging into it.
    const children = list(source.children), steps = children.filter(c => c.kind === "step");
    const self = source.kind === "subagent" && nodes.get(key)?.kind !== "workflow" && steps.length === 1 ? steps[0] : undefined;
    const snapshotAt = separate ? number(source.updatedAt) ?? number(self?.updatedAt) ?? number(status?.generatedAt) : undefined;
    const node = upsert(key, self ? { ...source, ...self, status: self.state ?? source.state } : source, separate ? 3 : 1, { snapshotAt });
    if (!node) return;
    if (source.kind === "workflow" || source.kind === "subagent") {
      // A capped standalone snapshot can omit its self step; don't turn a known stage into an empty wrapper.
      if (!separate || steps.length || source.kind === "workflow") node.kind = self ? undefined : "workflow";
      snapshotRuns.add(key);
    }
    if (parent) attach(key, parent);
    publicChildren(self ? [...list(self.children), ...children.filter(c => c !== self)] : children, key, depth + 1);
  }
  const publicRoots = list(status?.runs);
  if (status?.omitted?.runs || status?.omitted?.children || status?.omitted?.byteLimitExceeded) incomplete = true;
  const liveLane = (source: Data) => (source.state === "running" || source.state === "queued") && (source.kind === "subagent" || source.kind === "workflow") &&
    materialized.has(source.id) && parents.has(source.id);
  const liveRootIds = new Set(publicRoots.filter(source => id(source.id) && liveLane(source)).map(source => source.id));
  for (const source of publicRoots) if (id(source.id) && roots.has(source.id) && !liveLane(source)) publicNode(source, source.id);

  const loaded = new Set<string>();
  const history = createAsyncHistory(manager.getSessionFile(), watches);
  async function artifact(key: string, directory: string, parent?: string, depth = 0, ownerSession?: string, nestedBase?: string, allowedBase?: string) {
    if (loaded.has(key)) return;
    if (loaded.size >= 100 || depth >= 24) { incomplete = true; return; }
    loaded.add(key);
    try {
      const s = await load(directory, allowedBase);
      if (!s || s.runId !== key || (parent ? !owned(s) && s.parentWorkflowRunId !== parent && !(nonempty(ownerSession) && s.sessionId === ownerSession) : !owned(s))) { incomplete = true; return; }
      nestedBase ??= join(dirname(dirname(directory)), "nested-subagent-runs", key);
      if (!parent && s.toolCallId && !allowedCalls.has(s.toolCallId) && !roots.has(key)) return;
      watches.push({ directory, filename: "status.json", artifact: true });
      const stages = list(s.steps);
      const wrapper = s.mode !== "single" || stages.length !== 1;
      if (wrapper) {
        const node = upsert(key, { state: s.state, label: text(s.label) ?? "Workflow" }, 3, { artifactAt: number(s.endedAt) ?? number(s.lastUpdate) });
        if (node) node.kind = "workflow";
      }
      if (parent) parents.set(key, parent);
      const targets = new Map<string, string | null>();
      const steps = stages.map((step, index) => {
        const indexed = `step:${number(step.index) ?? index}`;
        const stepKey = wrapper ? launchId(step.runId) ? step.runId : `${key}:${step.workflowKey || indexed}` : key;
        const alias = `${key}:${step.workflowKey || step.runId || indexed}`;
        targets.set(alias, targets.has(alias) && targets.get(alias) !== stepKey ? null : stepKey);
        return { step, stepKey, childIndex: number(step.index) ?? index, indexed: `${key}:${indexed}` };
      });
      for (const [alias, target] of targets) if (target && target === aliases.get(alias)) confirmedAliases.set(alias, target);
      for (const { source, depth: laneDepth } of deferredLanes.get(key) ?? []) {
        const target = confirmedAliases.get(`${key}:${source.id}`);
        // Replay only aliases the artifact confirms; explicit step summaries resolve descendants of collisions below.
        if (target) publicNode(source, target, key, laneDepth);
      }
      deferredLanes.delete(key);
      // An earlier result may only have an index. Never let it override a published snapshot ID.
      for (const { indexed, stepKey } of steps) if (!targets.has(indexed)) targets.set(indexed, stepKey);
      for (const [alias, target] of targets) {
        if (alias === target || !nodes.has(alias) || parents.has(alias) && parents.get(alias) !== key) continue;
        // Two steps can publish the same ID. Only their common parent is known until an artifact identifies the child.
        if (target === null) incomplete = true;
        for (const [child, parentKey] of parents) if (parentKey === alias) parents.set(child, target ?? key);
        nodes.delete(alias); parents.delete(alias); stateEvidence.delete(alias);
      }
      for (const { step, stepKey, childIndex } of steps) {
        const artifactAt = number(step.endedAt) ?? (wrapper ? undefined : number(s.endedAt)) ??
          number(step.lastActivityAt) ?? (wrapper ? undefined : number(s.lastUpdate)) ?? number(step.startedAt);
        const node = upsert(stepKey, { ...step, status: step.status ?? s.state }, step.execution?.status ? 4 : 3, { artifactAt });
        if (!node) continue;
        if (wrapper) {
          parents.set(stepKey, key);
          if (launchId(step.runId)) materialized.add(stepKey);
        }
        if (stepKey === key) node.kind = undefined;
        if (step.async === true && launchId(step.runId) && step.runId !== key) await artifact(step.runId, join(dirname(directory), step.runId), key, depth + 1, undefined, nestedBase, dirname(directory));
        // Run-local transcripts scope receipts even when resume reuses an older canonical session.
        try {
          const saved = await history(key, step, childIndex);
          if (terminal(node.status) && node.status !== "paused" && !node.workOutcome?.structured) {
            node.workOutcome = activityWorkOutcome(step.structuredOutputFailed ? undefined : saved.structuredOutput, saved.report) ?? node.workOutcome;
          }
          for (const receipt of saved.receipts) {
            for (const child of details(receipt.details, receipt.call, stepKey) ?? []) {
              const childDirectory = directories.get(child);
              if (childDirectory) await artifact(child, childDirectory, stepKey, depth + 1, step.sessionFile, undefined, dirname(directory));
            }
          }
        } catch { incomplete = true; }
        const inferred = [...snapshotRuns].filter(child => parents.get(child) === stepKey && /^[a-zA-Z0-9_-]+$/.test(child))
          .map(child => ({ id: child, asyncDir: join(nestedBase!, child) }));
        for (const child of [...list(step.children), ...(!wrapper ? list(s.nestedChildren) : []), ...inferred]) {
          summary(child, stepKey);
          if (!id(child.id) || typeof child.asyncDir !== "string" || !isAbsolute(child.asyncDir)) continue;
          // Nested artifacts must remain under the explicitly reported nested root.
          const rel = relative(nestedBase, child.asyncDir);
          if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || basename(child.asyncDir) !== child.id) { incomplete = true; continue; }
          await artifact(child.id, child.asyncDir, stepKey, depth + 1, typeof step.sessionFile === "string" ? step.sessionFile : undefined, nestedBase, nestedBase);
        }
      }
    } catch { incomplete = true; }
  }
  for (const [key, directory] of directories) await artifact(key, directory);
  // Upstream emits live lanes of terminal workflows as separate, parentless snapshot roots.
  for (const source of publicRoots) if (liveLane(source)) publicNode(source, source.id, undefined, 0, true);
  if (!modern && !truncated) return undefined;
  for (const node of nodes.values()) node.children = [];
  const unassigned: ProgressRun[] = [];
  for (const [key, node] of nodes) {
    const parent = parents.get(key);
    let cursor = parent, cycle = false;
    const chain = new Set([key]);
    while (cursor && chain.size <= 24) { if (chain.has(cursor)) { cycle = true; break; } chain.add(cursor); cursor = parents.get(cursor); }
    if (cycle || chain.size > 24) { incomplete = true; continue; }
    if (parent && nodes.has(parent)) nodes.get(parent)!.children.push(node);
    else unassigned.push(node);
  }
  const view: ProgressView = { title: null, tasks: [], unassigned, activity: modern, incomplete };
  return { view, watches };
}

/** Public observer API only. Upstream status may reconcile its own runtime artifacts. */
export function createAsyncProgress(pi: ExtensionAPI, changed: () => void) {
  let manager: Manager | undefined, epoch = 0, snapshot: unknown, ping: Promise<boolean> | undefined;
  const live = new Map<string, Data>(), disposers: (() => void)[] = [], requests = new Set<() => void>();
  let snapshotPending = false, liveOverflow = false, statusSequence = 0;
  const stop = () => {
    epoch++; manager = undefined; snapshot = undefined; ping = undefined; live.clear(); liveOverflow = false;
    for (const dispose of disposers.splice(0)) dispose();
    for (const cancel of [...requests]) cancel();
  };
  function request(method: "ping" | "status"): Promise<Data | undefined> {
    if (!pi.events || !manager) return Promise.resolve(undefined);
    const generation = epoch;
    return new Promise(resolve => {
      const requestId = randomUUID();
      let timer: ReturnType<typeof setTimeout>;
      let off: (() => void) | undefined;
      const finish = (value?: Data) => { clearTimeout(timer); off?.(); requests.delete(cancel); resolve(epoch === generation ? value : undefined); };
      const cancel = () => finish();
      requests.add(cancel);
      timer = setTimeout(cancel, 1000);
      off = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (reply: unknown) => {
        if (obj(reply) && reply.version === 1 && reply.requestId === requestId) finish(reply.success === true && obj(reply.data) ? reply.data : undefined);
      });
      try { pi.events.emit("subagents:rpc:v1:request", { version: 1, requestId, method, params: {} }); }
      catch { finish(); }
    });
  }
  const subscriptions = new Set<string>();
  function subscribe(name: string) {
    if (!pi.events || subscriptions.has(name)) return;
    subscriptions.add(name);
    disposers.push(pi.events.on(name, () => { snapshotPending = true; changed(); }));
  }
  const ready = () => {
    const generation = epoch;
    ping = request("ping").then(data => {
      if (generation !== epoch || !data || data.version !== 1) return false;
      for (const key of ["jobsChanged", "asyncStarted", "childStatus", "asyncComplete", "processTerminal"]) {
        const name = data.events?.[key];
        if (typeof name === "string" && /^subagent:[a-z-]{1,80}$/.test(name)) subscribe(name);
      }
      return data.capabilities?.status === true;
    });
    return ping;
  };
  // These hooks collect foreground progress without altering messages or starting model turns.
  const observe = (e: ToolExecutionUpdateEvent | ToolExecutionEndEvent, ctx: ExtensionContext) => {
    if (ctx.sessionManager !== manager || e.toolName !== "subagent") return;
    const result = "partialResult" in e ? e.partialResult : e.result;
    if (obj(result?.details)) {
      if (live.size >= 256 && !live.has(e.toolCallId)) { live.delete(live.keys().next().value!); liveOverflow = true; }
      live.set(e.toolCallId, { ...result.details, activityPartial: e.type === "tool_execution_update" }); changed();
    }
  };
  pi.on?.("tool_execution_update", observe);
  pi.on?.("tool_execution_end", observe);
  return {
    start(next: Manager) {
      stop(); manager = next; subscriptions.clear(); snapshotPending = true;
      if (!pi.events) return;
      for (const name of ["subagent:jobs-changed", "subagent:async-started", "subagent:child-status", "subagent:async-complete", "subagent:process-terminal"]) subscribe(name);
      disposers.push(pi.events.on("subagents:rpc:v1:ready", () => { ping = undefined; snapshotPending = true; changed(); }));
    },
    async read(next: Manager) {
      if (next !== manager) return readAsyncProgress(next, new Map());
      const generation = epoch;
      if (snapshotPending && pi.events) {
        snapshotPending = false;
        if (await (ping ?? ready())) {
          const sequence = ++statusSequence;
          const data = await request("status");
          if (generation !== epoch) return undefined;
          if (sequence === statusSequence) snapshot = data?.asyncSnapshot;
        }
      }
      const result = await readAsyncProgress(next, live, snapshot);
      if (generation !== epoch) return undefined;
      if (result && liveOverflow) result.view.incomplete = true;
      for (const entry of next.getBranch()) if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "subagent"
        && live.get(entry.message.toolCallId)?.activityPartial === false) live.delete(entry.message.toolCallId);
      return result;
    },
    invalidate() { snapshotPending = true; },
    stop,
  };
}
