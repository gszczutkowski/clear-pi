import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, CustomMessageComponent, getMarkdownTheme, initTheme, SkillInvocationMessageComponent, ToolExecutionComponent, UserMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, foregroundAnsi, getCapabilities, getTerminalColorMode, parseColor, setCapabilities, stripTerminalSequences, Text, visibleWidth, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { mountToolGroups } from "../tool-groups.ts";
import { parseSettings, type Settings, type TranscriptIcons } from "../config.ts";

initTheme("dark", false);
const theme = { fg: (_token: string, text: string) => text } as Theme;
const width = 80;

function setup(arrowTheme = theme) {
  const chat = new Container();
  const document = new Container();
  for (const child of [new Container(), new Container(), chat]) document.addChild(child);
  const ui = Object.assign(new Container(), { requests: 0, requestRender() { this.requests++; } });
  ui.addChild(document);
  const tui = ui as unknown as TUI;
  let globalExpanded = false;
  const mount = (frames?: Settings["frames"], icons?: TranscriptIcons, roles?: Settings["progressIcons"]["roles"]) =>
    mountToolGroups(tui, arrowTheme, () => globalExpanded, frames, icons, undefined, undefined, undefined, undefined, roles);
  const setGlobal = (expanded: boolean) => {
    globalExpanded = expanded;
    for (const row of chat.children) if (row instanceof ToolExecutionComponent || row instanceof SkillInvocationMessageComponent
      || row instanceof CustomMessageComponent) row.setExpanded(expanded);
  };
  let nextId = 0;
  const tool = (name: string, args: Record<string, unknown>) => {
    const row = new ToolExecutionComponent(name, String(++nextId), args, {}, undefined, tui, process.cwd());
    row.setExpanded(globalExpanded);
    chat.addChild(row);
    return row;
  };
  const assistant = (text = "", thinking = "") => {
    const row = new AssistantMessageComponent();
    const content = [
      ...(thinking ? [{ type: "thinking", thinking }] : []),
      ...(text ? [{ type: "text", text }] : []),
    ];
    row.updateContent({ content, stopReason: "stop" } as Parameters<typeof row.updateContent>[0]);
    chat.addChild(row);
    return row;
  };
  const render = (columns = width) => ui.render(columns).map((line) => stripTerminalSequences(line).trimEnd());
  const mouse = (y: number, overrides: Partial<TuiMouseEvent> = {}) => ui.handleMouse({
    type: "click", button: "left", x: 0, y, screenX: 0, screenY: y,
    width, height: render().length, shift: false, alt: false, ctrl: false, ...overrides,
  });
  return { chat, ui, tui, mount, setGlobal, tool, assistant, render, mouse };
}
const headings = (lines: string[]) => lines.filter((line) => /^[▸▾]/u.test(line));

test("copy icons change independently and survive cached fragments and resizing", async () => {
  const { chat, tui, assistant, render, mouse } = setup();
  const copied: string[] = [];
  const cleanup = mountToolGroups(tui, theme, () => false, parseSettings(undefined).frames,
    undefined, undefined, undefined, async text => { copied.push(text); });
  chat.addChild(new UserMessageComponent("First prompt"));
  assistant("First answer");
  const unrelatedPrompt = new UserMessageComponent("Unrelated prompt");
  chat.addChild(unrelatedPrompt);
  const unrelatedAnswer = assistant("Unrelated answer");
  chat.addChild(new UserMessageComponent("Next prompt"));
  assistant("Next answer");
  render(); // Populate both historical caches before observing the copy repaint.
  const promptRenders = trackRenders(unrelatedPrompt), answerRenders = trackRenders(unrelatedAnswer);
  const clickTitle = (title: string) => {
    const y = render().findIndex(line => line.includes(title));
    assert.equal(mouse(y, { x: visibleWidth(`╭─ ${title} `) })?.handled, true);
  };
  clickTitle("User prompt");
  assert.match(render().join("\n"), /User prompt \u{f018f}/u);
  await Promise.resolve();
  assert.match(render().join("\n"), /User prompt \uf42e/);
  assert.match(render().join("\n"), /Agent answer \u{f018f}/u);
  clickTitle("Agent answer");
  await Promise.resolve();
  assert.match(render().join("\n"), /Agent answer \uf42e/);
  assert.deepEqual([promptRenders(), answerRenders()], [0, 0], "copy keeps unrelated historical fragments cached");
  assert.match(render(60).join("\n"), /User prompt \uf42e/);
  assert.match(render().join("\n"), /Agent answer \uf42e/);
  assert.equal(copied.length, 2);
  assert.ok(copied[0].includes("First prompt"));
  assert.ok(copied[1].includes("First answer"));
  cleanup();
});

test("a late failure notice follows the copyable answer and stays expandable in cached history", async (t) => {
  const { chat, tui, assistant, tool, render, mouse } = setup();
  const copied: string[] = [];
  let expanded = false;
  t.after(mountToolGroups(tui, theme, () => expanded, parseSettings(undefined).frames,
    undefined, undefined, undefined, async text => { copied.push(text); }));
  chat.addChild(new UserMessageComponent("Check the fixture"));
  assistant("Running checks");
  chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent_result", display: true,
    timestamp: 0, content: "Mid-turn report", details: { name: "Scout" } }));
  assistant("Verifying the report");
  tool("read", { path: "fixture.txt" });
  const answerRenders = trackRenders(assistant("The check is complete."));
  const text = () => render().join("\n");
  assert.match(text(), /Agent answer \u{f018f}[\s\S]*The check is complete\./u);

  chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent-notify", display: true, timestamp: 0,
    content: "Late failure details", details: { runs: [{ agent: "worker", status: "failed" }] } }));
  const withNotice = text();
  assert.deepEqual(render().flatMap(line => /^╭─ (.*?) ─/.exec(line)?.[1] ?? []),
    ["User prompt \u{f018f}", "Agent activity", "Agent answer \u{f018f}", "󰢻 worker"]);
  assert.match(withNotice, /Agent activity[\s\S]*Running checks[\s\S]*│ │ ▸ .*Mid-turn report[\s\S]*Verifying the report[\s\S]*Agent answer[\s\S]*The check is complete\.[\s\S]*│ ▸ worker failed/);
  assert.doesNotMatch(withNotice, /Late failure details/);

  chat.addChild(new UserMessageComponent("Next prompt"));
  const sealed = text();
  const cached = answerRenders();
  assert.equal(text(), sealed);
  assert.equal(answerRenders(), cached);
  const click = (label: string, x: number) => mouse(render().findIndex(line => line.includes(label)), { x });
  assert.equal(click("Agent answer", visibleWidth("╭─ Agent answer "))?.handled, true);
  await Promise.resolve();
  assert.deepEqual(copied, ["The check is complete."]);
  assert.match(text(), /Agent answer \uf42e/);
  assert.equal(click("▸ worker failed", 2)?.handled, true);
  assert.match(text(), /▾ worker failed[\s\S]*Late failure details/);
  assert.match(text(), /▸ .*Mid-turn report/);
  expanded = true;
  assert.match(text(), /▾ .*Mid-turn report[\s\S]*Late failure details/);
  expanded = false;
  assert.equal(text(), sealed.replace("Agent answer \u{f018f}", "Agent answer \uf42e"));
});

