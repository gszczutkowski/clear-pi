import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const { loadExtensions } = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const npm = (args, options = {}) => {
  const cli = process.env.npm_execpath;
  const windows = process.platform === "win32";
  return execFileSync(cli ? process.execPath : windows ? "npm.cmd" : "npm", cli ? [cli, ...args] : args, {
    encoding: "utf8", shell: !cli && windows, ...options,
  });
};
const args = process.argv.slice(2);
assert.ok(!args.length || (args[0] === "--emit" && args.length <= 2), "Usage: check-package.mjs [--emit [destination]]");
const destination = args.length ? resolve(args[1] ?? ".") : undefined;
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const lock = readFileSync("package-lock.json");
const shrinkwrap = "npm-shrinkwrap.json";
const temp = mkdtempSync(join(tmpdir(), "clear-pi-package-"));
try {
  // npm omits package-lock.json from tarballs. Stage only the files npm would
  // package and ship the exact same lock as a shrinkwrap, without editing the checkout.
  const [source] = JSON.parse(npm(["pack", "--dry-run", "--json", "--ignore-scripts"]));
  const stage = join(temp, "stage");
  for (const { path } of source.files) {
    const target = join(stage, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(path, target);
  }
  writeFileSync(join(stage, shrinkwrap), lock);
  const [pack] = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", temp], { cwd: stage }));
  checkContents(pack);
  assert.deepEqual(new Set(pack.files.map(file => file.path)), new Set([...source.files.map(file => file.path), shrinkwrap]));
  execFileSync("tar", ["-xf", pack.filename], { cwd: temp });
  const extracted = join(temp, "package");
  assert.deepEqual(readFileSync(join(extracted, shrinkwrap)), lock);
  // Local-path installs register the directory without installing dependencies.
  // Load the extracted tarball as shipped, with only the host's bundled libraries.
  const loaded = await loadExtensions([join(extracted, manifest.pi.extensions[0])], extracted);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  console.log(`Verified ${pack.filename}: ${pack.files.length} files; Pi loaded the extracted package without a runtime install`);
  if (destination) {
    const artifact = join(destination, pack.filename);
    copyFileSync(join(temp, pack.filename), artifact);
    console.log(`Wrote ${artifact}`);
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}

function checkContents(pack) {
  const paths = new Set(pack.files.map((file) => file.path));
  assert.equal(pack.version, manifest.version);
  assert.ok(manifest.keywords.includes("pi-package"));
  assert.deepEqual(manifest.pi.extensions, ["./index.ts"]);
  for (const file of [...readdirSync(".").filter((file) => file.endsWith(".ts")), "config.json", "sounds/task-done.wav", "package.json", "README.md", "CHANGELOG.md"]) {
    assert.ok(paths.has(file), `Missing runtime/documentation file: ${file}`);
  }
  for (const file of paths) {
    assert.ok(!/^(tests|scripts|node_modules|\.github)\//.test(file), `Unexpected packaged file: ${file}`);
    assert.ok(!file.endsWith(".tgz"), `Nested archive: ${file}`);
  }
}
