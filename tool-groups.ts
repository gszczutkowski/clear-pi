import * as Pi from "@earendil-works/pi-coding-agent";
import { noticeCard, noticePreview, type NoticeContent } from "./notice-cards.ts";
import { Container, foregroundAnsi, getTerminalColorMode, Markdown, parseColor, stripTerminalSequences, Text, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { defaultProgressIcons, defaultTranscriptIcons, defaultTranscriptNotices, normalizeRoleKey, roleIcon, safeTitle, type Settings, type TranscriptIcons, type FrameOptions, type ProgressIcons } from "./config.ts";
import { framed, hasContent, insetFrame, isImageLine } from "./frames.ts";
const leadingMargin = /^((?:\x1b\[[\d;:]*m|\x1b\]133;[ABC]\x07)*)( {0,2})/;
const activityGray = { light: parseColor("#595959"), dark: parseColor("#b0b0b0") };

type ToolRow = Pi.ToolExecutionComponent;
// Assistant, tool, custom-message and recognized custom-entry rows are all containers in Pi 1.6.0.
type RunRow = Container;

interface Communication {
  peer: string;
  role?: string;
  text: string;
  sent?: boolean;
  headline?: string;
  metadata?: string;
}
const validReason = (reason: unknown) => reason === undefined || reason === "need_decision"
  || reason === "interview_request" || reason === "progress_update";
const readableText = (text: string) => text.replace(/\r\n/g, "\n")
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    char => `[U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}]`);

type CustomMessage = Pi.BeforeAgentStartCustomEvent["message"];
const customMessage = (row: Pi.CustomMessageComponent) =>
  (row as unknown as { message: CustomMessage & { details?: Record<string, unknown> } }).message;

function singleCompletion({ customType, content, details }: CustomMessage) {
  if (customType !== "subagent-notify" || typeof content !== "string") return;
  const runs = (details as { runs?: unknown } | undefined)?.runs;
  if (!Array.isArray(runs) || runs.length !== 1) return;
  const [run]: ({ agent?: unknown; status?: unknown } | null)[] = runs;
  if (typeof run?.agent === "string" && (run.status === "completed" || run.status === "failed" || run.status === "paused" || run.status === "stopped")) {
    return { runs, content, agent: run.agent, status: run.status };
  }
}

export function trackSubagentWakes(pi: Pi.ExtensionAPI) {
  const wakes = new WeakSet<object>();
  // Only fresh starts fire this hook. Pi reuses the saved details in this runtime; restart history has no wake signal.
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.mode !== "tui" || event.messageType !== "custom" || !event.message.display) return;
    const completion = singleCompletion(event.message);
    if (!completion) return;
    const previous = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message"
      && (entry.message.role === "assistant" || entry.message.role === "user" || entry.message.role === "toolResult"));
    if (previous?.type === "message" && previous.message.role === "assistant"
      && answerCandidate(previous.message)) wakes.add(completion.runs);
  });
  return (row: Pi.CustomMessageComponent) => {
    const { customType, details } = customMessage(row);
    return customType === "subagent-notify" && Array.isArray(details?.runs) && wakes.has(details.runs);
  };
}

