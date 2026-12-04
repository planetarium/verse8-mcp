import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { createServer } from "../../dist/server.js";
import { AGENTS_MD_TEMPLATE } from "../../dist/prompts/agentsMdTemplate.js";
import { listSkillResources } from "../../dist/resources/skills.js";

/**
 * #12 C — the package gate installs a 3D stack's skills only when the
 * project already depends on it, so a project with no 3D library gets no
 * engine guidance at all. The "R3F by default" rule covers that gap in
 * both the server instructions and the AGENTS.md template, pointing at the
 * stack the Verse8 web 3D templates (basic-3d-*) ship.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginsRoot = path.resolve(here, "..", "..", "skills-vendor", "agent8-skills", "plugins");

/** Vendored plugins whose `requiresPackage` marks a project as already on a 3D stack. */
const THREE_D_PLUGINS = ["incanto", "r3f", "vibe-starter-3d", "vibe-starter-3d-environment"];

function readManifest(name) {
  return JSON.parse(fs.readFileSync(path.join(pluginsRoot, name, "plugin.json"), "utf8"));
}

function gatePackages() {
  const packages = [];
  for (const name of THREE_D_PLUGINS) {
    const manifest = readManifest(name);
    assert.ok(
      Array.isArray(manifest.requiresPackage) && manifest.requiresPackage.length > 0,
      `${name}/plugin.json no longer declares requiresPackage — revisit the default-engine rule`,
    );
    packages.push(...manifest.requiresPackage);
  }
  return packages;
}

const sources = {
  SERVER_INSTRUCTIONS: () => createServer()._instructions,
  AGENTS_MD_TEMPLATE: () => AGENTS_MD_TEMPLATE,
};

for (const [label, read] of Object.entries(sources)) {
  test(`${label}: names R3F, not Incanto, as the default 3D engine`, () => {
    const text = read();
    assert.match(text, /3D engine: R3F by default/);
    assert.match(text, /never add a second 3D engine/);
    assert.doesNotMatch(text, /Incanto by default|uses Incanto|use \*\*Incanto\*\*/);
  });

  test(`${label}: lists every 3D stack the vendored plugins are gated on`, () => {
    const text = read();
    for (const pkg of gatePackages()) {
      assert.ok(text.includes(`\`${pkg}\``), `${label} does not mention \`${pkg}\``);
    }
  });
}

// The server instructions only carry the condition (Claude Code truncates
// them at 2,048 chars); the steps live in the AGENTS.md template.
test("SERVER_INSTRUCTIONS: defers the R3F steps to AGENTS.md", () => {
  assert.match(createServer()._instructions, /uses R3F — steps in AGENTS\.md/);
});

/** The "## 3D engine" section of the template, up to the next section. Fails if either end is missing. */
function engineSection() {
  const start = AGENTS_MD_TEMPLATE.indexOf("## 3D engine: R3F by default");
  const end = AGENTS_MD_TEMPLATE.indexOf("## If you are not sure this project is attached");
  assert.ok(start >= 0 && end > start, `3D engine section not found (start ${start}, end ${end})`);
  return AGENTS_MD_TEMPLATE.slice(start, end);
}

