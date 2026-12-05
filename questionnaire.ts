import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, rgbColor, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { safeTitle } from "./config.ts";

export interface ChoiceQuestion { question: string; options: string[]; multiple: boolean }
export const choiceIcons = { unchecked: "\u{F0131}", checked: "\u{F0C52}", radio: "\uF10C", selectedRadio: "\uF192" };
// Unlike a frame title, a question or an option must not lose its tail.
const choiceText = (text: string) => stripTerminalSequences(text)
  .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/[^\S\n]+/g, " ").toWellFormed();
// Leading/trailing space, wrapping and invisible code points aren't reliable distinctions in a terminal.
const choiceLabel = (text: string) => choiceText(text).replace(/\p{Default_Ignorable_Code_Point}/gu, "")
  .replace(/\s+/gu, " ").trim().normalize("NFC");

/** One interaction owns its selection and its rendered mouse hit regions. */
export class ChoiceForm implements Component {
  private selected = new Set<number>();
  private focus = 0;
  private hits = new Map<number, number>();
  private visibleTargets = new Set<number>();
  private scroll = 0;
  private viewport = 1;
  private revealFocus = false;
  private finished = false;
  private submitBounds: { x: number; end: number } | undefined;
  private question: ChoiceQuestion;
  private done: (answer: number[] | undefined) => void;
  private refresh: () => void;
  private height: () => number;
  private buttonColor: (text: string) => string;
  constructor(question: ChoiceQuestion, done: (answer: number[] | undefined) => void,
    refresh: () => void, height: () => number = () => 24, buttonColor: (text: string) => string = text => text) {
    this.question = question; this.done = done; this.refresh = refresh; this.height = height;
    this.buttonColor = buttonColor;
  }
  invalidate() { this.hits.clear(); this.visibleTargets.clear(); this.submitBounds = undefined; }
  private finish(answer: number[] | undefined) {
    if (!this.finished) { this.finished = true; this.done(answer); }
  }
  private activate(index: number) {
    if (this.finished) return;
    if (index === this.question.options.length) {
      if (this.selected.size) this.finish([...this.selected].sort((a, b) => a - b));
    } else if (this.question.multiple) {
      if (this.selected.has(index)) this.selected.delete(index); else this.selected.add(index);
    } else this.selected = new Set([index]);
    this.refresh();
  }
  private moveFocus(direction: number) {
    const count = this.question.options.length + 1;
    this.focus = (this.focus + count + direction) % count;
    this.revealFocus = true;
  }
  private scrollBy(lines: number) {
    this.scroll += lines;
    this.revealFocus = false;
    this.invalidate(); // Do not activate controls until the new viewport has rendered.
  }
  handleInput(data: string) {
    if (matchesKey(data, Key.escape)) this.finish(undefined);
    else if (matchesKey(data, Key.up) || matchesKey(data, Key.shift("tab"))) this.moveFocus(-1);
    else if (matchesKey(data, Key.down) || matchesKey(data, Key.tab)) this.moveFocus(1);
    else if (matchesKey(data, Key.pageUp)) this.scrollBy(-this.viewport);
    else if (matchesKey(data, Key.pageDown)) this.scrollBy(this.viewport);
    else if (matchesKey(data, Key.enter) || data === " ") {
      if (this.visibleTargets.has(this.focus)) return this.activate(this.focus);
      else this.revealFocus = true; // Don't select a hidden option or submit off-screen.
    }
    this.refresh();
  }
  handleMouse(event: TuiMouseEvent) {
    if (event.type === "wheel" && event.wheelDelta) {
      this.scrollBy(event.wheelDelta);
      this.refresh();
      return { handled: true };
    }
    const index = this.hits.get(event.y);
    if (index === undefined || event.button !== "left" || event.x < 2 || event.x >= event.width - 2) return;
    if (index === this.question.options.length && (!this.visibleTargets.has(index) || !this.submitBounds
      || event.x < this.submitBounds.x || event.x >= this.submitBounds.end)) return;
    if (event.type === "click") { this.focus = index; this.activate(index); }
    if (event.type === "press" || event.type === "release" || event.type === "click") return { handled: true, focus: true };
  }
  render(width: number) {
    this.invalidate();
    const targets: { start: number; end: number }[] = [];
    const height = this.height();
    if (width < 10 || height < 4) return [truncateToWidth("Resize to see choices · Esc cancels", width)];
    const inner = width - 4;
    const rows: { text: string; index?: number }[] = [];
    const row = (text: string, index?: number) => rows.push({ text, index });
    const wrap = (value: string, columns: number) => choiceText(value).split("\n").flatMap(line => wrapTextWithAnsi(line, columns));
    for (const text of wrap(this.question.question, inner)) row(text);
    row("");
    for (const [i, option] of this.question.options.entries()) {
      const start = rows.length;
      const checked = this.selected.has(i);
      const icon = this.question.multiple ? (checked ? choiceIcons.checked : choiceIcons.unchecked) : (checked ? choiceIcons.selectedRadio : choiceIcons.radio);
      const prefix = `${this.focus === i ? "›" : " "} ${icon} `;
      const indent = visibleWidth(prefix);
      const lines = wrap(option, inner - indent);
      for (const [line, text] of lines.entries()) row((line === 0 ? prefix : " ".repeat(indent)) + text, i);
      targets.push({ start, end: rows.length });
    }
    row("");
    if (!this.selected.size) row(this.question.multiple ? "Select at least one option" : "Select exactly one option");
    else row(`${this.selected.size} selected`);
    const buttonWidth = Math.min(10, inner);
    const buttonX = inner - buttonWidth;
    this.submitBounds = { x: 2 + buttonX, end: 2 + inner };
    const focused = this.focus === this.question.options.length;
    const button = buttonWidth === 10
      ? ["╭────────╮", focused ? "│›Submit │" : "│ Submit │", "╰────────╯"]
      : ["╭" + "─".repeat(Math.max(0, buttonWidth - 2)) + "╮", truncateToWidth("Submit", buttonWidth), "╰" + "─".repeat(Math.max(0, buttonWidth - 2)) + "╯"];
    const submitStart = rows.length;
    for (const text of button) row(" ".repeat(buttonX) + this.buttonColor(truncateToWidth(text, buttonWidth)), this.question.options.length);
    // The focus target is the label; its borders must not scroll it out of sight.
    targets.push({ start: submitStart + 1, end: submitStart + 2 });

    this.viewport = Math.max(1, height - 4);
    if (this.revealFocus) {
      const target = targets[this.focus];
      if (target.start < this.scroll || target.end > this.scroll + this.viewport) {
        this.scroll = target.end - target.start > this.viewport || target.start < this.scroll
          ? target.start : target.end - this.viewport;
      }
      this.revealFocus = false;
    }
    this.scroll = Math.max(0, Math.min(this.scroll, rows.length - this.viewport));
    const end = Math.min(rows.length, this.scroll + this.viewport);
    for (const [i, { start }] of targets.entries()) {
      if (start >= this.scroll && start < end) this.visibleTargets.add(i);
    }
    const title = this.question.multiple ? "Questionnaire" : "Choice";
    const header = end - this.scroll < rows.length ? `${title} · ${this.scroll + 1}–${end}/${rows.length}` : title;
    const lines = [truncateToWidth(`╭─ ${header} ${"─".repeat(Math.max(0, width - visibleWidth(header) - 5))}╮`, width)];
    const displayRow = (text: string) => {
      const content = truncateToWidth(text, inner);
      lines.push(`│ ${content}${" ".repeat(Math.max(0, inner - visibleWidth(content)))} │`);
    };
    for (let i = this.scroll; i < end; i++) {
      const { index, text } = rows[i];
      if (index !== undefined) this.hits.set(lines.length, index);
      displayRow(text);
    }
    displayRow("PgUp/PgDn scroll · ↑↓/Tab move · Space/Enter select · Esc cancel");
    lines.push(`╰${"─".repeat(width - 2)}╯`);
    return lines;
  }
}

