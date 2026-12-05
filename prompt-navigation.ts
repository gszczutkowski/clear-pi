import { CustomEditor, type ExtensionContext, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, stripTerminalSequences, visibleWidth, type EditorTheme, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

type Hit = { row: number; start: number; end: number; direction: number };

/** Native editor, including paste handling, history, undo and autocomplete. */
export class PromptNavigationEditor extends CustomEditor {
  private hits: Hit[] = [];
  private borderRow = 0;

  constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
  }

  override render(width: number): string[] {
    this.hits = [];
    this.borderRow = 0;
    return super.render(width);
  }

  private navigationBorder(width: number, count: number, down: boolean): string {
    const row = this.borderRow;
    const nativeBorder = () => down ? super.renderBottomBorder(width, count) : super.renderTopBorder(width, count);
    if (count <= 0) return nativeBorder();
    const jump = down ? "󰞒" : "󰞕";
    const page = down ? "󰁅" : "󰁝";
    const label = ` ${jump}  ${page} ${count} more `;
    const size = visibleWidth(label);
    // Keep Pi's compact fallback when the full controls do not fit.
    if (size + 2 > width) return nativeBorder();
    const left = Math.floor((width - size) / 2);
    let prefix = this.borderColor("─".repeat(left));
    if (!down) {
      // Preserve Pi's styled working status; replace only the separator to its right.
      const statusBorder = super.renderTopBorder(width, 0);
      if (!stripTerminalSequences(statusBorder).endsWith("─".repeat(width - left + 1))) return nativeBorder();
      prefix = sliceByColumn(statusBorder, 0, left);
    }
    const start = left + 1;
    const direction = down ? 1 : -1;
    this.hits.push({ row, start, end: start + visibleWidth(jump), direction: direction * Number.MAX_SAFE_INTEGER });
    const pageStart = start + visibleWidth(jump) + 2;
    this.hits.push({ row, start: pageStart, end: pageStart + visibleWidth(page), direction });
    return prefix + this.borderColor(label + "─".repeat(width - left - size));
  }

  protected override renderTopBorder(width: number, hiddenLineCount: number): string {
    return this.navigationBorder(width, hiddenLineCount, false);
  }

  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    // Pi renders content between these hooks; autocomplete is appended afterwards.
    this.borderRow = Math.max(5, Math.floor(this.tui.terminal.rows * 0.3)) + 1;
    return this.navigationBorder(width, hiddenLineCount, true);
  }

  override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "click" && event.button === "left") {
      const hit = this.hits.find(hit => hit.row === event.y && event.x >= hit.start && event.x < hit.end);
      if (hit) {
        // Pi 1.6's native page navigation clamps to the first/last visual line.
        // Keep this single private host dependency guarded, rather than resetting
        // text (which would discard paste metadata and undo/history state).
        const native = this as unknown as { pageScroll?: (direction: number) => void };
        if (typeof native.pageScroll === "function") {
          native.pageScroll(hit.direction);
          this.tui.requestRender();
          return { handled: true, focus: true };
        }
      }
    }
    return super.handleMouse(event);
  }
}

export function mountPromptNavigation(ctx: ExtensionContext): void {
  if (typeof ctx.ui.setEditorComponent !== "function" || typeof ctx.ui.getEditorComponent !== "function") return;
  if (ctx.ui.getEditorComponent()) {
    ctx.ui.notify("clear-pi: prompt navigation skipped because another extension supplies an editor", "warning");
    return;
  }
  ctx.ui.setEditorComponent((tui, theme, keybindings) => new PromptNavigationEditor(tui, theme, keybindings));
}
