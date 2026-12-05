# Changelog

## [3.0.0]

### Breaking changes

- Require Pi 1.8.0 instead of 1.6.0 and verify the existing adapters with the updated host's runtime and simulated TUI.
- Remove the legacy pi-herdr-subagents dashboard reader, plan/runtime/lineage history fallback, flattened v1 excerpt parsing and obsolete `progress.details` configuration allowance. Existing session files are not modified; current pi-subagents activity, bounded history recovery, detailed reports and HTML export remain supported.
- Stop suppressing the obsolete native plan widget. clear-pi owns only its own activity panel; configure pi-subagents 0.90.0 separately with top-level `asyncWidget: false` and `fleetView: false` to keep one automatic summary while retaining the manual Fleet inspector, tracking, events, notifications and diagnostics.
- Document that disabling clear-pi with static native panels disabled leaves no automatic panel, without promising automatic upstream restoration.

### Verification and maintenance

- Update Pi and its dependency family to 1.8.0, including cross-spawn 7.1.2 for Windows command/argument-injection fixes; scope a minimatch 11.0.10 override to Pi for glob-matching/cache advisories, including GHSA-3924-r96c-gp9w. This patches the repository dependency tree, not separately installed host libraries or bundled CLIs.
- Remove the unused herdr frame adapter, legacy reader tests and its benchmark; retain historical transcript cards, shared safe file readers, current outcome semantics, report rendering and lifecycle/watch regression coverage.
- Cover event-driven updates without a native panel, distinct launches with identical prompts, same-run deduplication across sources, report/export commands and off/restart/branch behavior. Provide an opt-in check against the installed 0.90.0 tracker without launching children.

## [2.3.1]

- Recover nested subagents beneath revived coordinators when upstream summaries omit children, using run-scoped launch receipts without mixing historical sessions or duplicating RPC entries.
- Watch recovered child statuses and bounded, explicitly referenced history; mark unavailable or invalid evidence incomplete while keeping execution and acceptance separate.
- Show recorded work outcomes and short explanations for coordinated subagents in Async activity, without treating normal process exit as task success or changing execution counters.

## [2.3.0]

- Add an Async activity summary for current pi-subagents metadata and public observer RPC, with coordinator trees, flat agent rows, consistent execution counters and recorded runtime metrics.
- Scroll the bounded activity frame through fullscreen header arrows or the keyboard summary overlay, keeping editor arrows untouched and marking hidden rows.
- Configure the requested activity-state icons separately from legacy/transcript symbols and distinguish rejected acceptance from completed execution.

- Include subagent attention and long-running control notices in the same nested role cards, preserving their full expanded content.
- Keep recognized subagent exchanges, including current supervisor requests and replies, in one Agent activity frame. Inner cards show the peer's configured role icon, and replies retain all native details when expanded.

- Allow trusted projects to override `questionnaire` in `.pi/clear-pi.json`, inheriting the extension-wide default when omitted and applying changes after reload.

## [2.2.0]

- Reuse completed transcript frames and short previews for collapsed subagent exchanges. Render their Markdown only when expanded, and keep active tool results live.
- Skip progress history reads on ordinary turns. Batch exact file notifications and reconcile the directory only when needed, including after branch changes and explicit refreshes.

- Reduce questionnaire context usage with a shorter tool description and 1-based selection results instead of echoed labels. Reject invisible questions without opening a form.
- Keep copy icons clickable and visible for maximum-length frame titles, and repaint only the footer on thinking-level changes without rereading progress data.

- Select the same latest eligible rows for compact and expanded Main Agent summaries, preserving their report order. The compact panel distinguishes rows hidden by height from rows excluded by configured limits. Full reports are unchanged.

- Add clickable jump-to-top/bottom and page navigation icons to the prompt editor's centered hidden-line indicators, preserving native editing, the embedded working status, and narrow-terminal fallbacks.

- Add TUI-only Questionnaire (checkboxes) and Choice (exclusive radio) prompts with an explicit blue rounded, right-aligned Submit button, keyboard navigation and fullscreen mouse support; disable with `questionnaire: false`. Reject empty or visually indistinguishable options. Single-choice prompts explicitly require exactly one option.

- Route footer quota and Pi-managed auth refresh to the active provider. Add regional Kiro credit limits for Claude/Codex models routed through Kiro; isolate caches on provider/region/profile switches and label Kiro limits separately from direct Codex.

- Add clickable U+F018F copy icons beside User prompt and Agent answer titles in fullscreen mode; copy plain displayed text without frame borders, terminal styling or Pi's configured output padding, preserving content indentation. Change the clicked icon to U+F42E only after a successful clipboard write, preserving its state across transcript redraws and resizing.

- Keep unrelated transcript fragments cached when copying a message, and skip completion-sound history checks when playback is disabled or unsupported.

- Remove blank rows inside Agent activity frames while preserving native mouse controls and image transport.

- Integrate job-done completion audio on Windows interactive sessions, with a bundled WAV, configurable path and enable switch.
- Play only at final main-agent settlement for user-requested work, without blocking Pi; suppress aborts, child subagent sessions and idle report-triggered turns. Stop playback on session shutdown/reload and report playback failures locally.
- Unify agent and subagent status icons for progress, failure, completion, help, blocked and partial outcomes.
- Use F048D for coordinators and F048E when they report problems.
- Distinguish infrastructure/delivery errors from agent-reported task failures with a separate configurable icon.
- Wrap and scroll full questionnaire text in an overlay so the dashboard and footer cannot hide Submit. A scrolled-out Submit cannot be activated until its label is visible.
- Preserve nested Markdown, restrict Kiro quota polling to validated runtime endpoints, and use the system PowerShell for completion audio.
- Honor `KIRO_PROFILE_ARN` when model metadata does not specify a profile, and discard out-of-range reset timestamps to keep quota redraws bounded.
- Play the completion sound for user prompts queued during report-triggered work, while report-only turns stay silent.
- Ship the committed dependency lock as `npm-shrinkwrap.json` and verify that Pi loads the same archive published by CI without a separate runtime install.

## [2.1.0]

- Integrate incoming subagent reports, help requests, assignments and follow-up messages into the activity frame instead of separate message cards.
- Show directional message previews with independently expandable full content and global Ctrl+O support.
- Add regression coverage with native Pi transcript components and document legacy message-frame settings.

## [2.0.0]

### Breaking changes

- Replace the legacy `/clear-pi-progress` and `/clear-pi` commands with `/clear-progress`. Old names show a local migration notice instead of executing the previous action.
- Use `/clear-progress full` for the detailed report previously opened by `expand`; `expand` now opens the summary overlay.
- Require Node.js 24 or later for the distributed package.

### Features and fixes

- Rework the Main Agent dashboard into Solo, Agents and Coordinated views with compact summaries, scrollable overlays and portable HTML export.
- Distinguish formal task acceptance, report delivery and reported outcomes, including reviewer verdicts and saved runtime metadata.
- Improve snapshot scoping, bounded evidence traversal, watchers and refresh behavior.
- Add configurable progress/transcript icons, collapsible skill/help cards and shortened extension labels.
- Refine transcript grouping, expansion state, rendering caches and quota window labels.
- Add strict typechecking, expanded tests and rendering benchmarks.

### Releases and contributor workflow

- Build versioned Pi packages and publish GitHub Releases from the exact merged commit without writing to protected main.
- Require a reviewed SemVer bump and changelog entry in every PR, validated by CI.
- Document contributor versioning rules and protected-branch release configuration in AGENTS.md and README.md.

## [1.0.0]

- Initial versioned Pi extension: transcript frames, collapsible tool calls, progress dashboard and custom footer.
