import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isProgressEntry, readProgressArtifact, readProgressText } from "../progress-data.ts";

// These bounded readers are shared by status artifacts and run-local history.
test("shared artifact reads reject oversized, non-file, symlinked and replaced evidence", async t => {
  const dir = await mkdtemp(join(tmpdir(), "clear-progress-data-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "status.json");
  await writeFile(path, '{"state":"running"}');
  const observed = await lstat(path, { bigint: true });
  assert.deepEqual(await readProgressArtifact(path, 100, observed), { state: "running" });
  assert.equal(await readProgressText(path, 100), '{"state":"running"}');
  await assert.rejects(readProgressText(path, 1), /Invalid artifact/);
  await mkdir(join(dir, "directory"));
  await assert.rejects(readProgressText(join(dir, "directory"), 100), /Invalid artifact/);
  await symlink(join(dir, "directory"), join(dir, "link"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(readProgressText(join(dir, "link"), 100), /Invalid artifact/);
  await writeFile(path, '{"state":"completed"}');
  await assert.rejects(readProgressText(path, 100, observed), /Invalid artifact/);
  await writeFile(path, "invalid JSON");
  await assert.rejects(readProgressArtifact(path, 100), SyntaxError);
});

test("only current subagent evidence invalidates an appended branch", () => {
  for (const customType of ["subagent-notify", "subagent-incremental-child-notify"]) {
    assert.equal(isProgressEntry({ type: "custom_message", customType } as any), true);
  }
  assert.equal(isProgressEntry({ type: "message", message: { role: "toolResult", toolName: "subagent" } } as any), true);
  for (const entry of [
    { type: "message", message: { role: "user" } },
    { type: "message", message: { role: "toolResult", toolName: "read" } },
    { type: "custom", customType: "pi-subagents-plan/v1" },
    { type: "custom", customType: "subagent-custody" },
    { type: "custom_message", customType: "subagent_result" },
  ]) assert.equal(isProgressEntry(entry as any), false);
});
