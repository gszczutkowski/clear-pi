import {
  foregroundAnsi, getTerminalColorMode, parseColor, stripTerminalSequences,
  truncateToWidth, visibleWidth, type Component,
} from "@earendil-works/pi-tui";
import { safeTitle, type FrameOptions } from "./config.ts";
import { frameContentLine, frameWidth } from "./frame-layout.ts";

const reset = "\x1b[0m";
const upstreamAmber = "\x1b[38;2;214;158;46m";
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

/** Adopt the original pi-herdr-subagents card without copying its report renderer. */
export function subagentFrame(child: Component, options: FrameOptions, sender: string): Component {
  const title = options.title.replaceAll("{sender}", () => sender);
  const fallback = wrapFrame(child, { ...options, title }, false, "");
  let removed = false;
  let fallbackUsed = false;
  let renderedWidth = 0;
  return {
    invalidate: () => child.invalidate(),
    render(width) {
      removed = false;
      fallbackUsed = false;
      width = frameWidth(width);
      renderedWidth = width;
      if (width < 1) return [];
      const lines = child.render(width);
      const first = lines.findIndex(hasContent);
      const last = lines.findLastIndex(hasContent);
      const header = first === -1 ? "" : stripTerminalSequences(lines[first]);
      const footer = last === -1 ? "" : stripTerminalSequences(lines[last]);
      const upstreamHeader = header.startsWith("╭") && (header.startsWith("╭─ Message from ") || lines[first]?.startsWith(upstreamAmber));
      if (width < 3 || !upstreamHeader || !/^╰─*╯$/.test(footer)) {
        fallbackUsed = true;
        return fallback.render(width);
      }
      if (!options.enabled) {
        removed = true;
        return lines.slice(first + 1, last).map((line) => {
          // Remove only the boundary cells, preserving the native report's colors.
          return line.replace(/^\x1b\[[\d;]+m│\x1b\[0m/, "").replace(/\x1b\[[\d;]+m│\x1b\[0m$/, "");
        });
      }
      const color = accent(options);
      const restyled = lines.slice();
      restyled[first] = top(safeTitle(title), width, color);
      restyled[last] = bottom(width, color);
      for (let i = first + 1; i < last; i++) {
        if (isImageLine(lines[i])) continue;
        const raw = lines[i].replace(`${upstreamAmber}│${reset}`, "")
          .replace(/\x1b\[38;2;214;158;46m│\x1b\[0m$/, "");
        const content = fits(frameContentLine(raw, ""), width - 2);
        restyled[i] = `${color}│${reset}${content}${reset}${" ".repeat(width - 2 - visibleWidth(content))}${color}│${reset}`;
      }
      return restyled;
    },
    // The original report currently has no mouse actions when its borders are removed.
    handleMouse: (event) => event.x >= renderedWidth ? undefined
      : fallbackUsed ? fallback.handleMouse?.(event) : removed ? undefined : child.handleMouse?.({ ...event, width: renderedWidth }),
  };
}
