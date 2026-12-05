import {
  foregroundAnsi, getTerminalColorMode, parseColor, stripTerminalSequences,
  truncateToWidth, visibleWidth, type Component,
} from "@earendil-works/pi-tui";
import { safeTitle, type FrameOptions } from "./config.ts";
import { frameContentLine, frameWidth } from "./frame-layout.ts";

const reset = "\x1b[0m";
export const isImageLine = (line: string) => /\x1b(?:_G|\]1337;File=)/.test(line);
export const hasContent = (line: string) => isImageLine(line) || stripTerminalSequences(line).trim() !== "";
const fits = (line: string, width: number) => visibleWidth(line) <= width ? line : truncateToWidth(line, width, "");
const accent = (options: FrameOptions) => foregroundAnsi(parseColor(options.color), getTerminalColorMode());

function top(title: string, width: number, color: string, suffix = ""): string {
  const label = fits(`─ ${title}${suffix} `, width - 2);
  return `${color}╭${label}${"─".repeat(width - 2 - visibleWidth(label))}╮${reset}`;
}
const bottom = (width: number, color: string) => `${color}╰${"─".repeat(width - 2)}╯${reset}`;

export const copyIcon = "\u{f018f}";
export const copiedIcon = "\uf42e";
type FrameCopy = { write: (text: string) => void; copied?: boolean; outputPad: 0 | 1 };

type Foreground = string | ((line: string) => string | undefined);

/** The native child still owns Markdown, images and body input. */
export function framed(child: Component, options: FrameOptions, foreground?: Foreground, copy?: FrameCopy): Component {
  return wrapFrame(child, options, true, foreground, copy);
}

/** The enclosing frame has already reserved the terminal's right margin. */
export function insetFrame(child: Component, options: FrameOptions, foreground?: string): Component {
  return wrapFrame(child, options, false, foreground);
}

function wrapFrame(child: Component, options: FrameOptions, reserveMargin: boolean, foreground?: Foreground, copy?: FrameCopy): Component {
  if (!options.enabled) return child;
  let inset = 0;
  let renderedWidth = 0;
  let body: readonly string[] = [];
  let bordered = false;
  let copyX = -1;
  const icon = copy?.copied ? copiedIcon : copyIcon;
  const iconWidth = visibleWidth(icon);
  const contentLine = (line: string) => frameContentLine(line, typeof foreground === "function" ? foreground(line) : foreground);
  return {
    invalidate: () => child.invalidate(),
    render(width) {
      width = reserveMargin ? frameWidth(width) : width;
      renderedWidth = width;
      inset = width >= 6 ? 2 : width >= 3 ? 1 : 0;
      bordered = false;
      copyX = -1;
      if (width < 1) return [];
      const inner = width - 2 * inset;
      body = child.render(inner);
      bordered = inset > 0 && body.some(hasContent);
      if (!bordered) return body.map((line) => isImageLine(line) ? line : fits(contentLine(line), width));
      const color = accent(options);
      const pad = inset === 2 ? " " : "";
      const title = safeTitle(options.title);
      const iconX = visibleWidth(`╭─ ${title} `);
      if (copy && iconX + iconWidth <= width - 2) copyX = iconX;
      return [top(title, width, color, copyX >= 0 ? ` ${icon}` : ""), ...body.map((raw) => {
        if (isImageLine(raw)) return raw; // Don't prepend text to image transport sequences.
        let line = contentLine(raw);
        let columns = visibleWidth(line);
        if (columns > inner) { line = truncateToWidth(line, inner, ""); columns = visibleWidth(line); }
        return `${color}│${reset}${pad}${line}${reset}${" ".repeat(inner - columns)}${pad}${color}│${reset}`;
      }), bottom(width, color)];
    },
    handleMouse(event) {
      if (copy && bordered && copyX >= 0 && event.y === 0 && event.x >= copyX && event.x < copyX + iconWidth
        && event.type === "click" && event.button === "left") {
        const text = body.filter(line => !isImageLine(line)).map(line => {
          const plain = stripTerminalSequences(frameContentLine(line));
          return (copy.outputPad && plain.startsWith(" ") ? plain.slice(1) : plain).trimEnd();
        }).join("\n").replace(/^\n+|\n+$/g, "");
        copy.write(text);
        return { handled: true };
      }
      if (!bordered) return child.handleMouse?.(event);
      const y = event.y - 1;
      const x = event.x - inset;
      const width = renderedWidth - 2 * inset;
      if (x < 0 || x >= width || y < 0 || y >= body.length) return undefined;
      return child.handleMouse?.({ ...event, x, y, width, height: body.length });
    },
  };
}