test("replayed notices without a recorded wake do not split activity on a plain stop", (t) => {
  const { chat, assistant, mount, render } = setup();
  chat.addChild(new UserMessageComponent("Original prompt"));
  assistant("Work before notice");
  chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent-notify", display: true, timestamp: 0,
    content: "Completion details", details: { runs: [{ agent: "worker", status: "failed" }] } }));
  assistant("Work after notice");
  assistant("Only final answer");
  t.after(mount(parseSettings(undefined).frames));
  const lines = render();
  assert.deepEqual(lines.flatMap(line => /^╭─ (.*?) ─/.exec(line)?.[1] ?? []),
    ["User prompt \u{f018f}", "Agent activity", "Agent answer \u{f018f}"]);
  assert.match(lines.join("\n"), /Agent activity[\s\S]*Work before notice[\s\S]*│ │ ▸ worker failed[\s\S]*Work after notice[\s\S]*Agent answer[^\n]*\n[^\n]*Only final answer/);
});

test("copy preserves code indentation with or without Pi output padding", async () => {
  const { chat, tui, render, mouse } = setup();
  const copied: string[] = [];
  const cleanup = mountToolGroups(tui, theme, () => false, parseSettings(undefined).frames,
    undefined, undefined, undefined, async text => { copied.push(text); });
  const source = "```py\nif True:\n print(1)\n```";
  const markdownTheme = { ...getMarkdownTheme(), codeBlockIndent: "" };
  const prompt = new UserMessageComponent(source, markdownTheme, 0);
  const answer = new AssistantMessageComponent(undefined, false, markdownTheme, undefined, 0);
  answer.updateContent({ content: [{ type: "text", text: source }], stopReason: "stop" } as Parameters<typeof answer.updateContent>[0]);
  chat.addChild(prompt);
  chat.addChild(answer);
  chat.addChild(new UserMessageComponent("Next prompt")); // Exercise cached historical frames.
  try {
    for (const padding of [0, 1]) {
      prompt.setOutputPad(padding);
      answer.setOutputPad(padding);
      for (const title of ["User prompt", "Agent answer"]) {
        const y = render().findIndex(line => line.includes(title));
        assert.equal(mouse(y, { x: visibleWidth(`╭─ ${title} `) })?.handled, true);
        await Promise.resolve();
      }
    }
    assert.deepEqual(copied, [source, source, source, source]);
  } finally { cleanup(); }
});

test("failed clipboard writes leave a retryable icon and report the error", async () => {
  const { chat, tui, render, mouse } = setup();
  let errors = 0;
  const attempts: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const cleanup = mountToolGroups(tui, theme, () => false, parseSettings(undefined).frames,
    undefined, undefined, undefined, () => new Promise<void>((resolve, reject) => attempts.push({ resolve, reject })),
    () => { errors++; });
  try {
    chat.addChild(new UserMessageComponent("Prompt"));
    const click = () => {
      const y = render().findIndex(line => line.includes("User prompt"));
      assert.equal(mouse(y, { x: visibleWidth("╭─ User prompt ") })?.handled, true);
    };
    click();
    click(); // Don't send overlapping writes for the same frame.
    assert.equal(attempts.length, 1);
    attempts[0].reject(new Error("clipboard unavailable"));
    await Promise.resolve();
    assert.equal(errors, 1);
    assert.match(render().join("\n"), /User prompt \u{f018f}/u);
    click();
    attempts[1].resolve();
    await Promise.resolve();
    assert.match(render().join("\n"), /User prompt \uf42e/);
    click();
    attempts[2].reject(new Error("clipboard unavailable again"));
    await Promise.resolve();
    assert.equal(errors, 2);
    assert.match(render().join("\n"), /User prompt \u{f018f}/u);
  } finally { cleanup(); }
});

test("framed activity removes blank rows and maps clicks back to native rows", () => {
  const { mount, assistant, tool, render, mouse } = setup();
  assistant("First paragraph\n\nSecond paragraph");
  tool("read", { path: "fixture.ts" });
  const cleanup = mount(parseSettings(undefined).frames);
  const lines = render();
  const top = lines.findIndex(line => line.includes("Agent activity"));
  const bottom = lines.findIndex((line, index) => index > top && line.includes("╰"));
  assert.ok(top >= 0 && bottom > top);
  const body = lines.slice(top + 1, bottom);
  assert.ok(body.some(line => line.includes("First paragraph")));
  assert.ok(body.some(line => line.includes("Second paragraph")));
  assert.ok(body.every(line => line.replace(/[│ ]/g, "").length > 0));
  const title = lines.findIndex(line => line.includes("First paragraph"));
  assert.equal(mouse(title, { x: 2 })?.handled, true);
  assert.ok(render().some(line => line.includes("fixture.ts")));
  cleanup();
});

test("messages share activity in order and expand independently from ordinary tools", () => {
  const { chat, mount, assistant, tool, render, mouse, setGlobal } = setup();
  assistant("Before communication");
  tool("subagent", { name: "Worker", task: "Initial assignment\nHidden assignment detail" });
  chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent_result", display: true,
    timestamp: 0, content: "Incoming report\nHidden report detail", details: { name: "Scout" } }));
  tool("subagent_resume", { name: "Reviewer", sessionPath: "/fixture", message: "Follow-up\nHidden follow-up detail" });
  tool("caller_ping", { message: "Need decision\nHidden decision detail" });
  tool("bash", { command: "echo ordinary" });
  const cleanup = mount(parseSettings(undefined).frames);
  let text = render().join("\n");
  assert.equal(render().filter(line => line.startsWith("╭")).length, 1);
  assert.deepEqual(render().flatMap(line => /^│ ╭─ ([^─]+) ─/.exec(line)?.[1] ?? []),
    ["󰢻 Worker", "󰆌 Scout", "󰛐 Reviewer", "󱙺 Parent"]);
  assert.match(text, /Before communication[\s\S]*sent the message to Worker: Initial assignment[\s\S]*received message from Scout: Incoming report[\s\S]*sent the message to Reviewer: Follow-up[\s\S]*sent the message to Parent: Need decision/);
  assert.doesNotMatch(text, /Hidden|echo ordinary/);
  const click = (name: string) => mouse(render().findIndex(line => line.includes(name)), { x: 4 });
  assert.equal(click("received message from Scout")?.handled, true);
  text = render().join("\n");
  assert.match(text, /Hidden report detail/);
  assert.doesNotMatch(text, /Hidden assignment|Hidden follow-up|echo ordinary/);
  assert.equal(click("sent the message to Reviewer")?.handled, true);
  assert.match(render().join("\n"), /Hidden follow-up detail/);
  setGlobal(true);
  assert.match(render().join("\n"), /Hidden assignment detail[\s\S]*Hidden report detail[\s\S]*Hidden follow-up detail[\s\S]*Hidden decision detail[\s\S]*echo ordinary/);
  setGlobal(false);
  assert.doesNotMatch(render().join("\n"), /Hidden|echo ordinary/);
  cleanup();
});

