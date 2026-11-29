import { execFile } from "node:child_process";
import { dirname, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { JobDoneOptions } from "./config.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Arm once for user work, not for idle turns triggered by incoming agent reports.
// Keep the arm through retries and queued custom messages until final settlement.
export function mountJobDoneTrigger(pi: ExtensionAPI, enabled: () => boolean, play: (ctx: ExtensionContext) => void,
  platform: string = process.platform) {
  if (platform !== "win32") return () => {}; // No player, no event handlers or history reads.
  let pending = false;
  const reset = () => { pending = false; };
  // A queued prompt can enter a custom-triggered run without a new before_agent_start event.
  pi.on("message_start", event => {
    if (event.message.role === "user") pending = true;
  });
  pi.on("agent_settled", (event, ctx) => {
    const notify = pending;
    reset();
    if (!notify || event.aborted || ctx.mode !== "tui" || !enabled()) return;
    const id = ctx.sessionManager.getSessionId();
    const child = ctx.sessionManager.getBranch().some(entry => {
      if (entry.type !== "custom" || entry.customType !== "subagent-assignment") return false;
      const data = entry.data as { lineage?: { child?: { sessionId?: string } } } | undefined;
      return data?.lineage?.child?.sessionId === id;
    });
    if (!child) play(ctx);
  });
  return reset;
}

export interface SoundProcess { kill(): unknown }
export type SoundRunner = (command: string, args: string[], done: (error: Error | null) => void) => SoundProcess;
const run: SoundRunner = (command, args, done) => execFile(command, args,
  { windowsHide: true, timeout: 30_000 }, done);

// SoundPlayer is Windows-only. Keep playback asynchronous and session-scoped.
export function createJobDone(runner: SoundRunner = run, platform: string = process.platform, systemRoot = process.env.SystemRoot) {
  let active: SoundProcess | undefined;
  let generation = 0;
  const stop = () => {
    generation++;
    active?.kill();
    active = undefined;
  };
  return {
    stop,
    play(options: JobDoneOptions, warn: (message: string) => void) {
      if (!options.enabled || platform !== "win32") return;
      stop();
      // Do not let Windows look for powershell.exe in the project's cwd or PATH.
      if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) {
        warn("clear-pi: Windows system directory unavailable; could not start completion sound player");
        return;
      }
      const powershell = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const current = generation;
      const path = resolve(dirname(fileURLToPath(import.meta.url)), options.soundPath);
      // Keep the path data out of PowerShell syntax, including Unicode quote characters.
      const encoded = Buffer.from(path, "utf8").toString("base64");
      const script = `$ErrorActionPreference = 'Stop'; $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); $player = [System.Media.SoundPlayer]::new($path); try { $player.PlaySync() } finally { $player.Dispose() }`;
      try {
        active = runner(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], error => {
          if (current !== generation) return;
          active = undefined;
          if (error) warn("clear-pi: could not play completion sound");
        });
      } catch {
        warn("clear-pi: could not start completion sound player");
      }
    },
  };
}