// Pi 1.6.0 stores these on the native rows; match known payloads, not rendered text.
function communication(row: Container): Communication | undefined {
  if (row instanceof Pi.CustomMessageComponent) {
    const message = customMessage(row);
    const { customType, content, details } = message;
    if (customType === "subagent_result" || customType === "subagent_ping") {
      const text = customType === "subagent_ping" ? details?.message : content;
      if (typeof text === "string" && typeof details?.name === "string") {
        const role = typeof details.agent === "string" ? details.agent : undefined;
        return { peer: details.name, role, text,
          metadata: customType === "subagent_ping" && typeof details.sessionFile === "string" ? `Session: ${details.sessionFile}` : undefined };
      }
    } else if (customType === "subagent_supervisor_request" && typeof content === "string"
      && details && typeof details === "object" && !Array.isArray(details)
      && typeof details.agent === "string" && details.agent !== "" && validReason(details.reason)
      && ["id", "requestId", "replyHint", "requestBody", "runId", "childTarget"].every(key =>
        details[key] === undefined || typeof details[key] === "string")
      && (details.expectsReply === undefined || typeof details.expectsReply === "boolean")
      && (details.childIndex === undefined || Number.isFinite(details.childIndex))) {
      const action = details.reason === "interview_request" ? "asks for structured answers"
        : details.reason === "progress_update" ? "sent a progress update" : "needs a decision";
      return { peer: details.agent, text: content, headline: `${details.agent} ${action}` };
    } else if (customType === "subagent_control_notice" && typeof content === "string") {
      const event = details?.event;
      if (event && typeof event === "object" && !Array.isArray(event)) {
        const { agent, type } = event as Record<string, unknown>;
        if (typeof agent === "string" && agent !== "" && (type === "needs_attention" || type === "active_long_running")) {
          return { peer: agent, text: content, headline: `${agent} ${type.replaceAll("_", " ")}` };
        }
      }
    } else if (customType === "subagent-notify") {
      const completion = singleCompletion(message);
      if (completion) return { peer: completion.agent, text: completion.content, headline: `${completion.agent} ${completion.status}` };
    }
  } else if (row instanceof Pi.ToolExecutionComponent) {
    const { toolName: name, args } = row as unknown as { toolName: string; args?: Record<string, unknown> };
    const field = name === "subagent" && args?.action === undefined && args?.args === undefined ? "task"
      : name === "subagent_resume" || name === "subagent_send" || name === "caller_ping" ? "message" : undefined;
    const text = field && args?.[field];
    if (typeof text === "string") {
      const peer = args?.name ?? args?.agent ?? (name === "caller_ping" ? "Parent" : "Subagent");
      const role = typeof args?.agent === "string" ? args.agent : undefined;
      if (typeof peer === "string" || typeof peer === "number") return { peer: String(peer), role, text, sent: true };
    }
  } else {
    // pi-subagents journals a successful reply (including args:{action:"reply",…}) as a separate
    // native entry. The tool result itself has no recipient or child target; don't duplicate the card.
    const { entry } = row as unknown as { entry?: { type?: string; customType?: string; data?: Record<string, unknown> } };
    if (entry?.type === "custom" && entry.customType === "subagent_supervisor_reply") {
      const data = entry.data;
      if (typeof data?.agent === "string" && typeof data.message === "string" && typeof data.requestId === "string"
        && typeof data.runId === "string" && Number.isFinite(data.childIndex) && Number.isFinite(data.createdAt)
        && validReason(data.reason) && (data.childTarget === undefined || typeof data.childTarget === "string")) {
        return { peer: data.agent, text: data.message, headline: `reply sent to ${data.agent}`,
          metadata: `Request: ${data.requestId}\nRun: ${data.runId}\nChild index: ${data.childIndex}${data.childTarget ? `\nChild target: ${data.childTarget}` : ""}` };
      }
    }
  }
}

interface Exchange extends Communication {
  status: "" | " [failed]" | " [pending]";
  label?: string;
  title?: string;
  body?: Markdown;
  fields?: Text;
}
interface CachedRun {
  rows: readonly RunRow[];
  terminal: boolean;
  content: readonly (Component[] | Exchange | undefined)[];
  fragment: Component;
}
interface Group { kind: "tools"; rows: ToolRow[] }
interface Assistant {
  kind: "assistant";
  component: Pi.AssistantMessageComponent;
  lines: readonly string[];
  first: number;
  previous: boolean;
  followed?: boolean;
  group?: Group;
}

// Verified on Pi 1.6.0: both TUI modes mount [header, resources, chat] first.
// There is no public transcript factory. Leave unrecognized layouts untouched.
function findChat(tui: TUI): Container | undefined {
  const document = tui.children?.[0];
  if (!(document instanceof Container) || document.constructor !== Container || document.children.length !== 3) return;
  if (!document.children.every((child) => child.constructor === Container)) return;
  return document.children[2] as Container;
}