test("communication failures remain visible and expandable, and peer identities are distinct", () => {
  const { chat, tool, mount, render, mouse, setGlobal } = setup();
  tool("subagent", { name: "Alpha", agent: "worker", task: "Launch task" }).updateResult({
    content: [{ type: "text", text: "Launch denied" }], isError: true });
  tool("subagent_resume", { sessionPath: "/private/session.jsonl", message: "Continue task" }).updateResult({
    content: [{ type: "text", text: "Session unavailable" }], isError: true });
  for (const name of ["Alpha", "Beta"]) chat.addChild(new CustomMessageComponent({ role: "custom",
    customType: "subagent_result", content: "Report", display: true, timestamp: 0, details: { name, agent: "worker" } }));
  const cleanup = mount(parseSettings(undefined).frames);
  assert.match(render().join("\n"), /failed to send the message to Alpha: Launch task \[failed\]/);
  assert.match(render().join("\n"), /failed to send the message to Subagent: Continue task \[failed\]/);
  assert.match(render().join("\n"), /received message from Alpha \(worker\)[\s\S]*received message from Beta \(worker\)/);
  assert.match(render().join("\n"), /╭─ 󰢻 Alpha [─]+╮[\s\S]*╭─ 󰢻 Beta [─]+╮/);
  assert.doesNotMatch(render().join("\n"), /private\/session|Launch denied|Session unavailable/);
  mouse(render().findIndex(line => line.includes("failed to send the message to Alpha")), { x: 4 });
  assert.match(render().join("\n"), /Launch denied/);
  setGlobal(true);
  assert.match(render().join("\n"), /Session unavailable/);
  cleanup();
});

test("uses visible progress as independent headings and merges intervening tool-only rounds", () => {
  const { chat, ui, mount, tool, assistant, render, mouse } = setup();
  chat.addChild(new Text("User prompt", 0, 0));
  assistant("Patching setExpanded sync");
  const bash = tool("bash", { command: "echo one" });
  const cleanup = mount();
  bash.updateResult({ content: [{ type: "text", text: "First command result" }] });
  assistant();
  tool("read", { path: "README.md" }).updateResult({ content: [{ type: "text", text: "File contents" }] });
  assistant("", "Checking loader return types");
  tool("bash", { command: "echo two" }).updateResult({ content: [{ type: "text", text: "Example failure" }], isError: true });
  assistant();
  tool("bash", { command: "echo three" });
  assistant("Improving cleanup test");
  assistant("Saving milestone");
  tool("write", { path: "note.md" });
  assistant("Final answer");

  assert.deepEqual(render(), ["User prompt", "", "▸ Patching setExpanded sync", "▸ Checking loader return types",
    " Improving cleanup test", "▸ Saving milestone", "", " Final answer"]);
  assert.equal(mouse(2, { type: "wheel", button: "none", wheelDelta: 1 }), undefined);
  assert.equal(mouse(2, { button: "right" }), undefined);
  assert.equal(mouse(2, { x: 70 }), undefined);
  const requestsBeforeClick = ui.requests;
  assert.equal(mouse(2)?.handled, true);
  assert.equal(ui.requests, requestsBeforeClick + 1);
  let lines = render();
  assert.deepEqual(headings(lines), ["▾ Patching setExpanded sync", "▸ Checking loader return types", "▸ Saving milestone"]);
  assert.match(lines.join("\n"), /echo one[\s\S]*First command result[\s\S]*README\.md[\s\S]*File contents/);
  assert.doesNotMatch(lines.join("\n"), /echo two|Example failure/);
  assert.equal(mouse(lines.indexOf("▸ Checking loader return types"))?.handled, true);
  assert.equal(mouse(2)?.handled, true);
  lines = render();
  assert.deepEqual(headings(lines), ["▸ Patching setExpanded sync", "▾ Checking loader return types", "▸ Saving milestone"]);
  assert.match(lines.join("\n"), /echo two[\s\S]*Example failure[\s\S]*echo three/);
  assert.doesNotMatch(lines.join("\n"), /echo one|note\.md/);
  cleanup();
});

test("streaming updates stay in native cards and a heading can appear after a tool", () => {
  const { mount, tool, assistant, render, mouse } = setup();
  const cleanup = mount();
  const update = assistant();
  const row = tool("bash", { command: "echo before" });
  row.updateArgs({ command: "echo after" });
  row.markExecutionStarted();
  row.updateResult({ content: [{ type: "text", text: "Partial output" }] }, true);
  assert.deepEqual(render(), ["▸ AI tools"]);
  assert.equal(mouse(0)?.handled, true);
  assert.match(render().join("\n"), /echo after[\s\S]*Partial output/);
  update.updateContent({ content: [{ type: "text", text: "Running checks" }], stopReason: "stop" } as Parameters<typeof update.updateContent>[0]);
  row.updateResult({ content: [{ type: "text", text: "Complete output" }] });
  const resultIndex = render().findIndex((line) => line.includes("Complete output"));
  assert.ok(resultIndex > 0);
  assert.equal(mouse(resultIndex)?.handled, true);
  assert.deepEqual(headings(render()), ["▾ Running checks"]);
  assert.equal(mouse(1)?.handled, true);
  assert.deepEqual(render(), ["", "▸ Running checks"]);
  cleanup();
});

test("global expansion resets local overrides and rebuilds do not retain them", () => {
  const { chat, mount, setGlobal, tool, render, mouse } = setup();
  const cleanup = mount();
  tool("bash", { command: "echo first" });
  assert.equal(mouse(0)?.handled, true);
  tool("bash", { command: "echo next" });
  assert.deepEqual(headings(render()), ["▾ AI tools"]);
  assert.match(render().join("\n"), /echo next/);
  setGlobal(true);
  assert.deepEqual(headings(render()), ["▾ AI tools"]);
  assert.equal(mouse(0)?.handled, true);
  assert.deepEqual(render(), ["▸ AI tools"]);
  setGlobal(false);
  setGlobal(true);
  assert.deepEqual(headings(render()), ["▾ AI tools"]);
  assert.equal(mouse(0)?.handled, true);

  chat.clear();
  tool("bash", { command: "echo new branch" });
  assert.deepEqual(headings(render()), ["▾ AI tools"]);
  assert.match(render().join("\n"), /echo new branch/);
  assert.doesNotMatch(render().join("\n"), /echo first/);
  cleanup();
});

