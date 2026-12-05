import assert from "node:assert/strict";
import test from "node:test";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type EditorTheme, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { PromptNavigationEditor } from "../prompt-navigation.ts";

function setup() {
  const tui = { terminal: { rows: 20 }, requestRender() {} } as unknown as TUI;
  const theme = { borderColor: (text: string) => text, selectList: {} } as EditorTheme;
  const keys = { matches: () => false } as unknown as KeybindingsManager;
  const editor = new PromptNavigationEditor(tui, theme, keys);
  const text = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
  editor.setText(text);
  return { editor, text, tui, theme, keys };
}
function click(editor: PromptNavigationEditor, lines: string[], icon: string, button = "left") {
  const y = lines.findIndex(line => line.includes(icon));
  assert.ok(y >= 0);
  const x = visibleWidth(lines[y].split(icon)[0]);
  return editor.handleMouse({ type: "click", button, x, y, width: 80, height: lines.length } as TuiMouseEvent);
}

test("jump controls reach both ends without modifying the prompt", () => {
  const { editor, text } = setup();
  let lines = editor.render(80);
  assert.match(lines[0], /─+ 󰞕  󰁝 24 more ─+/);
  assert.equal(visibleWidth(lines[0]), 80);
  assert.equal(click(editor, lines, "󰞕")?.handled, true);
  assert.equal(editor.getCursor().line, 0);
  lines = editor.render(80);
  assert.match(lines.at(-1)!, /─+ 󰞒  󰁅 24 more ─+/);
  assert.equal(click(editor, lines, "󰞒")?.handled, true);
  assert.equal(editor.getCursor().line, 29);
  assert.equal(editor.getText(), text);
});

test("working status stays in the top border and shares space with navigation when it fits", () => {
  const { editor, text, tui, theme, keys } = setup();
  const native = new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
  const working = "\x1b[32m⠋ Working\x1b[0m";
  const indicator = { renderInBorder: () => working, renderSpinnerInBorder: () => "⠋" } as Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];
  assert.equal(editor.embedWorkingStatus, true);
  for (const ed of [editor, native]) {
    ed.setWorkingStatusIndicator(indicator);
    ed.setText("short");
  }
  assert.equal(editor.render(80)[0], native.render(80)[0]);
  assert.ok(editor.render(80)[0].includes(working));

  for (const ed of [editor, native]) ed.setText(text);
  const wide = editor.render(80);
  assert.ok(wide[0].includes(working));
  assert.match(stripTerminalSequences(wide[0]), /Working.*󰞕  󰁝 24 more/);
  assert.equal(visibleWidth(wide[0]), 80);
  assert.equal(editor.render(24)[0], native.render(24)[0]);
  assert.equal(click(editor, editor.render(80), "󰞕")?.handled, true);
  assert.equal(editor.getCursor().line, 0);
});

test("page controls, right clicks, resizing and short prompts", () => {
  const { editor } = setup();
  let lines = editor.render(80);
  click(editor, lines, "󰞕", "right");
  assert.equal(editor.getCursor().line, 29);
  click(editor, lines, "󰁝");
  assert.equal(editor.getCursor().line, 23);
  lines = editor.render(80);
  click(editor, lines, "󰁅");
  assert.equal(editor.getCursor().line, 29);
  lines = editor.render(8);
  assert.ok(!lines.some(line => line.includes("󰞕")));
  assert.ok(lines.every(line => visibleWidth(line) <= 8));
  editor.setText("short");
  lines = editor.render(80);
  assert.equal(lines[0], "─".repeat(80));
  assert.equal(lines.at(-1), "─".repeat(80));
});