// Pi 1.6.0 replaces the content container's children on message, thinking and padding updates.
function assistantState(component: Pi.AssistantMessageComponent) {
  return component as unknown as {
    lastMessage?: Parameters<Pi.AssistantMessageComponent["updateContent"]>[0];
    contentContainer?: Container;
    isStreaming?: boolean;
  };
}

function snapshot(component: Component, lines: readonly string[]): Component {
  return { render: () => lines, invalidate() {}, handleMouse: (event) => component.handleMouse?.(event) };
}

function answerCandidate(message: ReturnType<typeof assistantState>["lastMessage"]): boolean {
  return !!message && !message.content.some((block) => block.type === "toolCall")
    && message.content.some((block) => block.type === "text" && block.text.trim());
}

function answerLines(component: Pi.AssistantMessageComponent, part: "thinking" | "answer"): Component {
  let start = 0;
  let height = 0;
  return {
    invalidate() {},
    render(width) {
      const lines = component.render(width);
      height = lines.length;
      const children = assistantState(component).contentContainer?.children ?? [];
      const textIndex = children.findIndex((child) => child instanceof Markdown);
      const split = textIndex === -1 ? 0 : children.slice(0, textIndex).reduce((offset, child) => offset + child.render(width).length, 0);
      start = part === "answer" ? split : 0;
      const visible = part === "answer" ? lines.slice(split) : lines.slice(0, split);
      return visible.some(hasContent) ? visible : [];
    },
    handleMouse: (event) => component.handleMouse({ ...event, y: event.y + start, height }),
  };
}

// Reserve the marker column before native wrapping, so continuation lines align.
const activityWidth = (width: number) => Math.max(1, width - 1);

function activityInfo(component: Component, marker: string, nativeLines?: readonly string[]): Component {
  let shifts: number[] = [];
  return {
    invalidate() { component.invalidate(); },
    render(width) {
      let first = true;
      shifts = [];
      // Native assistant Markdown has one column of horizontal padding. Replace
      // that column, rather than adding a second margin in front of it.
      return (nativeLines ?? component.render(activityWidth(width))).map((line, index) => {
        if (!line || isImageLine(line)) return line;
        const [leading = "", escapes = "", margin = ""] = line.match(leadingMargin) ?? [];
        // Once a printable character is found, a full ANSI strip just to test
        // emptiness would only duplicate work done by the outer frame.
        if (!/^[ \t]*[^\s\x00-\x1f\x7f-\x9f]/.test(line.slice(leading.length)) && !stripTerminalSequences(line).trim()) return line;
        const removed = Math.min(1, margin.length);
        shifts[index] = 2 - removed;
        const prefix = first && marker ? `${marker} ` : "  ";
        first = false;
        const decorated = prefix + escapes + line.slice(leading.length - margin.length + removed);
        // The native layout already fit width - 1. Replacing one column with
        // two cannot overflow; only lines without the expected margin need a check.
        return removed && width >= 2 ? decorated : truncateToWidth(decorated, width, "");
      });
    },
    handleMouse: (event) => component.handleMouse?.({ ...event, x: event.x - (shifts[event.y] ?? 0), width: activityWidth(event.width) }),
  };
}