test("narrow headers fit, unmount restores native methods, and unknown layouts do nothing", () => {
  const { chat, tui, mount, tool, render, mouse } = setup();
  const row = tool("bash", { command: "echo original" });
  const originals = [chat.render, chat.handleMouse, chat.invalidate, row.setExpanded];
  const cleanup = mount();
  for (let columns = 0; columns <= width; columns++) {
    const lines = render(columns);
    assert.equal(lines.length, columns === 0 ? 0 : 1);
    for (const line of lines) assert.ok(visibleWidth(line) <= columns);
  }
  assert.equal(mouse(0)?.handled, true);
  cleanup();
  cleanup();
  assert.deepEqual([chat.render, chat.handleMouse, chat.invalidate, row.setExpanded], originals);
  assert.match(render().join("\n"), /echo original/);
  assert.deepEqual(headings(render()), []);
  tui.children.unshift(new Text("Unexpected layout", 0, 0));
  const ignored = mount();
  assert.equal(chat.render, originals[0]);
  ignored();
});

test("only visible lines become titles, and groups do not cross user messages", () => {
  const { chat, mount, tool, assistant, render, mouse } = setup();
  const cleanup = mount();
  const hidden = assistant("", "Hidden thinking");
  hidden.setHiddenThinkingLabel("");
  hidden.setHideThinkingBlock(true);
  tool("bash", { command: "echo hidden" });
  chat.addChild(new Text("Next prompt", 0, 0));
  assistant("First line\n\n**Second line** with Unicode 🧪");
  tool("bash", { command: "echo visible" });
  const lines = render();
  assert.deepEqual(headings(lines), ["▸ AI tools", "▸ Second line with Unicode 🧪"]);
  assert.ok(lines.includes(" First line"));
  assert.doesNotMatch(lines.join("\n"), /Hidden thinking/);
  assert.equal(mouse(lines.indexOf("▸ Second line with Unicode 🧪"))?.handled, true);
  assert.match(render().join("\n"), /echo visible/);
  assert.doesNotMatch(render().join("\n"), /echo hidden/);
  cleanup();
});

test("non-expandable activity has a marker and three-column hanging indent", () => {
  const { mount, assistant, tool, render, mouse } = setup();
  const cleanup = mount(parseSettings(undefined).frames);
  assistant("Reading relevant docs");
  assistant("Usunę te komendy, zaktualizuję dokumentację i testy. Automatyczne odświeżanie limitów pozostanie bez zmian.");
  assistant("Running tests");
  tool("bash", { command: "npm test" });
  assistant("Done");
  try {
    const lines = render(48);
    const start = lines.findIndex(line => line.includes("\uF449 Usunę"));
    assert.ok(start >= 0);
    assert.ok(lines.some(line => line.includes("\uF449 Reading relevant docs")));
    assert.match(lines[start + 1], /^│ {3}\S/); // Two-column hanging indent plus frame padding.
    assert.match(lines[start + 2], /^│ {3}\S/);
    assert.ok(lines.some(line => line.includes("▸ Running tests")));
    assert.ok(lines.every(line => visibleWidth(line) <= 48));
    assert.equal(mouse(start, { x: 2 })?.handled, undefined);
    assert.ok(lines.some(line => line.includes("Done") && !line.includes("\uF449")));
  } finally { cleanup(); }
});

test("streaming activity keeps markers and puts a new tool arrow on the first wrapped line", () => {
  const { mount, assistant, tool, render, mouse } = setup();
  const cleanup = mount(parseSettings(undefined).frames);
  try {
    assistant("Reading relevant docs");
    const message = "Usunę te komendy, zaktualizuję dokumentację i testy. Automatyczne odświeżanie limitów oraz /clear-progress pozostaną bez zmian.";
    const pending = assistant(message);
    pending.updateContent({ content: [{ type: "text", text: message },
      { type: "toolCall", id: "pending", name: "bash", arguments: { command: "npm test" } }],
      stopReason: "toolUse" } as Parameters<typeof pending.updateContent>[0], true);
    let lines = render();
    assert.ok(lines.some(line => line.includes("\uF449 Reading relevant docs")));
    assert.ok(lines.some(line => line.includes("\uF449 Usunę")));
    tool("bash", { command: "npm test" });
    lines = render();
    const title = lines.findIndex(line => line.includes("▸ Usunę"));
    assert.ok(title >= 0);
    assert.match(lines[title + 1], /^│ {3}\S/);
    assert.ok(!lines[title + 1].includes("▸"));
    assert.ok(lines.some(line => line.includes("\uF449 Reading relevant docs")));
    assert.equal(mouse(title, { x: 2 })?.handled, true);
    lines = render();
    assert.ok(lines.some(line => line.includes("▾ Usunę")));
    assert.ok(lines.some(line => line.includes("npm test")));
    assert.ok(lines.every(line => visibleWidth(line) <= width));
  } finally { cleanup(); }
});

test("framed activity renders natively once at the wrapping width and routes mouse against that layout", (t) => {
  const { mount, assistant, tool, render, mouse } = setup();
  const cleanup = mount(parseSettings(undefined).frames);
  t.after(cleanup);
  assistant("Getting started");
  const activity = assistant("Checking " + "the configured output width ".repeat(6));
  const nativeRender = t.mock.method(activity, "render");
  const nativeMouse = t.mock.method(activity, "handleMouse");
  tool("bash", { command: "npm test" });
  const lines = render();
  const title = lines.findIndex((line) => line.includes("▸ Checking"));
  assert.ok(title >= 0);
  // Two outer margin cells, four border/padding cells, and one marker column.
  const nativeWidth = width - 7;
  assert.deepEqual(nativeRender.mock.calls.map(({ arguments: [columns] }) => columns), [nativeWidth]);
  assert.match(lines[title + 1], /^│ {3}\S/);
  mouse(title + 1, { x: 5 });
  assert.deepEqual(nativeMouse.mock.calls.map(({ arguments: [event] }) => [event.x, event.y, event.width]), [[2, 2, nativeWidth]]);
  assert.equal(mouse(title, { x: 2 })?.handled, true);
  assert.match(render().join("\n"), /▾ Checking[\s\S]*npm test/);
});

