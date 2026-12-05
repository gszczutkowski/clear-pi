import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultFooter, loadProjectSettings, loadSettings, parseSettings } from "../config.ts";

test("status icons use the requested code points in defaults and shipped configuration", () => {
  const defaults = parseSettings({}).progressIcons.status;
  const shipped = loadSettings(new URL("../config.json", import.meta.url)).settings.progressIcons.status;
  const expected = {
    in_progress: 0xF0766, failed: 0xF468, completed: 0xF05E1,
    infrastructure_error: 0xF05D6, help_requested: 0xF0625, blocked: 0xF0377, partial: 0xF0AA1,
  };
  for (const [key, point] of Object.entries(expected)) {
    const status = key as keyof typeof defaults;
    assert.equal(defaults[status], String.fromCodePoint(point));
    assert.equal(shipped[status], defaults[status]);
  }
  assert.equal(defaults.complete, defaults.completed);
  assert.equal(defaults.accepted, defaults.completed);
  assert.equal(defaults.changes_required, defaults.failed);
});

test("coordinator icons use F048D and F048E in defaults and shipped configuration", () => {
  const expected = { normal: String.fromCodePoint(0xF048D), problem: String.fromCodePoint(0xF048E) };
  assert.deepEqual(parseSettings({}).progressIcons.roles.coordinator, expected);
  assert.deepEqual(loadSettings().settings.progressIcons.roles.coordinator, expected);
});

