import { lstat, open } from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ProgressView } from "./progress-view.ts";

export interface ProgressWatch { directory: string; filename: string | RegExp; artifact?: true }
export interface ProgressSnapshot { view: ProgressView; watches: ProgressWatch[] }

export function isProgressEntry(entry: SessionEntry): boolean {
  const message = entry.type === "custom_message" ? entry : entry.type === "message" ? entry.message : undefined;
  return !!message && (("customType" in message && ["subagent-notify", "subagent-incremental-child-notify"].includes(message.customType))
    || ("role" in message && message.role === "toolResult" && message.toolName === "subagent"));
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Bound both the read size and concurrent file handles. Reject files that changed mid-read.
export async function readProgressText(path: string, max: number, observed?: BigIntStats): Promise<string> {
  observed ??= await lstat(path, { bigint: true });
  if (!observed.isFile() || observed.size > max) throw new Error("Invalid artifact");
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || !sameFile(before, observed)) throw new Error("Invalid artifact");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("Truncated artifact");
      offset += bytesRead;
    }
    if (!sameFile(before, await file.stat({ bigint: true }))) throw new Error("Artifact changed during read");
    return bytes.toString("utf8");
  } finally { await file.close(); }
}

export async function readProgressArtifact(path: string, max: number, observed?: BigIntStats): Promise<unknown> {
  return JSON.parse(await readProgressText(path, max, observed));
}