test("custom transcript icons decorate framed activity, thinking, and tool toggles", (t) => {
  for (const activity of ["*", ""]) {
    const { mount, assistant, tool, render, mouse } = setup();
    const cleanup = mount(parseSettings(undefined).frames, { activity, expanded: "v", collapsed: ">" });
    t.after(cleanup);
    tool("bash", { command: "echo fallback" });
    assistant("Standalone update");
    assistant("Expandable update");
    tool("bash", { command: "echo inline" });
    assistant("Done", "Final check");
    const lines = render();
    const expectedMarker = activity || " ";
    assert.ok(lines.some((line) => line.includes(`│ ${expectedMarker} Standalone update`)));
    assert.ok(lines.some((line) => line.includes(`│ ${expectedMarker} Final check`)));
    assert.doesNotMatch(lines.join("\n"), /[▸▾\uF449]/u);
    assert.equal(mouse(lines.findIndex((line) => line.includes("> Agent research")), { x: 2 })?.handled, true);
    assert.equal(mouse(render().findIndex((line) => line.includes("> Expandable update")), { x: 2 })?.handled, true);
    assert.match(render().join("\n"), /v Agent research[\s\S]*echo fallback[\s\S]*v Expandable update[\s\S]*echo inline/);
  }
});

test("custom arrows also work without frames", (t) => {
  const { mount, assistant, tool, render, mouse } = setup();
  t.after(mount(undefined, { activity: "*", expanded: "v", collapsed: ">" }));
  tool("bash", { command: "echo fallback" });
  assistant("Expandable update");
  tool("bash", { command: "echo inline" });
  assert.deepEqual(render(), ["> AI tools", "", "> Expandable update"]);
  assert.equal(mouse(2)?.handled, true);
  assert.match(render().join("\n"), /v Expandable update[\s\S]*echo inline/);
});

test("an image-first activity keeps raw transport and a separate clickable tool heading", (t) => {
  const { mount, assistant, tool, render, ui, mouse } = setup();
  t.after(mount(parseSettings(undefined).frames));
  const image = "\x1b_Ga=T;fixture\x1b\\";
  assistant("Illustrated update").render = () => ["", image, " Native caption"];
  tool("bash", { command: "echo result" });
  const raw = ui.render(width);
  assert.ok(raw.includes(image));
  assert.match(render().join("\n"), /\uF449 Native caption[\s\S]*▸ Agent research/);
  assert.equal(raw.filter((line) => line.includes("▸")).length, 1);
  assert.equal(mouse(raw.findIndex((line) => line.includes("▸ Agent research")), { x: 2 })?.handled, true);
  assert.match(render().join("\n"), /▾ Agent research[\s\S]*echo result/);
});

test("frames prompt, grouped activity, and answer; preserves mouse coordinates", () => {
  const { chat, ui, mount, tool, assistant, render, mouse } = setup();
  const frames = parseSettings(undefined).frames;
  const cleanup = mount(frames);
  chat.addChild(new UserMessageComponent("Check the project 🧪"));
  assistant("Running checks");
  tool("bash", { command: "echo first" }).updateResult({ content: [{ type: "text", text: "Done" }] });
  assistant();
  tool("bash", { command: "echo next" });
  assistant("Everything passed", "One last check");
  chat.addChild(new UserMessageComponent("Next question"));
  assistant("Second answer");
  const lines = render();
  assert.deepEqual(lines.filter((line) => line.startsWith("╭")).map((line) => line.match(/^╭─ (.*?) ─/)?.[1]),
    ["User prompt \u{f018f}", "Agent activity", "Agent answer \u{f018f}", "User prompt \u{f018f}", "Agent answer \u{f018f}"]);
  assert.match(lines.join("\n"), /User prompt[\s\S]*Check the project[\s\S]*Agent activity[\s\S]*▸ Running checks[\s\S]*One last check[\s\S]*Agent answer[\s\S]*Everything passed/);
  const rendered = ui.render(width).filter((line) => stripTerminalSequences(line).startsWith("╭"));
  assert.equal(new Set(rendered.slice(0, 3).map((line) => line.split("╭")[0])).size, 3);
  const arrowLine = lines.findIndex((line) => line.includes("▸ Running checks"));
  assert.equal(mouse(arrowLine, { x: 0 }), undefined);
  assert.equal(mouse(arrowLine, { x: 2 })?.handled, true);
  assert.match(render().join("\n"), /▾ Running checks[\s\S]*echo first[\s\S]*echo next/);
  assert.equal(mouse(render().findIndex((line) => line.includes("Done")), { x: 5 })?.handled, true);
  for (let columns = 1; columns <= width; columns++) {
    assert.ok(ui.render(columns).every((line) => visibleWidth(line) <= columns), `overflow at ${columns}`);
  }
  cleanup();
});

