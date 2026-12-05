import { stripTerminalSequences } from "@earendil-works/pi-tui";

export type ReportedOutcome = "complete" | "partial" | "blocked" | "failed" | "changes_required";

const normalize = (value: string): ReportedOutcome | undefined => {
  switch (value.trim().toUpperCase().replace(/[ -]+/g, "_")) {
    case "COMPLETE": case "PASS": case "PASSED": return "complete";
    case "PARTIAL": return "partial";
    case "BLOCKED": return "blocked";
    case "FAIL": case "FAILED": return "failed";
    case "CHANGES_REQUIRED": return "changes_required";
  }
};

// Plain prose needs an explicit field or a standalone outcome at the beginning.
const outcome = "CHANGES[ _-]+REQUIRED|COMPLETE|PASS(?:ED)?|PARTIAL|BLOCKED|FAIL(?:ED)?";
const prefix = String.raw`^[ \t]*(?:#{1,6}[ \t]+)?[ \t]*\**[ \t]*`;
const field = String.raw`(STATUS|VERDICT)[ \t*]*[:=—–-][ \t*_\x60]*`;
const patterns = (flattened: boolean) => {
  const nextField = flattened ? String.raw`|(?=[ \t]+(?:#{1,6}[ \t]+|\*\*[A-Z][A-Z ]*:\*\*))` : "";
  const end = String.raw`[ \t]*[*_\x60]*(?:[ \t]*(?:$|[:;—–])|[ \t]+-[ \t]+${nextField})`;
  return {
    explicit: new RegExp(`${prefix}${field}(${outcome}|APPROVED|NEEDS +CHANGES)${end}`, "i"),
    standalone: new RegExp(`${prefix}(${outcome})${end}`, "i"),
  };
};
const native = patterns(false);
const history = patterns(true);
// History v1 loses line boundaries. Only surviving Markdown markers, including
// the review agent's **Verdict:** field, can identify fields inside an excerpt.
const historyField = / (?=#{1,6} +\**(?:STATUS|VERDICT)\b|\*\*VERDICT:\*\*)/gi;

function* nativeLines(summary: string, fenceBoundary = false): Iterable<string> {
  let fence: string | undefined;
  for (const line of summary.split(/\r\n?|\n/)) {
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    } else if (marker) {
      fence = marker[1];
      if (fenceBoundary) yield "";
    } else if (line.trim()) yield line;
  }
}

