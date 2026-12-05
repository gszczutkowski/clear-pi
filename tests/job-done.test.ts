import { test } from "node:test";
import assert from "node:assert/strict";
import { createJobDone, mountJobDoneTrigger, type SoundRunner } from "../job-done.ts";
import { defaultJobDone, parseSettings } from "../config.ts";

test("completion triggers only once for non-aborted main-agent user work", () => {
  const handlers = new Map<string, Function>();
  let plays = 0;
  let mode = "tui";
  let branch: any[] = [];
  const ctx: any = { get mode() { return mode; }, sessionManager: {
    getSessionId: () => "main", getBranch: () => branch,
  } };
  const reset = mountJobDoneTrigger({ on: (name: string, handler: Function) => handlers.set(name, handler) } as any, () => true, () => plays++, "win32");
  const emit = (name: string, event: any = {}) => handlers.get(name)?.(event, ctx);
  const user = () => emit("message_start", { message: { role: "user" } });
  const report = () => emit("message_start", { message: { role: "custom" } });
  const settled = (aborted = false) => emit("agent_settled", { aborted });
  settled(); report(); settled();
  assert.equal(plays, 0, "idle/subagent report turns are silent");
  user(); emit("agent_end"); report(); emit("agent_start");
  assert.equal(plays, 0, "intermediate runs and reports do not notify");
  settled(); settled();
  assert.equal(plays, 1, "one sound after all queued work");
  user(); settled(true); report(); settled();
  assert.equal(plays, 1, "abort clears pending sound");
  for (mode of ["rpc", "json", "print"]) { user(); settled(); }
  mode = "tui";
  branch = [{ type: "custom", customType: "subagent-assignment", data: { lineage: { child: { sessionId: "main" } } } }];
  user(); settled();
  assert.equal(plays, 1, "child sessions are silent even in TUI");
  branch[0].data.lineage.child.sessionId = "other";
  user(); settled();
  assert.equal(plays, 2, "inherited assignments do not silence the main agent");
  user(); reset(); settled();
  assert.equal(plays, 2, "session replacement clears pending sound");
});

test("a user prompt queued during a report-triggered run plays once at settlement", () => {
  const handlers = new Map<string, Function>();
  let plays = 0;
  mountJobDoneTrigger({ on: (name: string, handler: Function) => handlers.set(name, handler) } as any, () => true, () => plays++, "win32");
  const ctx = { mode: "tui", sessionManager: { getSessionId: () => "main", getBranch: () => [] } };
  const emit = (name: string, event: object) => handlers.get(name)?.(event, ctx);
  emit("before_agent_start", { messageType: "custom" });
  emit("message_start", { message: { role: "custom" } });
  emit("message_start", { message: { role: "user" } });
  emit("message_start", { message: { role: "assistant" } });
  assert.equal(plays, 0);
  emit("agent_settled", { aborted: false });
  emit("agent_settled", { aborted: false });
  assert.equal(plays, 1);
});

test("ineligible completion sounds never inspect history", () => {
  for (const [platform, enabled] of [["win32", false], ["linux", true], ["darwin", true]] as const) {
    const handlers = new Map<string, Function>();
    mountJobDoneTrigger({ on: (name: string, handler: Function) => handlers.set(name, handler) } as any,
      () => enabled, () => assert.fail("unexpected sound"), platform);
    const ctx = { mode: "tui", get sessionManager() { return assert.fail("unexpected history access"); } };
    handlers.get("message_start")?.({ message: { role: "user" } }, ctx);
    handlers.get("agent_settled")?.({ aborted: false }, ctx);
  }
});

test("job-done settings default, disable and validate", () => {
  assert.deepEqual(parseSettings(undefined).jobDone, defaultJobDone);
  assert.deepEqual(parseSettings({ jobDone: { enabled: false, soundPath: "custom.wav" } }).jobDone,
    { enabled: false, soundPath: "custom.wav" });
  assert.deepEqual(parseSettings({ jobDone: { enabled: 1, soundPath: "\0" } }).jobDone, defaultJobDone);
});

test("playback passes the WAV path as data, replaces active sound and ignores stale callbacks", () => {
  const calls: { command: string; args: string[]; done: (error: Error | null) => void }[] = [];
  let killed = 0;
  const warnings: string[] = [];
  const runner: SoundRunner = (command, args, done) => {
    calls.push({ command, args, done });
    return { kill() { killed++; } };
  };
  const sound = createJobDone(runner, "win32", "D:/Windows");
  sound.play({ enabled: false, soundPath: "x" }, warnings.push.bind(warnings));
  assert.equal(calls.length, 0);
  const name = "it's an agent’s sound.wav";
  sound.play({ enabled: true, soundPath: name }, warnings.push.bind(warnings));
  assert.equal(calls[0].command, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.ok(calls[0].args.includes("-NonInteractive"));
  const script = calls[0].args.at(-1)!;
  assert.ok(!script.includes(name));
  const encoded = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script);
  assert.ok(encoded);
  assert.ok(Buffer.from(encoded[1], "base64").toString("utf8").endsWith(name));
  assert.match(script, /PlaySync/);
  sound.play(defaultJobDone, warnings.push.bind(warnings));
  assert.equal(killed, 1);
  calls[0].done(new Error("stale"));
  assert.deepEqual(warnings, []);
  calls[1].done(new Error("missing file"));
  assert.equal(warnings.length, 1);
  sound.play(defaultJobDone, warnings.push.bind(warnings));
  sound.stop();
  sound.stop();
  assert.equal(killed, 2);
  calls[2].done(new Error("shutdown"));
  assert.equal(warnings.length, 1);
});

test("non-Windows is silent and launch failures are local", () => {
  let called = false;
  const runner: SoundRunner = () => { called = true; throw new Error("spawn"); };
  createJobDone(runner, "linux").play(defaultJobDone, assert.fail);
  assert.equal(called, false);
  const warnings: string[] = [];
  createJobDone(runner, "win32", "C:\\Windows").play(defaultJobDone, message => warnings.push(message));
  assert.equal(called, true);
  assert.equal(warnings.length, 1);
});

test("playback never falls back to lookup in the current directory or PATH", () => {
  for (const root of ["", "Windows", "C:Windows", "\\Windows", "\\\\server\\share"]) {
    const warnings: string[] = [];
    let launches = 0;
    createJobDone(() => { launches++; return { kill() {} }; }, "win32", root)
      .play(defaultJobDone, message => warnings.push(message));
    assert.equal(launches, 0);
    assert.match(warnings[0], /system directory/);
  }
});