/** Project the transcript without moving native rows or modifying Pi's messages. */
export function mountToolGroups(
  tui: TUI, theme: Pi.Theme, getToolsExpanded: () => boolean, frames?: Settings["frames"],
  icons: TranscriptIcons = defaultTranscriptIcons,
  skillDescription: (name: string) => string = () => "",
  notices: Settings["transcriptNotices"] = defaultTranscriptNotices,
  copyText: (text: string) => Promise<void> = Pi.copyToClipboard,
  onCopyError: () => void = () => console.error("clear-pi: clipboard copy failed"),
  roles: ProgressIcons["roles"] = defaultProgressIcons.roles,
  startsWake?: (row: Pi.CustomMessageComponent) => boolean,
): () => void {
  const chat = findChat(tui);
  const Tool = Pi.ToolExecutionComponent;
  const Message = Pi.AssistantMessageComponent;
  const User = Pi.UserMessageComponent;
  const Custom = Pi.CustomMessageComponent;
  if (!chat || [Tool, Message, User, Custom].some((Row) => typeof Row !== "function")) return () => {};

  const copiedRows = new WeakSet<Component>();
  const copyingRows = new WeakSet<Component>();
  const copyRow = async (row: Component, text: string, invalidateFragment: () => void) => {
    const repaintCopyIcon = () => {
      invalidateFragment();
      tui.requestRender();
    };
    if (copyingRows.has(row)) return;
    copyingRows.add(row);
    if (copiedRows.delete(row)) repaintCopyIcon();
    try { await copyText(text); }
    catch { if (active) onCopyError(); return; }
    finally { copyingRows.delete(row); }
    if (!active) return;
    copiedRows.add(row);
    repaintCopyIcon();
  };
  const copyFrame = (row: Pi.UserMessageComponent | Pi.AssistantMessageComponent, content: Component, options: FrameOptions,
    invalidateFragment: () => void, foreground?: string) =>
    framed(content, options, foreground, {
      write: text => { void copyRow(row, text, invalidateFragment); },
      copied: copiedRows.has(row),
      // Pi 1.6.0 stores its actual output padding on both native message rows.
      outputPad: (row as unknown as { outputPad?: number }).outputPad === 1 ? 1 : 0,
    });
  const view = new Container();
  const nativeRender = chat.render;
  const nativeMouse = chat.handleMouse;
  const nativeInvalidate = chat.invalidate;
  let cacheWidth: number | undefined;
  let completedRuns = new WeakMap<RunRow, CachedRun>();
  let completedPrompts = new WeakMap<Pi.UserMessageComponent, { content: Component[]; fragment: Component }>();
  let noticeCards = new WeakMap<Component, Component>();
  let exchanges = new WeakMap<Component, Exchange>();
  const exchangeFor = (row: Component) => {
    if (!(row instanceof Container) || row instanceof Message) return;
    const exchange = communication(row);
    if (!exchange) return;
    const state = row instanceof Tool ? row as unknown as { result?: { isError?: boolean }; isPartial?: boolean } : undefined;
    const status = state ? state.result?.isError ? " [failed]" : !state.result || state.isPartial ? " [pending]" : "" : "";
    const saved = exchanges.get(row);
    if (saved && saved.peer === exchange.peer && saved.role === exchange.role && saved.text === exchange.text
      && saved.sent === exchange.sent && saved.headline === exchange.headline && saved.metadata === exchange.metadata && saved.status === status) return saved;
    const next: Exchange = { ...exchange, status };
    exchanges.set(row, next);
    return next;
  };
  const rowContent = (row: RunRow) => row instanceof Message ? assistantState(row).contentContainer?.children : exchangeFor(row);
  const clearCache = () => {
    completedRuns = new WeakMap();
    completedPrompts = new WeakMap();
    noticeCards = new WeakMap();
  };
  const invalidate: typeof chat.invalidate = () => {
    // Pi calls chat.invalidate() as part of theme changes (including terminal color reports).
    clearCache();
    exchanges = new WeakMap(); // Cached Markdown owns its theme and width-dependent layout.
    nativeInvalidate.call(chat);
  };
  const overrides = new WeakMap<Component, { revision: number; expanded: boolean }>();
  const decorated = new WeakMap<ToolRow, { setExpanded: ToolRow["setExpanded"]; local?: boolean }>();
  let globalExpanded = getToolsExpanded();
  let revision = 0;
  let active = true;
  const syncGlobal = () => {
    const expanded = getToolsExpanded();
    if (globalExpanded !== expanded) {
      globalExpanded = expanded;
      revision++;
      completedRuns = new WeakMap();
    }
  };
  const localExpansion = (row: Component) => {
    const override = overrides.get(row);
    return override?.revision === revision ? override.expanded : undefined;
  };
  const isExpanded = (row: Component) => localExpansion(row) ?? globalExpanded;
  const syncRow = (row: ToolRow, local: boolean | undefined) => {
    let state = decorated.get(row);
    if (!state) {
      const setExpanded = row.setExpanded;
      state = { setExpanded };
      decorated.set(row, state);
      // Ctrl+O sets Pi's global state first, then updates each native tool row.
      row.setExpanded = (expanded) => {
        if (active) syncGlobal();
        setExpanded.call(row, expanded);
      };
    }
    if (state.local !== local) {
      state.local = local;
      row.setExpanded(local ?? globalExpanded);
    }
  };
  const toggle = (group: Group, runKey: RunRow | undefined) => {
    syncGlobal();
    const expanded = !isExpanded(group.rows[0]);
    overrides.set(group.rows[0], { revision, expanded });
    if (runKey) completedRuns.delete(runKey);
    for (const row of group.rows) syncRow(row, expanded);
    tui.requestRender();
    return { handled: true };
  };
  const glyph = (expanded: boolean) => expanded ? icons.expanded : icons.collapsed;
  const arrow = (group: Group) => theme.fg("accent", glyph(isExpanded(group.rows[0])));

  const addNotice = (row: Component, options: FrameOptions, content: () => NoticeContent) => {
    let card = noticeCards.get(row);
    if (!card) {
      card = noticeCard(options, content(), glyph, () => isExpanded(row), () => {
        syncGlobal();
        overrides.set(row, { revision, expanded: !isExpanded(row) });
        tui.requestRender();
      });
      noticeCards.set(row, card);
    }
    view.addChild(card);
  };

  const project = (children: readonly Component[], width: number, target: Container, researchHeading = false, runKey?: RunRow,
    nestedLines?: Set<string>, foreground?: string) => {
    target.clear();
    const sections: (Assistant | Group | { kind: "other"; component: Component })[] = [];
    let assistant: Assistant | undefined;
    let group: Group | undefined;
    let expandedTools = false;
    // The marker and either arrow occupy the same column. Render once at the
    // final wrapping width, then choose which marker to use after grouping.
    const messageWidth = frames ? activityWidth(width) : width;

    for (const child of children) {
      const exchange = exchangeFor(child);
      if (exchange) {
        const expanded = isExpanded(child);
        if (expanded && child instanceof Tool) expandedTools = true;
        const options = frames?.subagentMessage;
        if (exchange.label === undefined) {
          const peer = safeTitle(exchange.peer);
          const action = exchange.status === " [failed]" ? "failed to send the message to"
            : exchange.sent ? "I have sent the message to" : "I have received message from";
          const label = exchange.role && !exchange.sent && exchange.role !== exchange.peer ? `${peer} (${safeTitle(exchange.role)})` : peer;
          exchange.label = exchange.headline ? safeTitle(exchange.headline) : `${action} ${label}: ${noticePreview(exchange.text)}`;
          if (options?.enabled) {
            const icon = roleIcon(roles, normalizeRoleKey(exchange.role ?? exchange.peer), false);
            const sender = icon ? `${icon} ${peer}` : peer;
            exchange.title = options.title.includes("{sender}") ? options.title.replaceAll("{sender}", () => sender) : `${options.title} ${sender}`;
          }
        }
        const component: Component = {
          invalidate() { exchange.body?.invalidate(); exchange.fields?.invalidate(); },
          render(width) {
            if (child instanceof Tool) syncRow(child, localExpansion(child));
            const hint = exchange.headline && !expanded ? ` (${Pi.keyText("app.tools.expand") || "click"} to expand)` : "";
            const status = width > exchange.status.length + 2 ? exchange.status : "";
            const header = truncateToWidth(`${theme.fg("accent", glyph(expanded))} ${exchange.label}${hint}`,
              width - status.length, width === 1 ? "" : "…") + status;
            if (!expanded) return [header];
            const body = exchange.body ??= new Markdown(exchange.headline ? readableText(exchange.text) : exchange.text, 0, 0, Pi.getMarkdownTheme());
            const fields = exchange.metadata ? (exchange.fields ??= new Text(readableText(exchange.metadata), 0, 0)).render(width) : [];
            return [header, ...(exchange.headline ? [...fields, ""] : []), ...body.render(width),
              ...(!exchange.headline ? fields : []), ...(child instanceof Tool ? child.render(width) : [])];
          },
          handleMouse(event) {
            if (event.y !== 0 || event.type !== "click" || event.button !== "left") return;
            syncGlobal();
            overrides.set(child, { revision, expanded: !isExpanded(child) });
            if (runKey) completedRuns.delete(runKey);
            tui.requestRender();
            return { handled: true };
          },
        };
        if (options?.enabled && exchange.title !== undefined) {
          const card = (nestedLines ? insetFrame : framed)(component, { ...options, title: exchange.title }, foreground);
          sections.push({ kind: "other", component: nestedLines ? {
            ...card,
            render(width) {
              const lines = card.render(width);
              for (const line of lines) nestedLines.add(line);
              return lines;
            },
          } : card });
        } else sections.push({ kind: "other", component });
        assistant = undefined;
        group = undefined;
      } else if (child instanceof Message) {
        const lines = child.render(messageWidth);
        const first = lines.findIndex(hasContent);
        if (first === -1) continue; // Tool-only rounds do not break an existing section.
        if (assistant) assistant.followed = true;
        assistant = { kind: "assistant", component: child, lines, first, previous: assistant !== undefined };
        sections.push(assistant);
        group = undefined;
      } else if (child instanceof Tool) {
        if (!group) {
          group = { kind: "tools", rows: [] };
          if (assistant) assistant.group = group;
          sections.push(group);
        }
        group.rows.push(child);
      } else {
        sections.push({ kind: "other", component: child });
        assistant = undefined;
        group = undefined;
      }
    }

    const inline = new Set<Group>();
    for (const section of sections) {
      if (section.kind === "assistant") {
        const { group } = section;
        const inlineGroup = frames && group && !isImageLine(section.lines[section.first]) ? group : undefined;
        const component = frames
          ? activityInfo(section.component, inlineGroup ? arrow(inlineGroup) : icons.activity, section.lines)
          : section.component;
        const source = frames ? component.render(width) : section.lines;
        const measured = frames && width < 3 ? source : section.lines;
        const first = measured === section.lines ? section.first : measured.findIndex(hasContent);
        const last = measured.findLastIndex(hasContent);
        // Keep existing spacing around normal messages, but pack successive one-line updates.
        const offset = first >= 0 && first === last && section.previous && (group || section.followed) ? first : 0;
        const lines = source.slice(offset);
        const titleIndex = (frames ? first : last) - offset;
        let shift = 0;
        if (inlineGroup && first >= 0) inline.add(inlineGroup);
        if (group && !frames) {
          const title = lines[titleIndex];
          const [leading = "", escapes = "", margin = ""] = title.match(leadingMargin) ?? [];
          shift = 2 - margin.length;
          // Keep Pi's styling, shell markers and complete text; don't prefix image transport lines.
          const text = stripTerminalSequences(title).trimEnd();
          if (!isImageLine(title) && text && visibleWidth(text) + shift <= width) {
            lines[titleIndex] = truncateToWidth(`${arrow(group)} ${escapes}${title.slice(leading.length)}`, width, "");
            inline.add(group);
          }
        }
        target.addChild({
          render: () => lines,
          invalidate() {},
          handleMouse(event) {
            const onTitle = group && inline.has(group) && event.y === titleIndex;
            if (onTitle && event.x >= 0 && event.x < 2) {
              if (event.type === "click" && event.button === "left") return toggle(group, runKey);
              return undefined;
            }
            return component.handleMouse?.({ ...event, x: event.x - (onTitle ? shift : 0),
              y: event.y + offset, height: source.length });
          },
        });
      } else if (section.kind === "tools") {
        const group = section;
        const local = localExpansion(group.rows[0]);
        for (const row of group.rows) syncRow(row, local);
        if (!inline.has(group)) {
          const heading = researchHeading ? " Agent research" : " AI tools";
          researchHeading = false;
          const label = width > 1 ? truncateToWidth(heading, width - 1) : "";
          const hitWidth = 1 + visibleWidth(label);
          target.addChild({
            render: () => [arrow(group) + label],
            invalidate() {},
            handleMouse: (event) => event.type === "click" && event.button === "left" && event.x >= 0 && event.x < hitWidth ? toggle(group, runKey) : undefined,
          });
        }
        if (isExpanded(group.rows[0])) {
          expandedTools = true;
          for (const row of group.rows) target.addChild(row);
        }
      } else {
        target.addChild(section.component);
      }
    }
    return expandedTools;
  };

  const addRun = (run: RunRow[], terminal: boolean, completed: boolean, width: number, options: Settings["frames"]) => {
    if (!run.length) return;
    const saved = completed ? completedRuns.get(run[0]) : undefined;
    if (saved?.terminal === terminal && saved.rows.length === run.length && run.every((row, i) =>
      row === saved.rows[i] && rowContent(row) === saved.content[i])) {
      view.addChild(saved.fragment);
      return;
    }

    const part = new Container();
    let expandedTools = false;
    // A trailing notification is not agent work; real tool calls are, even when shown as cards.
    const answerIndex = terminal ? run.findLastIndex(row => row instanceof Message || row instanceof Tool) : -1;
    const lastWork = run[answerIndex];
    const answer = lastWork instanceof Message && answerCandidate(assistantState(lastWork).lastMessage) ? lastWork : undefined;
    const work = answer ? run.slice(0, answerIndex) : run;
    const activity = new Container();
    const thinking = answer && assistantState(answer).lastMessage?.content.some((block) => block.type === "thinking")
      ? activityInfo(answerLines(answer, "thinking"), icons.activity) : undefined;
    if (work.length || thinking) {
      let visibleRows: number[] = [];
      let height = 0;
      const foreground = foregroundAnsi(activityGray[theme.appearance === "light" ? "light" : "dark"], getTerminalColorMode());
      const nestedLines = options.agentActivity.enabled && options.subagentMessage.enabled ? new Set<string>() : undefined;
      // Nested frames already normalize their body; keep their own border color.
      const activityForeground = nestedLines ? (line: string) => nestedLines.has(line) ? undefined : foreground : foreground;
      part.addChild(framed({
        invalidate() {},
        render(width) {
          nestedLines?.clear();
          expandedTools = project(work, width, activity, options.agentActivity.enabled, run[0], nestedLines, foreground);
          if (thinking) activity.addChild(thinking);
          const lines = activity.render(width);
          height = lines.length;
          // Compact only the framed activity. Preserve source row coordinates
          // for native tool controls, and never discard image transport lines.
          const offset = height > 0 && !hasContent(lines[0]) ? 1 : 0;
          visibleRows = lines.flatMap((line, index) => {
            const visible = options.agentActivity.enabled ? hasContent(line) : index >= offset;
            return visible ? [index] : [];
          });
          return visibleRows.map(index => lines[index]);
        },
        handleMouse: (event) => {
          const y = visibleRows[event.y];
          if (y === undefined) return;
          return activity.handleMouse({ ...event, y, height });
        },
      }, options.agentActivity, activityForeground));
    }
    if (answer) {
      part.addChild(copyFrame(answer, answerLines(answer, "answer"), options.agentAnswer, () => completedRuns.delete(run[0])));
      if (answerIndex + 1 < run.length) {
        const tail = new Container();
        project(run.slice(answerIndex + 1), width, tail, false, run[0]);
        part.addChild(tail);
      }
    }
    if (!completed) {
      for (const child of part.children) view.addChild(child);
      return;
    }

    const lines = part.render(width);
    const fragment = snapshot(part, lines);
    view.addChild(fragment);
    // Tool renderers and image conversion can update independently. Keep visible tools
    // and image transport live instead of relying on their private invalidation paths.
    if (!expandedTools && !lines.some(isImageLine) && run.every((row) => {
      if (!(row instanceof Message)) return true;
      const { contentContainer, isStreaming } = assistantState(row);
      return contentContainer && isStreaming === false;
    })) {
      completedRuns.set(run[0], { rows: run, terminal, fragment,
        content: run.map(rowContent) });
    } else {
      completedRuns.delete(run[0]);
    }
  };

  const addPrompt = (row: Pi.UserMessageComponent, completed: boolean, width: number, options: Settings["frames"]) => {
    const saved = completed ? completedPrompts.get(row) : undefined;
    if (saved?.content === row.children) {
      view.addChild(saved.fragment);
      return;
    }
    const prompt = copyFrame(row, row, options.userPrompt, () => completedPrompts.delete(row), "");
    if (!completed) {
      view.addChild(prompt);
      return;
    }
    const lines = prompt.render(width);
    const fragment = snapshot(prompt, lines);
    if (!lines.some(isImageLine)) completedPrompts.set(row, { content: row.children, fragment });
    view.addChild(fragment);
  };

  const render: typeof chat.render = (width) => {
    if (!active) return nativeRender.call(chat, width);
    view.clear();
    if (cacheWidth !== width) {
      cacheWidth = width;
      clearCache();
    }
    if (width < 1) return [];
    syncGlobal();
    if (!frames) {
      project(chat.children, width, view);
    } else {
      let run: RunRow[] = [];
      // A notice or a subagent card stays in transcript order. It does not turn
      // preceding progress into a final answer if more agent work follows it.
      let nextWork = false;
      // Only a subsequent native prompt or witnessed idle wake seals earlier work.
      let lastBoundary = -1;
      const wakes = new Set<number>();
      const terminalHere = new Array<boolean>(chat.children.length);
      for (let i = chat.children.length - 1; i >= 0; i--) {
        const child = chat.children[i];
        const wake = child instanceof Custom && startsWake?.(child);
        if (wake) wakes.add(i);
        if (child instanceof User || wake) {
          nextWork = false;
          if (lastBoundary === -1) lastBoundary = i;
        }
        terminalHere[i] = !nextWork;
        if (child instanceof Tool || (child instanceof Message && assistantState(child).lastMessage?.content.length)) nextWork = true;
      }
      for (const [index, child] of chat.children.entries()) {
        if (wakes.has(index)) {
          addRun(run, true, true, width, frames);
          run = [];
          const notice = new Container();
          project([child], width, notice);
          view.addChild(notice);
          continue;
        }
        if (child instanceof Message || child instanceof Tool || (child instanceof Container && exchangeFor(child))) {
          run.push(child);
          continue;
        }
        // Native spacer before a user prompt/notice must stay outside the frame.
        addRun(run, terminalHere[index], index <= lastBoundary, width, frames);
        run = [];
        if (child instanceof User) {
          addPrompt(child, index < lastBoundary, width, frames);
        } else if (notices.skill.enabled && typeof Pi.SkillInvocationMessageComponent === "function" && child instanceof Pi.SkillInvocationMessageComponent) {
          // Pi 1.6.0 retains the parsed invocation here; leave unrecognized rows native.
          const block = (child as unknown as { skillBlock?: Pi.ParsedSkillBlock }).skillBlock;
          if (typeof block?.name === "string" && typeof block.content === "string") {
            addNotice(child, notices.skill, () => ({
              summary: [["Name", block.name], ["Description", skillDescription(block.name) || "—"]],
              details: [["Instructions", block.content]],
            }));
          } else view.addChild(child);
        } else view.addChild(child);
      }
      addRun(run, true, false, width, frames);
    }
    return view.render(width);
  };
  const handleMouse: typeof chat.handleMouse = (event) => active ? view.handleMouse(event) : nativeMouse.call(chat, event);
  chat.render = render;
  chat.handleMouse = handleMouse;
  chat.invalidate = invalidate;

  return () => {
    if (!active) return;
    active = false;
    if (chat.render === render) chat.render = nativeRender;
    if (chat.handleMouse === handleMouse) chat.handleMouse = nativeMouse;
    if (chat.invalidate === invalidate) chat.invalidate = nativeInvalidate;
    clearCache();
    view.clear();
    for (const child of chat.children) {
      if (!(child instanceof Tool)) continue;
      const row = decorated.get(child);
      if (!row) continue;
      child.setExpanded = row.setExpanded;
      if (row.local !== undefined) child.setExpanded(getToolsExpanded());
    }
  };
}