function* historySections(summary: string): Iterable<string> {
  let fence: string | undefined;
  let start = 0;
  // A flattened fence no longer has a line ending. Skip ambiguous fenced spans
  // rather than turning their Markdown examples into results.
  for (const marker of summary.matchAll(/(?:^| )(`{3,}|~{3,})/g)) {
    const end = marker.index + marker[0].length;
    if (!fence) {
      yield summary.slice(start, marker.index);
      fence = marker[1];
    } else if (marker[1].startsWith(fence) && (end === summary.length || summary[end] === " ")) {
      start = end;
      fence = undefined;
    }
  }
  if (!fence) yield summary.slice(start);
}

function* historyLines(summary: string): Iterable<string> {
  let first = true;
  for (const section of historySections(summary)) {
    if (!section.trim()) continue;
    if (first) {
      first = false;
      yield section;
    }
    for (const marker of section.matchAll(historyField)) yield section.slice(marker.index);
  }
}

export function reportedOutcome(structured: string | undefined, summary: string | undefined, flattened = false): ReportedOutcome | undefined {
  const authoritative = structured ? normalize(structured) : undefined;
  if (authoritative || !summary) return authoritative;
  const { explicit, standalone } = flattened ? history : native;
  let first = true;
  let status: ReportedOutcome | undefined;
  for (const line of flattened ? historyLines(summary) : nativeLines(summary)) {
    if (first) {
      first = false;
      const match = standalone.exec(line);
      if (match) return normalize(match[1]);
    }
    const match = explicit.exec(line);
    if (!match) continue;
    const value = normalize(match[2]);
    if (match[1].toUpperCase() === "VERDICT") {
      // Reviewer verdicts are outcome proposals, not plan or delivery status.
      return value ?? (match[2].toUpperCase() === "APPROVED" ? "complete" : "changes_required");
    }
    status ??= value;
  }
  return status;
}

export type WorkOutcome = {
  status: ReportedOutcome | "rejected" | "stopped" | "not_verified";
  explanation?: string;
  structured?: true;
};

const workValue = `${outcome}|APPROVED|NEEDS +CHANGES|REJECTED|STOPPED|NOT[ _-]+VERIFIED`;
function workStatus(value: string): WorkOutcome["status"] | undefined {
  switch (value.trim().toUpperCase().replace(/[ -]+/g, "_")) {
    case "APPROVED": return "complete";
    case "NEEDS_CHANGES": return "changes_required";
    case "REJECTED": return "rejected";
    case "STOPPED": return "stopped";
    case "NOT_VERIFIED": return "not_verified";
    default: return normalize(value);
  }
}
const workField = /^(STATUS|VERDICT|RESULT|OUTCOME|WYNIK)(?:\s*[:=—–-]\s*|$)/i;
const workLine = new RegExp(String.raw`^[_\x60]*(${workValue})[_\x60]*(?:\s*$|\s*[:;,—–]\s*|\s+-\s+)`, "i");
const scopedLine = new RegExp(String.raw`^([^:;.!?]{1,100}):\s*(${workValue})(?=\s*(?:$|[.;—–]))`, "i");
const scopedTail = /^[.;]\s*/;
const plain = (s: string) => s.replace(/\*\*/g, "").trim();
const excerpt = (s: string) => plain(s.slice(0, 4096));

/** Interpret final work evidence, never runtime/acceptance metadata or arbitrary PASS/FAIL mentions. */
export function activityWorkOutcome(structured: unknown, report: unknown): WorkOutcome | undefined {
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    const { status, verdict, summary } = structured as Record<string, unknown>;
    const value = typeof status === "string" ? status : verdict;
    const normalized = typeof value === "string" && value.length <= 64 && workStatus(value);
    if (normalized) return { status: normalized, explanation: typeof summary === "string" ? excerpt(summary) : undefined, structured: true };
  }
  if (typeof report !== "string") return;
  const text = stripTerminalSequences(report.slice(0, 8192));
  let first = true, inResult = false, fallback: WorkOutcome | undefined;
  const scopes: string[] = [], negatives = new Set<WorkOutcome["status"]>();
  for (const raw of nativeLines(text, true)) {
    if (!raw) {
      if (scopes.length) break;
      inResult = false;
      continue;
    }
    const heading = /^#{1,6}[ \t]+/.test(raw.trimStart());
    const content = raw.trim().replace(/^#{1,6}[ \t]+/, "");
    const line = plain(content);
    const field = workField.exec(line);
    const value = field ? line.slice(field[0].length) : line;
    // Named verdicts are meaningful only in a declared result section.
    let rest = value;
    const previousScopes = scopes.length;
    if ((!previousScopes && field) || inResult && !heading && !field) {
      let scope: RegExpExecArray | null;
      while ((scope = scopedLine.exec(rest))) {
        scopes.push(scope[0]);
        const status = workStatus(scope[2])!;
        if (status !== "complete") negatives.add(status);
        rest = rest.slice(scope[0].length).trimStart().replace(scopedTail, "");
      }
    }
    if (scopes.length) {
      if (scopes.length === previousScopes) break;
      inResult = true;
      continue;
    }
    const match = (field || first || inResult || /^\*\*[^*]+:\*\*/.test(content)) && workLine.exec(value);
    if (match) {
      const bold = /^\*\*(.+?)\*\*/.exec(content)?.[1];
      const endOfStatus = (field?.[0].length ?? 0) + match[0].length;
      const explanation = (bold && bold.length > endOfStatus ? line.slice(endOfStatus, bold.length) : value.slice(match[0].length)).trim();
      const result = { status: workStatus(match[1])!, explanation };
      if (field && field[1].toUpperCase() !== "STATUS") return result;
      fallback ??= result;
    }
    first = false;
    inResult = !!field && !value;
  }
  if (scopes.length) return { status: negatives.size > 1 ? "partial" : [...negatives][0] ?? "complete", explanation: scopes.join("; ") };
  if (fallback) return fallback;
  const legacy = reportedOutcome(undefined, text);
  return legacy ? { status: legacy } : undefined;
}