test("the prompt uses terminal defaults and the activity body uses one gray, with Agent research as the first fallback", () => {
  for (const appearance of ["light", "dark"] as const) {
    const { chat, ui, mount, tool, assistant, mouse, render } = setup({ ...theme, appearance } as Theme);
    const cleanup = mount(parseSettings(undefined).frames);
    const prompt = new UserMessageComponent("Prompt body");
    chat.addChild(prompt);
    tool("bash", { command: "echo first" }).updateResult({ content: [{ type: "text", text: "First result" }] });
    const wide = assistant("Wide status");
    wide.render = columns => [`\x1b[30;47m${"x".repeat(columns)}\x1b[0m`]; // Exercise a full-width native row.
    tool("bash", { command: "echo second" });
    const lines = render();
    assert.deepEqual(lines.filter(line => line.includes("▸")).map(line => line.match(/▸ [^│]+/)?.[0].trim()), ["▸ Agent research", `▸ ${"x".repeat(72)}`]);
    assert.equal(mouse(lines.findIndex(line => line.includes("Agent research")), { x: 2 })?.handled, true);
    const gray = foregroundAnsi(parseColor(appearance === "light" ? "#595959" : "#b0b0b0"), getTerminalColorMode());
    assert.ok(gray);
    const styled = ui.render(width);
    const promptLine = styled.find(line => line.includes("Prompt body"))!;
    assert.doesNotMatch(promptLine, /\x1b\[(?:48[;:]|4[0-7]m|10[0-7]m)/);
    for (const fragment of ["▾ Agent research", "echo first", "First result", "xxxx", "▸ xxxx"]) {
      const line = styled.find(line => stripTerminalSequences(line).includes(fragment))!;
      const body = line.slice(line.indexOf("│") + 1, line.lastIndexOf("│"));
      assert.ok(body.includes(gray));
      const rest = body.replace(/\x1b\[[\d;:]*m$/, "").replaceAll(gray, ""); // Exclude the right border's color.
      assert.doesNotMatch(rest, /\x1b\[(?:[34]8[;:]|[34][0-7]m|9[0-7]m|10[0-7]m)/);
    }
    cleanup();
  }
});

test("recognized legacy reports use configured inner styles, with optional inner borders", () => {
  const { chat, mount, render, ui } = setup();
  const sunset = "\x1b[38;2;214;158;46m";
  const reset = "\x1b[0m";
  const old = (_message: unknown, { expanded }: { expanded: boolean }) => ({ invalidate() {}, render(columns: number) {
    const content = expanded ? "Full report" : "Report";
    const title = "─ Message from Resume (worker) ";
    return [`${sunset}╭${title}${"─".repeat(columns - title.length - 2)}╮${reset}`,
      `${sunset}│${reset}${content}${" ".repeat(columns - content.length - 2)}${sunset}│${reset}`,
      `${sunset}╰${"─".repeat(columns - 2)}╯${reset}`];
  } });
  const card = new CustomMessageComponent({ role: "custom", customType: "subagent_result", content: "Report", display: true,
    details: { name: "Resume", agent: "worker" }, timestamp: 0 }, old);
  chat.addChild(card);
  const { frames, progressIcons } = parseSettings({ frames: { subagentMessage: { title: "Agent: {sender}", color: "#E00078" } },
    progress: { icons: { roles: { worker: { normal: "W" } } } } });
  let cleanup = mount(frames, undefined, progressIcons.roles);
  assert.equal(render().filter((line) => line.startsWith("╭")).length, 1);
  assert.match(render().join("\n"), /Agent activity[\s\S]*│ ╭─ Agent: W Resume ─+[\s\S]*I have received message from Resume \(worker\): Report/);
  const color = foregroundAnsi(parseColor("#E00078"), getTerminalColorMode());
  assert.ok(ui.render(width).some(line => line.includes(`${color}╭─ Agent: W Resume`)));
  assert.ok(!ui.render(width).join("\n").includes(sunset));
  card.setExpanded(true);
  assert.match(render().join("\n"), /Report/);
  cleanup();
  assert.match(render().join("\n"), /Message from Resume/);
  cleanup = mount({ ...frames, subagentMessage: { ...frames.subagentMessage, enabled: false } });
  assert.match(render().join("\n"), /Agent activity[\s\S]*Report/);
  assert.doesNotMatch(render().join("\n"), /╭─ Agent:|Message from Resume/);
  cleanup();
});

test("journaled replies and single completion notices wrap at the inner width; unknown schemas stay native", async (t) => {
  const { CustomEntryComponent } = await import(new URL("./modes/interactive/components/custom-entry.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
  const { chat, mount, assistant, ui, render, mouse, setGlobal } = setup();
  const { frames, progressIcons } = parseSettings({ progress: { icons: { roles: { coordinator: { normal: "C" }, "feature-coordinator": { normal: "F" } } } } });
  const row = { type: "custom", customType: "subagent_supervisor_reply", data: {
    agent: "feature-coordinator", requestId: "request", runId: "run", childIndex: 0, createdAt: 123,
    message: "First sentence with many words.\n\nSecond sentence has no missing tail.\n\nUnsafe controls: \x1b[2J and \u202e.",
  } };
  const native = () => new Text("Unrecognized reply is native", 0, 0);
  const reply = new CustomEntryComponent(row, native);
  const nativeRenders = trackRenders(reply);
  const completion = new CustomMessageComponent({ role: "custom", customType: "subagent-notify", display: true, timestamp: 0,
    content: "Full completion details", details: { runs: [{ agent: "worker", status: "failed" }] } });
  chat.addChild(new UserMessageComponent("Question"));
  const activityRenders = trackRenders(assistant("Work before reply"));
  chat.addChild(reply);
  chat.addChild(completion);
  assistant("Work after reply");
  chat.addChild(new CustomEntryComponent({ ...row, data: { ...row.data, childIndex: "invalid" } }, native));
  chat.addChild(new UserMessageComponent("Next question"));
  t.after(mount(frames, undefined, progressIcons.roles));
  const collapsed = render().join("\n");
  assert.match(collapsed, /Work before reply[\s\S]*╭─ F feature-coordinator[\s\S]*▸ reply sent to feature-coordinator[\s\S]*╭─ 󰢻 worker[\s\S]*▸ worker failed[\s\S]*Work after reply[\s\S]*Unrecognized reply is native/);
  assert.doesNotMatch(collapsed, /First sentence|Full completion details/);
  assert.equal(nativeRenders(), 0);
  const renders = activityRenders();
  assert.equal(render().join("\n"), collapsed);
  assert.equal(activityRenders(), renders);
  const y = render().findIndex(line => line.includes("▸ reply sent"));
  for (const x of [0, 2, width - 3]) assert.equal(mouse(y, { x })?.handled, undefined);
  assert.equal(mouse(y, { x: 4 })?.handled, true);
  assert.match(render().join("\n"), /Child index: 0[\s\S]*First sentence[\s\S]*Second sentence[\s\S]*\[U\+001B\]\[2J and \[U\+202E\]/);
  assert.doesNotMatch(render().join("\n"), /Child target:|Full completion details/);
  assert.doesNotMatch(ui.render(width).join("\n"), /\x1b\[2J|\u202e/);
  const narrowWidth = 24;
  const lines = render(narrowWidth);
  const body = lines.map(line => line.replaceAll("│", " ").trim()).join(" ").replace(/\s+/g, " ");
  assert.match(body, /First sentence with many words\.[\s\S]*Second sentence has no missing tail\./);
  for (let columns = 1; columns <= width; columns++) {
    assert.ok(ui.render(columns).every(line => visibleWidth(line) <= columns), `overflow at ${columns}`);
  }
  setGlobal(true);
  assert.match(render().join("\n"), /▾ worker failed[\s\S]*Full completion details/);
  setGlobal(false);
  assert.equal(render().join("\n"), collapsed);
});

test("control notices use nested role cards in collapsed and expanded activity", (t) => {
  const { chat, mount, assistant, render, setGlobal, ui } = setup();
  const settings = parseSettings({ progress: { icons: { roles: { coordinator: { normal: "C" } } } } });
  chat.addChild(new UserMessageComponent("Question"));
  assistant("Work before notices");
  for (const type of ["needs_attention", "active_long_running"]) {
    chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent_control_notice",
      display: true, timestamp: 0, content: `Full ${type} details\nRun: fixture-run\nKeep this final sentence.`,
      details: { source: "async", event: { agent: "coordinator", type, runId: "fixture-run" } } },
    () => new Text("Native control notice fallback", 0, 0)));
  }
  assistant("Work after notices");
  chat.addChild(new UserMessageComponent("Next question"));
  t.after(mount(settings.frames, undefined, settings.progressIcons.roles));
  const collapsed = render().join("\n");
  assert.equal((collapsed.match(/╭─ Agent activity/g) ?? []).length, 1);
  assert.equal((collapsed.match(/╭─ C coordinator/g) ?? []).length, 2);
  assert.match(collapsed, /Work before notices[\s\S]*▸ coordinator needs attention[\s\S]*▸ coordinator active long running[\s\S]*Work after notices/);
  assert.doesNotMatch(collapsed, /Full needs_attention|fixture-run|Native control notice/);
  setGlobal(true);
  const expanded = render().join("\n");
  assert.match(expanded, /▾ coordinator needs attention[\s\S]*Full needs_attention details[\s\S]*Run: fixture-run[\s\S]*Keep this final sentence/);
  assert.match(expanded, /▾ coordinator active long running[\s\S]*Full active_long_running details[\s\S]*Keep this final sentence/);
  for (const columns of [1, 12, 24, width]) assert.ok(ui.render(columns).every(line => visibleWidth(line) <= columns));
  setGlobal(false);
  assert.equal(render().join("\n"), collapsed);
});

test("unknown or malformed control notices remain native", (t) => {
  const { chat, mount, render } = setup();
  t.after(mount(parseSettings(undefined).frames));
  for (const event of [undefined, null, [], "invalid", {}, { agent: "coordinator", type: "unknown" },
    { agent: "", type: "needs_attention" }, { agent: 7, type: "active_long_running" }]) {
    chat.clear();
    chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent_control_notice",
      display: true, timestamp: 0, content: "Unknown notice", details: { event } },
    () => new Text("Native control notice fallback", 0, 0)));
    assert.match(render().join("\n"), /Native control notice fallback/);
    assert.doesNotMatch(render().join("\n"), /Agent activity/);
  }
});

test("malformed supervisor request details leave the native renderer in charge", (t) => {
  const { chat, mount, render } = setup();
  t.after(mount(parseSettings(undefined).frames));
  const agent = "feature-coordinator";
  const malformed = [
    ...["id", "requestId", "replyHint", "requestBody", "runId", "childTarget"].map(key => ({ agent, [key]: 7 })),
    { agent, expectsReply: "true" }, { agent, childIndex: "0" }, { agent, childIndex: Infinity },
    { agent, reason: "unknown" }, Object.assign([], { agent }), { agent: "" },
  ];
  for (const details of malformed) {
    chat.clear();
    chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent_supervisor_request",
      display: true, timestamp: 0, content: "Malformed request text", details },
    () => new Text("Native supervisor request fallback", 0, 0)));
    const text = render().join("\n");
    assert.match(text, /Native supervisor request fallback/, JSON.stringify(details));
    assert.doesNotMatch(text, /Agent activity|feature-coordinator/);
  }
});