test("project questionnaire overrides inherit, validate and preserve extension-wide settings", () => {
  const directory = mkdtempSync(join(process.cwd(), ".test-project-config-"));
  const file = join(directory, "clear-pi.json");
  const global = parseSettings({ questionnaire: false, progress: { enabled: false } });
  try {
    assert.deepEqual(loadProjectSettings(global, file), { settings: global, warning: undefined });
    for (const questionnaire of [false, true]) {
      writeFileSync(file, '\uFEFF' + JSON.stringify({ questionnaire }));
      const result = loadProjectSettings(global, file);
      assert.equal(result.warning, undefined);
      assert.deepEqual(result.settings, { ...global, questionnaire });
      assert.equal(global.questionnaire, false);
    }
    writeFileSync(file, '{"questionnaire":false}');
    assert.equal(loadProjectSettings(parseSettings({}), file).settings.questionnaire, false);
    writeFileSync(file, '{}');
    assert.equal(loadProjectSettings(global, file).settings, global);
    for (const invalid of ['"false"', 'null', '0', '{}']) {
      writeFileSync(file, `{"questionnaire":${invalid}}`);
      const result = loadProjectSettings(global, file);
      assert.equal(result.settings, global);
      assert.match(result.warning ?? "", /boolean/);
    }
    for (const invalid of ['not JSON', '[]', 'null', 'true']) {
      writeFileSync(file, invalid);
      const result = loadProjectSettings(global, file);
      assert.equal(result.settings, global);
      assert.match(result.warning ?? "", /cannot load project/);
    }
    writeFileSync(file, '{"questionnaire":true,"progress":{"enabled":true}}');
    const result = loadProjectSettings(global, file);
    assert.equal(result.settings.questionnaire, true);
    assert.equal(result.settings.progress.enabled, false);
    assert.match(result.warning ?? "", /unknown config keys/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("partial settings validate types, colors and title controls independently", () => {
  const { frames, footer } = parseSettings({
    frames: { agentAnswer: { title: "Good\n\x1b[31manswer\x1b[0m", color: "#aa33cc", enabled: false },
      userPrompt: { color: "bad", enabled: "false" }, agentActivity: null },
    footer: { cwd: false, context: "false", received: false },
  });
  assert.deepEqual(frames.agentAnswer, { title: "Good answer", color: "#aa33cc", enabled: false });
  assert.deepEqual(frames.userPrompt, { title: "User prompt", color: "#595959", enabled: true });
  assert.equal(frames.agentActivity.enabled, true);
  assert.deepEqual(footer.cwd, { ...defaultFooter.cwd, enabled: false });
  assert.deepEqual(footer.context, defaultFooter.context);
  assert.deepEqual(footer.received, { ...defaultFooter.received, enabled: false });
});

test("load reads a BOM JSON file and falls back on missing or malformed content", () => {
  const directory = mkdtempSync(join(tmpdir(), "clear-pi-"));
  const file = join(directory, "config.json");
  const url = pathToFileURL(file);
  try {
    assert.deepEqual(loadSettings(url).settings, parseSettings(undefined));
    assert.equal(loadSettings(url).warning, undefined);
    writeFileSync(file, '\uFEFF{"footer":{"codexQuota":false}}');
    assert.deepEqual(loadSettings(url).settings.footer.codexQuota, { ...defaultFooter.codexQuota, enabled: false });
    writeFileSync(file, "not JSON");
    assert.deepEqual(loadSettings(url).settings, parseSettings(undefined));
    assert.match(loadSettings(url).warning ?? "", /config\.json/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("footer icons support Unicode and empty values, validate separately from visibility, and match the shipped config", () => {
  const { footer } = parseSettings({ footer: {
    cwd: { enabled: false, icon: "📁" }, context: { enabled: "no", icon: "" },
    gitBranch: { enabled: false, icon: "\x1b]8;;https://invalid.example\x07" },
    model: { icon: "\uD800" }, thinking: { icon: "x\u202e" },
    codexQuota: { enabled: true, icon: " ⏱️ " },
  } });
  assert.deepEqual(footer.cwd, { enabled: false, icon: "📁" });
  assert.deepEqual(footer.context, { enabled: true, icon: "" });
  assert.deepEqual(footer.gitBranch, { ...defaultFooter.gitBranch, enabled: false });
  assert.deepEqual(footer.model, defaultFooter.model);
  assert.deepEqual(footer.thinking, defaultFooter.thinking);
  assert.deepEqual(footer.codexQuota, { enabled: true, icon: "⏱️" });
  const { settings: shipped, warning } = loadSettings(), defaults = parseSettings(undefined);
  assert.equal(warning, undefined);
  assert.deepEqual(shipped.footer, defaultFooter);
  assert.deepEqual(shipped.transcriptNotices, defaults.transcriptNotices);
  assert.deepEqual(shipped.progressIcons, defaults.progressIcons);
  assert.deepEqual(shipped.transcriptIcons, defaults.transcriptIcons);
});

test("unknown configuration keys warn without discarding valid fields or flags", () => {
  const dir = mkdtempSync(join(tmpdir(), "clear-pi-"));
  const file = join(dir, "config.json");
  try {
    writeFileSync(file, JSON.stringify({
      typo: true, footer: { codexQuota: false, cwd: { enable: false } },
      transcriptNotices: { skill: { enabled: false, title: "Skill", colour: "#FFFFFF" }, help: { color: "bad" } },
      progress: { details: true, icons: { roles: { "release captain": { normal: "R" } } } },
    }));
    const { settings, warning } = loadSettings(pathToFileURL(file));
    assert.match(warning ?? "", /unknown config keys ignored/);
    for (const key of ["typo", "footer.cwd.enable", "transcriptNotices.skill.colour", "progress.details"]) assert.ok(warning?.includes(key));
    assert.doesNotMatch(warning ?? "", /release captain|codexQuota/);
    assert.equal(settings.footer.codexQuota.enabled, false);
    assert.equal(settings.footer.cwd.enabled, true);
    assert.deepEqual(settings.transcriptNotices.skill, { enabled: false, title: "Skill", color: "#FF9F43" });
    assert.equal(settings.transcriptNotices.help.color, "#FF9F43");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("report and transcript palettes validate individual symbols and support custom roles", () => {
  const settings = parseSettings({ progress: { icons: { main: "👩‍💻", info: "", status: { blocked: "!", failed: "\u001b[31mX" },
    roles: { "release captain": { normal: "R", problem: "!" }, reviewer: { normal: "", problem: "XX" },
      constructor: { normal: "G" } } } }, transcriptIcons: { activity: "", collapsed: "", expanded: "v" } });
  const defaults = parseSettings(undefined);
  assert.equal(settings.progressIcons.main, defaults.progressIcons.main);
  assert.equal(settings.progressIcons.info, "");
  assert.equal(settings.progressIcons.status.blocked, "!");
  assert.equal(settings.progressIcons.status.failed, defaults.progressIcons.status.failed);
  assert.deepEqual(settings.progressIcons.roles["release-captain"], { normal: "R", problem: "!" });
  assert.deepEqual(settings.progressIcons.roles.reviewer, { ...defaults.progressIcons.roles.reviewer, normal: "" });
  assert.deepEqual(settings.progressIcons.roles["constructor"], { normal: "G", problem: defaults.progressIcons.roles.other.problem });
  assert.deepEqual(settings.transcriptIcons, { activity: "", collapsed: defaults.transcriptIcons.collapsed, expanded: "v" });
});
