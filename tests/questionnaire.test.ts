import { test } from "node:test";
import assert from "node:assert/strict";
import { ChoiceForm, choiceIcons, mountQuestionnaire } from "../questionnaire.ts";
import { parseSettings } from "../config.ts";
import { stripTerminalSequences, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";

test("questionnaire boolean defaults and strict parsing", () => {
  assert.equal(parseSettings({}).questionnaire, true);
  assert.equal(parseSettings({ questionnaire: false }).questionnaire, false);
  assert.equal(parseSettings({ questionnaire: "false" }).questionnaire, true);
  mountQuestionnaire({ registerTool() { throw Error("disabled tool registered"); } } as any, false);
});
test("unreadable or visually duplicate labels are rejected before showing the questionnaire", async () => {
  let tool: any;
  mountQuestionnaire({ registerTool(definition: any) { tool = definition; } } as any, true);
  const ctx = { mode: "tui", ui: { custom() { assert.fail("dialog opened for ambiguous options"); } } };
  for (const options of [["A B", "A  B"], ["A B", "A\t\u001b[32mB\u001b[0m"], ["A", "A\u200b"], ["é", "e\u0301"], ["Visible", " \u001b[32m "]]) {
    const result = await tool.execute("test", { question: "Which?", options, multiple: false }, undefined, undefined, ctx);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /visibly distinct/);
  }
  for (const question of ["   ", "\u001b[32m\u200b\u001b[0m"]) {
    const result = await tool.execute("test", { question, options: ["A", "B"], multiple: false }, undefined, undefined, ctx);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /visible text/);
  }
  const options = ["A B", "AB"];
  const valid = await tool.execute("test", { question: "Which?", options, multiple: false }, undefined, undefined,
    { mode: "tui", ui: { custom: async () => [1] } });
  assert.deepEqual(valid.details, { cancelled: false, selected: ["AB"] });
  assert.deepEqual(JSON.parse(valid.content[0].text), { selected: [2] });
});

test("model results contain only one-based positions or explicit cancellation", async () => {
  let tool: any;
  mountQuestionnaire({ registerTool(definition: any) { tool = definition; } } as any, true);
  const params = { question: "Choose", options: ["First", "Second", "Third"], multiple: true };
  for (const [answer, expected] of [[[0, 2], { selected: [1, 3] }], [undefined, { cancelled: true }]] as const) {
    const result = await tool.execute("test", params, undefined, undefined, { mode: "tui", ui: { custom: async () => answer } });
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
  }
});

test("checkbox selection toggles, commits only through Submit", () => {
  let answer: number[] | undefined;
  const form = new ChoiceForm({ question: "OS?", options: ["Windows", "Linux"], multiple: true }, a => { answer = a; }, () => {});
  assert.ok(form.render(70).join("\n").includes("Select at least one option"));
  form.handleInput(" ");
  form.handleInput("\u001b[B"); form.handleInput(" ");
  assert.equal(answer, undefined);
  assert.ok(form.render(70).join("\n").includes(choiceIcons.checked));
  form.handleInput("\u001b[B"); form.handleInput("\r");
  assert.deepEqual(answer, [0, 1]);
});
test("radio selections are exclusive and mouse Submit commits", () => {
  let answer: number[] | undefined;
  const form = new ChoiceForm({ question: "OS?", options: ["Windows", "Linux"], multiple: false }, a => { answer = a; }, () => {});
  const click = (y: number, x = 3) => form.handleMouse({ type: "click", button: "left", x, y, width: 70 } as TuiMouseEvent);
  const initial = form.render(70).join("\n");
  assert.ok(initial.includes("Select exactly one option"));
  assert.ok(!initial.includes("Select at least one option"));
  click(3); click(4);
  assert.equal(answer, undefined);
  const lines = form.render(70);
  assert.equal(lines.filter(line => line.includes(choiceIcons.selectedRadio)).length, 1);
  const submitRow = lines.findIndex(line => line.includes("Submit"));
  assert.equal(lines[submitRow - 1], "│ " + " ".repeat(56) + "╭────────╮ │");
  assert.equal(lines[submitRow + 1], "│ " + " ".repeat(56) + "╰────────╯ │");
  click(submitRow, 3); // Empty space beside the button is not clickable.
  assert.equal(answer, undefined);
  click(submitRow, 60);
  assert.deepEqual(answer, [1]);
});
test("a partially visible Submit border cannot commit without its label", () => {
  let answer: number[] | undefined;
  const form = new ChoiceForm({ question: "OS?", options: ["Windows", "Linux"], multiple: false }, a => { answer = a; }, () => {}, () => 10);
  form.render(70);
  form.handleInput(" ");
  form.handleMouse({ type: "wheel", wheelDelta: 1 } as TuiMouseEvent);
  const lines = form.render(70);
  const border = lines.findIndex(line => line.includes("╭────────╮"));
  assert.ok(border >= 0);
  assert.ok(!lines.some(line => line.includes("Submit")));
  form.handleMouse({ type: "click", button: "left", x: 60, y: border, width: 70 } as TuiMouseEvent);
  assert.equal(answer, undefined);
  form.handleInput("\x1b[Z"); // Focus Submit, then scroll without rendering the new position yet.
  form.handleInput("\x1b[6~");
  form.handleInput("\r");
  assert.equal(answer, undefined);
  assert.ok(form.render(70).some(line => line.includes("›Submit")));
  form.handleInput("\r");
  assert.deepEqual(answer, [0]);
});