function trackRenders(row: { render(width: number): string[] }) {
  const original = row.render;
  let calls = 0;
  row.render = (columns) => {
    calls++;
    return original.call(row, columns);
  };
  return () => calls;
}

test("completed framed fragments reuse lines at one width while the active turn stays live", () => {
  const { chat, mount, assistant, render } = setup();
  const firstPrompt = new UserMessageComponent("Cached prompt");
  chat.addChild(firstPrompt);
  const completed = assistant("Cached historical answer", "Historical thinking");
  const promptRenders = trackRenders(firstPrompt);
  const historyRenders = trackRenders(completed);
  chat.addChild(new UserMessageComponent("Next prompt"));
  const active = assistant("Active answer draft");
  const activeRenders = trackRenders(active);
  const cleanup = mount(parseSettings(undefined).frames);
  const first = render();
  const before = [promptRenders(), historyRenders(), activeRenders()];
  assert.ok(before.every((count) => count > 0));
  assert.deepEqual(render(), first);
  assert.deepEqual([promptRenders(), historyRenders()], before.slice(0, 2));
  assert.ok(activeRenders() > before[2]);
  active.updateContent({ content: [{ type: "text", text: "Updated active answer" }], stopReason: "stop" } as Parameters<typeof active.updateContent>[0], true);
  assert.match(render().join("\n"), /Cached historical answer[\s\S]*Updated active answer/);
  assert.equal(historyRenders(), before[1]);

  const resized = render(36);
  assert.ok(resized.every((line) => visibleWidth(line) <= 36));
  assert.ok(promptRenders() > before[0]);
  assert.ok(historyRenders() > before[1]);
  const afterResize = historyRenders();
  assert.deepEqual(render(36), resized);
  assert.equal(historyRenders(), afterResize);
  completed.setHiddenThinkingLabel("Hidden label");
  completed.setHideThinkingBlock(true);
  assert.match(render(36).join("\n"), /Hidden label/);
  assert.doesNotMatch(render(36).join("\n"), /Historical thinking/);
  assert.ok(historyRenders() > afterResize);
  cleanup();
});

test("collapsed historical exchanges reuse the run while refreshing status, content and local expansion", () => {
  const { chat, mount, assistant, tool, render, mouse } = setup();
  chat.addChild(new UserMessageComponent("Historic prompt"));
  const count = trackRenders(assistant("Historic work"));
  const outgoing = tool("subagent_send", { name: "Worker", message: "Initial update" });
  const report = new CustomMessageComponent({ role: "custom", customType: "subagent_result", display: true,
    timestamp: 0, content: "Report summary\nHidden report body", details: { name: "Worker" } });
  chat.addChild(report);
  assistant("Completed answer");
  chat.addChild(new UserMessageComponent("Active prompt"));
  const cleanup = mount(parseSettings(undefined).frames);
  try {
    const first = render();
    assert.match(first.join("\n"), /Initial update \[pending\]/);
    const initial = count();
    assert.deepEqual(render(), first);
    assert.equal(count(), initial);
    outgoing.updateArgs({ name: "Worker", message: "Updated dispatch" });
    outgoing.updateResult({ content: [{ type: "text", text: "Failed" }], isError: true });
    const updated = render().join("\n");
    assert.match(updated, /Updated dispatch \[failed\]/);
    assert.doesNotMatch(updated, /Hidden report body/);
    assert.ok(count() > initial);
    const title = () => render().findIndex(line => line.includes("Report summary"));
    assert.equal(mouse(title(), { x: 4 })?.handled, true);
    assert.match(render().join("\n"), /Hidden report body/);
    assert.equal(mouse(title(), { x: 4 })?.handled, true);
    assert.doesNotMatch(render().join("\n"), /Hidden report body/);
    const cached = count();
    render();
    assert.equal(count(), cached);
  } finally { cleanup(); }
});

