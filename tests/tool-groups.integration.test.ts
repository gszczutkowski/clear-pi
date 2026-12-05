import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, InteractiveMode,
  SessionManager, SettingsManager, type CreateAgentSessionServicesOptions, type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, Text, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { defaultProgress, parseSettings } from "../config.ts";
import { createProgressDashboard } from "../progress.ts";
import { choiceIcons, mountQuestionnaire } from "../questionnaire.ts";
import { mountToolGroups } from "../tool-groups.ts";

const piEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
// Resolve Pi's own ESM-only provider package, including hoisted npm layouts.
const providerImport = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier, specifier === "@earendil-works/pi-ai" ? { ...context, parentURL: piEntry } : context);
  },
});
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
providerImport.deregister();

test("installed Pi 1.6.0: transcript, progress and questionnaire in the real TUI", { timeout: 15_000 }, async (t) => {
  const piVersion = JSON.parse(readFileSync(new URL("../package.json", piEntry), "utf8")).version;
  assert.equal(piVersion, "1.6.0");
  const cwd = mkdtempSync(join(tmpdir(), "clear-pi-transcript-"));
  const agentDir = join(cwd, "agent");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", () => { throw new Error("Pi transcript test must not use the network"); });
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(join(cwd, "fixture.txt"), "Real read result from fixture\n");

  let input!: (data: string) => void;
  let writes = "", columns = 100, rows = 60;
  const terminal: Terminal = {
    get columns() { return columns; }, get rows() { return rows; }, kittyProtocolActive: false,
    start(callback) { input = callback; }, stop() {}, async drainInput() {},
    write(data) { writes += data; }, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const { promise: allowFinish, resolve: finishFirstResponse } = Promise.withResolvers<void>();
  const provider = "clear-pi-fixture";
  const api = "clear-pi-fixture-stream";
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const model = { id: "fixture", name: "Fixture model", api, provider, baseUrl: "http://unused.invalid", reasoning: false,
    input: ["text" as const], cost, contextWindow: 8192, maxTokens: 1024 };
  const message = (text: string): Parameters<NonNullable<ProviderConfig["streamSimple"]>>[1]["messages"][number] & { role: "assistant" } => ({
    role: "assistant", content: [{ type: "text", text }], api, provider, model: model.id, stopReason: "stop", timestamp: Date.now(),
    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
  });
  let requests = 0;
  const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = () => {
    const stream = createAssistantMessageEventStream();
    const request = ++requests;
    const first = request === 1;
    const questionnaire = request === 4;
    void (async () => {
      const response = message("");
      stream.push({ type: "start", partial: response });
      stream.push({ type: "text_start", contentIndex: 0, partial: response });
      const text = first ? "Streaming progress" : request === 2 ? "Final answer from main branch" : "Later answer";
      response.content[0] = { type: "text", text };
      stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: response });
      if (first) {
        await allowFinish;
        response.content[0] = { type: "text", text: `${text}: reading fixture` };
        stream.push({ type: "text_delta", contentIndex: 0, delta: ": reading fixture", partial: response });
      }
      stream.push({ type: "text_end", contentIndex: 0, content: first ? `${text}: reading fixture` : text, partial: response });
      if (first || questionnaire) {
        const toolCall = first
          ? { type: "toolCall" as const, id: "read-fixture", name: "read", arguments: { path: "fixture.txt" } }
          : { type: "toolCall" as const, id: "choice-fixture", name: "clear_pi_questionnaire", arguments: {
              question: "Which fixture option?", multiple: false,
              options: Array.from({ length: 40 }, (_, i) => `Fixture option ${i + 1}`),
            } };
        response.stopReason = "toolUse";
        response.content.push(toolCall);
        stream.push({ type: "toolcall_start", contentIndex: 1, partial: response });
        stream.push({ type: "toolcall_end", contentIndex: 1, toolCall, partial: response });
      }
      stream.push({ type: "done", reason: response.stopReason === "toolUse" ? "toolUse" : "stop", message: response });
      stream.end();
    })();
    return stream;
  };

  let exerciseFallback!: (assertNative: () => void) => void;
  const settingsManager = SettingsManager.inMemory({ theme: "dark", quietStartup: true, compaction: { enabled: false } });
  const frames = parseSettings(undefined).frames;
  const resourceLoaderOptions: CreateAgentSessionServicesOptions["resourceLoaderOptions"] = {
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [(pi) => {
      pi.registerProvider(provider, { api, baseUrl: model.baseUrl, apiKey: "unused", models: [model], streamSimple });
      const dashboard = createProgressDashboard(pi, { createReader: () => async () => ({ watches: [], view: {
        title: null, tasks: [], unassigned: Array.from({ length: 20 }, (_, i) => ({
          id: `run-${i}`, name: `Operation ${i + 1}`, role: "worker", task: "Saved task", status: "SAVED", children: [],
        })),
      } }) });
      let renderProgress = () => {};
      pi.registerCommand("fixture-progress", { description: "Mount a synthetic dashboard", handler: async (_args, ctx) => {
        await dashboard.start(ctx, defaultProgress, renderProgress);
      } });
      pi.on("session_shutdown", () => dashboard.stop());
      pi.on("session_start", (_event, ctx) => {
        mountQuestionnaire(pi, true);
        ctx.ui.setFooter((tui, theme) => {
          renderProgress = () => tui.requestRender();
          const document = tui.children[0] as Container;
          const chat = document.children[2] as Container;
          const native = [chat.render, chat.handleMouse, chat.invalidate];
          const unmount = mountToolGroups(tui, theme, () => ctx.ui.getToolsExpanded(), frames);
          assert.notEqual(chat.render, native[0]);
          exerciseFallback = (assertNative) => {
            unmount();
            assert.deepEqual([chat.render, chat.handleMouse, chat.invalidate], native);
            const unknownLayout = new Text("unexpected document child", 0, 0);
            document.addChild(unknownLayout);
            try {
              mountToolGroups(tui, theme, () => ctx.ui.getToolsExpanded(), frames)();
              assert.deepEqual([chat.render, chat.handleMouse, chat.invalidate], native);
              tui.requestRender();
              assertNative();
            } finally {
              document.removeChild(unknownLayout);
            }
            tui.requestRender();
          };
          return { render: () => ["Fixture footer"], invalidate() {}, dispose: unmount };
        });
      });
      pi.registerCommand("fixture-tree", { description: "Navigate fixture tree without a summary", handler: async (id, ctx) => {
        const result = await ctx.navigateTree(id, { summarize: false });
        assert.equal(result.cancelled, false);
      } });
    }],
  };
  const manager = SessionManager.inMemory(cwd);
  manager.appendMessage({ role: "user", content: '<skill name="fixture-skill" location="/skill/SKILL.md">\nFixture skill instructions\n</skill>', timestamp: Date.now() });
  manager.appendCustomMessageEntry("subagent_ping", "Fixture native help", true, {
    name: "Fixture worker", agent: "worker", message: "Help preview\nFull request from fixture", sessionFile: "/sessions/fixture.jsonl",
  });
  const assignment = message("");
  assignment.content = [{ type: "toolCall", id: "fixture-assignment", name: "subagent", arguments: {
    name: "Reviewer", task: "Review fixture\nFull outgoing fixture message",
  } }];
  manager.appendMessage(assignment);
  manager.appendMessage({ role: "toolResult", toolCallId: "fixture-assignment", toolName: "subagent",
    content: [{ type: "text", text: "Started" }], isError: false, timestamp: Date.now() });
  manager.appendCustomMessageEntry("subagent_result", "Scout preview\nFull incoming fixture message", true, { name: "Scout" });
  manager.appendMessage({ role: "user", content: "Shared prompt", timestamp: Date.now() });
  const shared = manager.appendMessage(message("Shared answer"));
  manager.appendMessage({ role: "user", content: "Alternate branch prompt", timestamp: Date.now() });
  const alternate = manager.appendMessage(message("Alternate branch answer"));
  manager.branch(shared);
  const runtime = await createAgentSessionRuntime(async ({ sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir, settingsManager, resourceLoaderOptions });
    assert.deepEqual(services.diagnostics, []);
    const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, tools: ["read", "clear_pi_questionnaire"] });
    return { ...result, services, diagnostics: services.diagnostics };
  }, { cwd, agentDir, sessionManager: manager });
  const mode = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
  const interactive = mode as unknown as {
    renderer: { renderNow(): void; getScreenLines(): string[] };
    switchTuiMode(mode: "regular" | "fullscreen"): boolean;
  };
  const screen = () => {
    interactive.renderer.renderNow();
    return interactive.renderer.getScreenLines().map(stripTerminalSequences);
  };
  const text = () => screen().join("\n");
  const switchBranch = (id: string) => runtime.session.prompt(`/fixture-tree ${id}`);
  let main: Promise<void> | undefined;
  try {
    await mode.init();
    assert.match(writes, /\x1b\[\?1049h/);
    assert.equal(typeof exerciseFallback, "function", stripTerminalSequences(writes));
    assert.match(text(), /User prompt[\s\S]*Shared prompt[\s\S]*Agent answer[\s\S]*Shared answer/);
    assert.match(text(), /▸ Skill invoked[\s\S]*▸ I have received message from Fixture worker \(worker\): Help preview/);
    assert.doesNotMatch(text(), /Alternate branch|Fixture skill instructions|Full request from fixture/);
    assert.match(text(), /sent the message to Reviewer: Review fixture[\s\S]*received message from Scout: Scout preview/);
    const clickMessage = (label: string) => {
      const lines = screen();
      const y = lines.findIndex(line => line.includes(label));
      assert.ok(y >= 0, label);
      const x = visibleWidth(lines[y].split("▸")[0]);
      input(`\x1b[<0;${x + 1};${y + 1}M`);
      input(`\x1b[<0;${x + 1};${y + 1}m`);
    };
    clickMessage("sent the message to Reviewer");
    assert.match(text(), /Full outgoing fixture message/);
    assert.doesNotMatch(text(), /Full incoming fixture message/);
    clickMessage("received message from Scout");
    assert.match(text(), /Full incoming fixture message/);
    clickMessage("sent the message to Reviewer");
    clickMessage("received message from Scout");
    const helpY = screen().findIndex(line => line.includes("▸ I have received"));
    input(`\x1b[<0;4;${helpY + 1}M`);
    input(`\x1b[<0;4;${helpY + 1}m`);
    assert.match(text(), /▸ Skill invoked[\s\S]*▾ I have received[\s\S]*Full request from fixture/);
    assert.doesNotMatch(text(), /Fixture skill instructions/);
    input("\x0f");
    assert.match(text(), /▾ Skill invoked[\s\S]*Fixture skill instructions/);
    input("\x0f");
    assert.match(text(), /▸ Skill invoked[\s\S]*▸ I have received/);
    assert.doesNotMatch(text(), /Fixture skill instructions|Full request from fixture/);
    main = runtime.session.prompt("Main branch prompt");
    for (let retry = 0; retry < 100 && !text().includes("Streaming progress"); retry++) await delay(10);
    assert.match(text(), /Streaming progress/);
    assert.doesNotMatch(text(), /reading fixture|Final answer from main branch/);
    finishFirstResponse();
    await main;
    assert.match(text(), /▸ Streaming progress: reading fixture[\s\S]*Final answer from main branch/);
    assert.doesNotMatch(text(), /Real read result from fixture/);
    await runtime.session.prompt("Later prompt seals the main turn");
    assert.ok(screen().some((line) => line.includes("▸ Streaming progress")));

    const lines = screen();
    const y = lines.findIndex((line) => line.includes("▸ Streaming progress"));
    const x = visibleWidth(lines[y].split("▸")[0]);
    input(`\x1b[<0;${x + 1};${y + 1}M`);
    input(`\x1b[<0;${x + 1};${y + 1}m`);
    assert.match(text(), /▾ Streaming progress[\s\S]*Real read result from fixture/);
    assert.equal(requests, 3);

    const mainLeaf = manager.getLeafId();
    assert.ok(mainLeaf);
    await switchBranch(alternate);
    assert.match(text(), /User prompt[\s\S]*Alternate branch prompt[\s\S]*Alternate branch answer/);
    assert.doesNotMatch(text(), /Streaming progress|Real read result from fixture|Later prompt/);
    await switchBranch(mainLeaf);
    assert.match(text(), /▸ Streaming progress[\s\S]*Final answer from main branch/);
    assert.doesNotMatch(text(), /Real read result from fixture|Alternate branch/);
    writes = "";
    assert.equal(interactive.switchTuiMode("regular"), true);
    interactive.renderer.renderNow();
    assert.match(stripTerminalSequences(writes), /▸ Streaming progress[\s\S]*Final answer from main branch/);
    assert.equal(interactive.switchTuiMode("fullscreen"), true);
    exerciseFallback(() => {
      assert.match(text(), /Streaming progress[\s\S]*read fixture\.txt[\s\S]*Final answer from main branch/);
      assert.doesNotMatch(text(), /User prompt.*─|Agent (activity|answer).*─|[▸▾] Streaming progress|Real read result from fixture/);
    });
    input("\x0f"); // The real Ctrl+O binding still expands the native read card.
    assert.match(text(), /read fixture\.txt[\s\S]*Real read result from fixture/);

    columns = 80; rows = 24;
    await runtime.session.prompt("/fixture-progress");
    assert.match(text(), /clear-progress expand/);
    assert.match(text(), /Fixture footer/);
    const expanded = runtime.session.prompt("/clear-progress expand");
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.match(text(), /Esc close/);
      assert.match(text(), /Fixture footer/);
      input("\x1b[F"); // End in the actual overlay, not a mock component.
      assert.match(text(), /Operation 20 · saved/);
    } finally {
      input("\r");
      await expanded;
    }
    assert.match(text(), /clear-progress expand/);
    assert.match(text(), /Fixture footer/);
    assert.equal(requests, 3);

    // A tall inline form used to be clipped by the progress widget and footer,
    // while its internal viewport still considered Submit visible.
    const choice = runtime.session.prompt("Choose a fixture option");
    try {
      for (let retry = 0; retry < 100 && !text().includes("Which fixture option?"); retry++) await delay(10);
      assert.match(text(), /Which fixture option\?/);
      input(" "); // Select the first option without committing.
      assert.ok(text().includes(`${choiceIcons.selectedRadio} Fixture option 1`));
      input("\x1b[Z"); // Shift+Tab wraps focus to Submit.
      assert.match(text(), /›Submit/);

      rows = 14;
      input("\x1b[5~"); // PageUp scrolls the focused button out of view.
      assert.doesNotMatch(text(), /›Submit/);
      input("\r"); // Reveal Submit, but do not commit while it is hidden.
      const choiceLines = screen();
      const submitY = choiceLines.findIndex(line => line.includes("›Submit"));
      assert.ok(submitY >= 0, "focused Submit must appear after resize and reveal");
      assert.equal(requests, 4);
      const submitX = visibleWidth(choiceLines[submitY].split("›Submit")[0]);
      input(`\x1b[<0;${submitX + 1};${submitY + 1}M`);
      input(`\x1b[<0;${submitX + 1};${submitY + 1}m`);
      for (let retry = 0; retry < 100 && requests < 5; retry++) await delay(10);
      assert.equal(requests, 5, "clicking the visible button must submit");
      await choice;
      assert.ok(manager.getBranch().some(entry => entry.type === "message" && entry.message.role === "toolResult"
        && entry.message.toolCallId === "choice-fixture" && entry.message.content.some(block => block.type === "text"
          && block.text === '{"selected":[1]}')));
    } finally {
      await runtime.session.abort();
      await choice.catch(() => {});
    }
    rows = 24;
    assert.match(text(), /clear-progress expand/);
    assert.match(text(), /Fixture footer/);
  } finally {
    finishFirstResponse();
    await main?.catch(() => {});
    mode.stop();
    await runtime.dispose();
  }
});