export function mountQuestionnaire(pi: ExtensionAPI, enabled: boolean) {
  if (!enabled) return;
  pi.registerTool({
    name: "clear_pi_questionnaire", label: "Questionnaire / Choice",
    description: "Use for explicit user choices instead of prose. Returns submitted 1-based option numbers or cancellation (not consent).",
    parameters: Type.Object({
      question: Type.String({ minLength: 1, maxLength: 1000 }),
      options: Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { minItems: 2, maxItems: 100, uniqueItems: true }),
      multiple: Type.Boolean(),
    }),
    async execute(_id, params, signal, _update, ctx) {
      if (ctx.mode !== "tui") return { content: [{ type: "text", text: "Interactive questionnaire unavailable. Ask the user in plain text." }], details: {}, isError: true };
      if (!choiceLabel(params.question)) {
        return { content: [{ type: "text", text: "Question must contain visible text." }], details: {}, isError: true };
      }
      const labels = params.options.map(choiceLabel);
      if (labels.some(label => !label) || new Set(labels).size !== labels.length) {
        return { content: [{ type: "text", text: "Options must have nonempty, visibly distinct labels. Rephrase the options and try again." }], details: {}, isError: true };
      }
      let abort: (() => void) | undefined;
      try {
        const answer = await ctx.ui.custom<number[] | undefined>((tui, theme, _keys, done) => {
          abort = () => done(undefined);
          if (signal?.aborted) queueMicrotask(abort);
          else signal?.addEventListener("abort", abort, { once: true });
          // A centered overlay has its own height budget and cannot be clipped by dock widgets.
          return new ChoiceForm(params, done, () => tui.requestRender(), () => Math.max(1, Math.floor(tui.terminal.rows * 0.8)),
            text => theme.style(text, { fg: rgbColor(77, 163, 255) }));
        }, { overlay: true, overlayOptions: { width: "95%", minWidth: 10 },
          blocked: { kind: "question", message: safeTitle(params.question) } });
        const result = answer === undefined ? { cancelled: true } : { selected: answer.map(index => index + 1) };
        return { content: [{ type: "text", text: JSON.stringify(result) }],
          details: { cancelled: answer === undefined, selected: answer?.map(index => params.options[index]) ?? [] } };
      } finally { if (abort) signal?.removeEventListener("abort", abort); }
    },
  });
}
