import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { readProgressText, type ProgressWatch } from "./progress-data.ts";

type Data = Record<string, any>;
const object = (x: unknown): x is Data => !!x && typeof x === "object" && !Array.isArray(x);
const same = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Pair run-local call IDs with native receipts; revived sessions also contain other runs' history. */
export function createAsyncHistory(sessionFile: string | undefined, watches: ProgressWatch[]) {
  const files = new Map<string, Promise<Data[]>>();
  let bytesLeft = 32 * 1024 * 1024;
  async function records(path: string, max: number) {
    if (!sessionFile || !isAbsolute(path)) throw new Error("Unscoped history");
    const base = await realpath(dirname(sessionFile)), canonical = await realpath(path);
    const rel = relative(base, canonical);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !same(canonical, resolve(path))) throw new Error("History escaped session directory");
    if (!files.has(canonical)) files.set(canonical, (async () => {
      watches.push({ directory: dirname(path), filename: basename(path), artifact: true });
      const content = await readProgressText(path, Math.min(max, bytesLeft));
      bytesLeft -= Buffer.byteLength(content);
      const lines = content.trimEnd().split("\n");
      if (lines.length > 20000) throw new Error("History entry limit");
      return lines.map(line => { const entry: unknown = JSON.parse(line); if (!object(entry)) throw new Error("Invalid history entry"); return entry; });
    })());
    return files.get(canonical)!;
  }
  return async (runId: string, step: Data, childIndex: number) => {
    const receipts: { call: string; details: Data }[] = [];
    if (typeof step.transcriptPath !== "string" || typeof step.sessionFile !== "string") return { receipts };
    if (basename(dirname(step.transcriptPath)) !== "subagent-artifacts" ||
      basename(step.transcriptPath) !== `${runId}_${step.agent}_transcript.jsonl`) throw new Error("Invalid run transcript");
    const transcript = await records(step.transcriptPath, 2 * 1024 * 1024), calls = new Set<string>();
    const submissions = new Map<string, unknown>();
    let last: Data | undefined, structuredOutput: unknown;
    for (const entry of transcript) {
      if (entry.version !== 1 || entry.runId !== runId) throw new Error("Foreign run transcript");
      if (entry.recordType !== "message" || entry.childIndex !== childIndex || !object(entry.message)) continue;
      const m = last = entry.message;
      if (m.role === "toolResult" && m.toolName === "structured_output" && m.isError === false) structuredOutput = submissions.get(m.toolCallId);
      if (m.role === "assistant" && Array.isArray(m.content)) for (const c of m.content) {
        if (c?.type !== "toolCall" || typeof c.id !== "string" || !object(c.arguments)) continue;
        if (c.name === "structured_output") submissions.set(c.id, c.arguments.value);
        if (c.name === "subagent") {
          const a = c.arguments, action = typeof a.action === "string" ? a.action.trim() : "";
          if (action === "resume" || (!action || action === "null") && (typeof a.agent === "string" || a.workflow)) calls.add(c.id);
        }
      }
    }
    // Never use streamed/aborted text, or the final answer from a previous run in the shared session.
    const report = last?.role === "assistant" && last.stopReason === "stop" && Array.isArray(last.content)
      ? last.content.filter(c => c?.type === "text" && typeof c.text === "string").map(c => c.text).join("\n") : undefined;
    if (!calls.size) return { receipts, report, structuredOutput };
    const session = await records(step.sessionFile, 16 * 1024 * 1024);
    if (session[0]?.type !== "session") throw new Error("Invalid child session");
    const nativeCalls = new Set<string>(), found = new Map<string, Data>();
    for (const entry of session) {
      const m = entry.type === "message" ? entry.message : undefined;
      if (m?.role === "assistant" && Array.isArray(m.content)) for (const c of m.content)
        if (c?.type === "toolCall" && c.name === "subagent" && calls.has(c.id)) nativeCalls.add(c.id);
      if (m?.role === "toolResult" && m.toolName === "subagent" && nativeCalls.has(m.toolCallId) && object(m.details)) found.set(m.toolCallId, m.details);
    }
    if ([...calls].some(call => !found.has(call))) throw new Error("Missing child receipt");
    for (const [call, details] of found) receipts.push({ call, details });
    return { receipts, report, structuredOutput };
  };
}