test("button coloring covers its borders and label without coloring the form", () => {
  const colored: string[] = [];
  const form = new ChoiceForm({ question: "OS?", options: ["Windows", "Linux"], multiple: false }, () => {}, () => {}, () => 24,
    text => { colored.push(text); return `\u001b[34m${text}\u001b[39m`; });
  const lines = form.render(70);
  assert.deepEqual(colored, ["╭────────╮", "│ Submit │", "╰────────╯"]);
  assert.equal(lines.filter(line => line.includes("\u001b[34m")).length, 3);
  assert.ok(lines.every(line => visibleWidth(line) <= 70));
});

test("empty Submit does not commit; Escape cancels; narrow render fits", () => {
  let calls = 0;
  const form = new ChoiceForm({ question: "Long question 界", options: ["a", "b"], multiple: true }, a => { assert.equal(a, undefined); calls++; }, () => {});
  form.handleInput("\t"); form.handleInput("\t"); form.handleInput("\r");
  assert.equal(calls, 0);
  for (const width of [1, 2, 5, 20, 80]) assert.ok(form.render(width).every(line => visibleWidth(line) <= width));
  form.handleInput("\u001b"); assert.equal(calls, 1);
});

test("long questions and choices expose their distinct endings without overflowing the viewport", () => {
  let answer: number[] | undefined;
  const prefix = "Common detail ".repeat(19);
  const options = [`${prefix}KEEP-BACKUP`, `${prefix}DELETE-BACKUP`];
  const question = `${"Please read this context first. ".repeat(20)}FINAL-QUESTION`;
  const form = new ChoiceForm({ question, options, multiple: false }, result => { answer = result; }, () => {}, () => 12);
  const render = () => {
    const lines = form.render(42);
    assert.ok(lines.length <= 12 && lines.every(line => visibleWidth(line) <= 42));
    return lines.map(stripTerminalSequences).join("\n");
  };
  const first = render();
  assert.doesNotMatch(first, /FINAL-QUESTION|BACKUP/);
  const seen = [first];
  for (let i = 0; i < 30; i++) {
    form.handleInput("\u001b[6~"); // PageDown
    seen.push(render());
  }
  const full = seen.join("\n");
  assert.match(full, /FINAL-QUESTION/);
  assert.match(full, /KEEP-BACKUP/);
  assert.match(full, /DELETE-BACKUP/);
  assert.equal(answer, undefined);

  form.handleInput("\t"); // Focus the second option from the bottom of the form.
  assert.match(render(), /›.*Common detail/);
  form.handleInput(" ");
  assert.match(render(), new RegExp(choiceIcons.selectedRadio));
  form.handleInput("\t");
  assert.match(render(), /›Submit/);
  form.handleInput("\u001b[5~"); // PageUp must not let Enter submit out of sight.
  assert.doesNotMatch(render(), /Submit/);
  form.handleInput("\r");
  assert.equal(answer, undefined);
  assert.match(render(), /›Submit/);
  form.handleInput("\r");
  assert.deepEqual(answer, [1]);
});

test("mouse wheel reveals wrapped option continuations and clicks map to the correct option", () => {
  let answer: number[] | undefined;
  const form = new ChoiceForm({ question: "Which?", options: ["Short", `${"Common detail ".repeat(9)}TARGET`], multiple: true },
    result => { answer = result; }, () => {}, () => 10);
  const width = 40;
  assert.doesNotMatch(form.render(width).join("\n"), /TARGET/);
  form.handleMouse({ type: "wheel", wheelDelta: 6 } as TuiMouseEvent);
  const lines = form.render(width);
  const y = lines.findIndex(line => line.includes("TARGET"));
  assert.ok(y > 0);
  form.handleMouse({ type: "click", button: "left", x: 9, y, width } as TuiMouseEvent);
  assert.equal(answer, undefined);
  form.handleInput("\t");
  assert.match(form.render(width).join("\n"), /›Submit/);
  form.handleInput("\r");
  assert.deepEqual(answer, [1]);
});