test("cached historical tool groups refresh theme and expansion and route mouse to native rows", () => {
  let appearance: "light" | "dark" = "dark";
  const { chat, ui, mount, setGlobal, assistant, tool, render, mouse } = setup({
    ...theme, get appearance() { return appearance; },
  } as Theme);
  const styledArrow = (hex: string) => `${foregroundAnsi(parseColor(hex), getTerminalColorMode())}▸`;
  chat.addChild(new UserMessageComponent("First historical prompt"));
  const unaffected = trackRenders(assistant("Unaffected history"));
  chat.addChild(new UserMessageComponent("Historical prompt"));
  const activity = assistant("Historical progress");
  const row = tool("bash", { command: "echo historical" });
  row.updateResult({ content: [{ type: "text", text: "Historical tool result" }] });
  chat.addChild(new UserMessageComponent("Active prompt"));
  const count = trackRenders(activity);
  const cleanup = mount(parseSettings(undefined).frames);
  assert.ok(ui.render(width).some((line) => line.includes(styledArrow("#b0b0b0"))));
  const before = count();
  ui.render(width);
  assert.equal(count(), before);
  appearance = "light";
  ui.invalidate();
  assert.ok(ui.render(width).some((line) => line.includes(styledArrow("#595959"))));
  assert.ok(count() > before);
  const afterTheme = count();
  const unaffectedBeforeClicks = unaffected();
  assert.ok(unaffectedBeforeClicks > 0);
  const header = () => render().findIndex((line) => /[▸▾] Historical progress/.test(line));
  assert.equal(mouse(header(), { x: 2 })?.handled, true);
  assert.match(render().join("\n"), /▾ Historical progress[\s\S]*Historical tool result/);
  const result = render().findIndex((line) => line.includes("Historical tool result"));
  assert.equal(mouse(result, { x: 5 })?.handled, true);
  assert.equal(mouse(header(), { x: 2 })?.handled, true);
  assert.doesNotMatch(render().join("\n"), /Historical tool result/);
  assert.ok(count() > afterTheme);
  const recached = count();
  render();
  assert.equal(count(), recached);
  assert.equal(unaffected(), unaffectedBeforeClicks); // Individual toggles must not re-render unrelated history.
  setGlobal(true);
  assert.match(render().join("\n"), /▾ Historical progress[\s\S]*Historical tool result/);
  setGlobal(false);
  assert.doesNotMatch(render().join("\n"), /Historical tool result/);
  cleanup();
});

test("expanded historical tool images remain live and preserve raw Kitty transport", () => {
  const capabilities = getCapabilities();
  setCapabilities({ ...capabilities, images: "kitty" });
  const { chat, ui, mount, assistant, tool, render, mouse } = setup();
  const cleanup = mount(parseSettings(undefined).frames);
  try {
    chat.addChild(new UserMessageComponent("Use an image"));
    assistant("Historical image progress");
    const row = tool("read", { path: "pixel.png" });
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rVgAAAAASUVORK5CYII=";
    row.updateResult({ content: [{ type: "image", mimeType: "image/png", data }] });
    chat.addChild(new UserMessageComponent("Later prompt"));
    const transport = () => ui.render(width).filter((line) => line.includes("\x1b_G"));
    assert.deepEqual(transport(), []);
    assert.equal(mouse(render().findIndex((line) => line.includes("▸ Historical image progress")), { x: 2 })?.handled, true);
    const lines = transport();
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith("\x1b_G")); // No frame, ANSI color or indentation before the sequence.
    assert.ok(lines[0].includes(data));
    row.setShowImages(false);
    assert.deepEqual(transport(), []);
    row.setShowImages(true);
    assert.equal(transport().length, 1);
  } finally {
    cleanup();
    setCapabilities(capabilities);
  }
});


test("skill and help notices expand independently by mouse and follow Ctrl+O", (t) => {
  const { chat, tui, render, mouse } = setup();
  chat.addChild(new SkillInvocationMessageComponent({ name: "release-create-notes", location: "/skill/SKILL.md",
    content: "Private skill instructions\n\nSecond paragraph", userMessage: undefined }));
  chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent_ping", display: true, timestamp: 0,
    content: "native notice", details: { name: "F10.C kontynuacja testu styku", agent: "feature-coordinator", sessionFile: "/sessions/worker.jsonl",
      message: "R2 worker exited without structured output. " + "native/regression artifact ".repeat(12) + "\nSecond line of help.", keepOpen: true } }));
  let expanded = false;
  t.after(mountToolGroups(tui, theme, () => expanded, parseSettings(undefined).frames, undefined,
    () => "Use this skill to create release notes for a system fix version."));
  const text = () => render().join("\n");
  const fitted = () => {
    for (const columns of [1, 5, 8, 20, 80, 120]) assert.ok(render(columns).every((line) => visibleWidth(line) <= columns));
  };
  fitted();
  assert.match(text(), /▸ Skill invoked[\s\S]*Name: +release-create-notes[\s\S]*Description: +Use this skill/);
  assert.match(text(), /▸ I have received message from F10.C kontynuacja testu styku/);
  assert.doesNotMatch(text(), /Private skill instructions|Second line of help|worker\.jsonl|native notice/);
  assert.doesNotMatch(text(), /Needs help|Message from/);
  const heading = (title: string) => render().findIndex((line) => line.startsWith("╭") && line.includes(title));
  assert.equal(mouse(heading("Skill invoked"), { x: width - 1 }), undefined);
  assert.equal(mouse(heading("Skill invoked"), { x: 3, button: "right" }), undefined);
  assert.equal(mouse(heading("Skill invoked"), { x: 3 })?.handled, true);
  assert.match(text(), /▾ Skill invoked[\s\S]*Instructions: +Private skill instructions[\s\S]*Second paragraph/);
  assert.match(text(), /▸ I have received/);
  assert.equal(mouse(render().findIndex(line => line.includes("▸ I have received")), { x: 4 })?.handled, true);
  assert.match(text(), /▾ I have received[\s\S]*Second line of help[\s\S]*Session: \/sessions\/worker\.jsonl/);
  assert.doesNotMatch(text(), /Preview:/);
  fitted();
  assert.equal(mouse(heading("Skill invoked"), { x: 3 })?.handled, true);
  assert.doesNotMatch(text(), /Private skill instructions/);
  assert.match(text(), /Second line of help/);
  expanded = true;
  assert.match(text(), /▾ Skill invoked[\s\S]*▾ I have received/);
  expanded = false;
  assert.match(text(), /▸ Skill invoked[\s\S]*▸ I have received/);
  assert.doesNotMatch(text(), /Private skill instructions|Second line of help/);
});

test("notice settings restore native rendering and customize titles and arrows independently", (t) => {
  const { chat, render, tui, setGlobal } = setup();
  chat.addChild(new SkillInvocationMessageComponent({ name: "skill-title", location: "/skill/SKILL.md",
    content: "Native expanded skill", userMessage: undefined }));
  chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent_ping", display: true, timestamp: 0,
    content: "Native help fallback", details: {} }));
  chat.addChild(new CustomMessageComponent({ role: "custom", customType: "subagent_ping", display: true, timestamp: 0,
    content: "Original help text", details: { name: "worker", message: "Some help" } }));
  const settings = parseSettings({ transcriptNotices: { skill: { enabled: false }, help: { title: "Assistance" } },
    transcriptIcons: { collapsed: ">", expanded: "v" } });
  t.after(mountToolGroups(tui, theme, () => false, settings.frames, settings.transcriptIcons, undefined, settings.transcriptNotices));
  assert.match(render().join("\n"), /\[skill\].*skill-title[\s\S]*Native help fallback[\s\S]*> I have received message from worker: Some help/);
  setGlobal(true);
  assert.match(render().join("\n"), /Native expanded skill/);
});