/** Raw shell words of the `bun add` / `bun add -d` commands in the 3D section. */
function installWords() {
  const words = [];
  for (const [, dev, args] of engineSection().matchAll(/`bun add( -d)? ([^`]+)`/g)) {
    for (const word of args.trim().split(/\s+/)) words.push({ dev: Boolean(dev), word });
  }
  return words;
}

/** Specs of the install commands, quotes stripped, as unordered sets. */
function installSpecs() {
  const deps = new Set();
  const devDeps = new Set();
  for (const { dev, word } of installWords()) (dev ? devDeps : deps).add(word.replace(/^"(.*)"$/, "$1"));
  return { deps, devDeps };
}

const pkgName = (spec) => spec.replace(/(?<=.)@[^@/]*$/, "");

// Same ranges as agent8-templates main basic-3d-* package.json (2fcae55).
// React stays on ~19.3 because @react-three/fiber 9.8.2 peers react <19.4.
const TEMPLATE_DEPS = [
  "react@~19.3.1", "react-dom@~19.3.1", "three@^0.187.0",
  "@react-three/fiber@^9.8.2", "@react-three/drei@^10.7.9", "@react-three/rapier@^2.2.0",
];
const TEMPLATE_DEV_DEPS = ["@types/react@~19.3.0", "@types/react-dom@~19.3.0", "@types/three@^0.187.0"];

test("AGENTS_MD_TEMPLATE: installs exactly the basic-3d-* template ranges, in any order", () => {
  const { deps, devDeps } = installSpecs();
  assert.deepEqual([...deps].sort(), [...TEMPLATE_DEPS].sort());
  assert.deepEqual([...devDeps].sort(), [...TEMPLATE_DEV_DEPS].sort());
});

// zsh with `extendedglob` reads an unquoted `^` as a glob and aborts the
// whole command with "no matches found" before bun runs.
test("AGENTS_MD_TEMPLATE: install specs with `^` are double-quoted", () => {
  for (const { word } of installWords()) {
    if (word.includes("^")) assert.match(word, /^"[^"]+"$/, `${word} must be quoted`);
  }
});

test("AGENTS_MD_TEMPLATE: spells out the R3F steps, no Incanto install", () => {
  // A plain re-attach refreshes the skills section (#74); overwriting the doc is not needed.
  assert.match(AGENTS_MD_TEMPLATE, /Re-run `verse8_attach` \(it refreshes the skills section below\)/);
  assert.doesNotMatch(AGENTS_MD_TEMPLATE, /overwriteAgentsDoc/);
  assert.match(AGENTS_MD_TEMPLATE, /React 18\? Type-check and run it after/);
  assert.match(AGENTS_MD_TEMPLATE, /2D game stays on the 2D stack \(Phaser\)/);
  assert.doesNotMatch(AGENTS_MD_TEMPLATE, /bun add incanto/);
  assert.doesNotMatch(AGENTS_MD_TEMPLATE, /verse8:\/\/skill\/incanto-/);
});

test("AGENTS_MD_TEMPLATE: the package the rule installs turns the vendored r3f plugin on", () => {
  const added = [...installSpecs().deps].map(pkgName);
  const gate = readManifest("r3f").requiresPackage;
  assert.ok(gate.some((pkg) => added.includes(pkg)), `install adds none of ${gate.join(", ")}`);
});

test("AGENTS_MD_TEMPLATE: points at skills the vendored r3f plugin ships", () => {
  const uris = [...AGENTS_MD_TEMPLATE.matchAll(/verse8:\/\/skill\/(r3f-[\w-]+)\/SKILL\.md/g)].map((m) => m[0]);
  assert.ok(uris.length >= 1, "expected an r3f skill URI in AGENTS_MD_TEMPLATE");
  // Only the vendored plugin — a same-named skill in ~/.cache/verse8/skills
  // must not hide an upstream rename.
  const served = new Set(listSkillResources().filter((s) => s.plugin === "r3f").map((s) => s.uri));
  for (const uri of uris) assert.ok(served.has(uri), `${uri} is not shipped by the r3f plugin`);
});

// Codex reads only the first 32 KiB of AGENTS.md; on stacks that already go
// past it, every byte added here pushes a later rule out. 891 bytes is the
// section's size before the switch to R3F.
test("AGENTS_MD_TEMPLATE: the 3D engine section stays within its 891-byte budget", () => {
  const bytes = Buffer.byteLength(engineSection(), "utf8");
  assert.ok(bytes <= 891, `3D engine section is ${bytes} bytes`);
});

test("AGENTS_MD_TEMPLATE: the rule precedes the skills catalog and plugin instructions", () => {
  assert.ok(engineSection().length > 0);
  assert.ok(AGENTS_MD_TEMPLATE.indexOf("## 3D engine: R3F by default") < AGENTS_MD_TEMPLATE.indexOf("{{SKILLS_CATALOG}}"));
});
