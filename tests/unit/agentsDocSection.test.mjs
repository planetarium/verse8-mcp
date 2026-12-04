import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { applyAttachmentArtifacts } from "../../dist/tools/attach.js";
import { detectAttachment } from "../../dist/context/attachment.js";
import { AGENTS_MD_TEMPLATE } from "../../dist/prompts/agentsMdTemplate.js";
import {
  AGENTS_BLOCK_END,
  AGENTS_BLOCK_RULES,
  AGENTS_BLOCK_START,
  TEMPLATE_ANCHOR_HEADING,
  isVerse8Template,
  renderManagedBlock,
  renderTemplateDoc,
  upsertManagedBlock,
} from "../../dist/prompts/agentsDocBlock.js";
import { renderSkillsCatalog, renderPluginInstructions } from "../../dist/resources/skillCatalog.js";
import { listSkillResources, vendorPluginsRoot } from "../../dist/resources/skills.js";
import { selectProjectSkills } from "../../dist/resources/pluginGate.js";
import { REPO_ROOT } from "./_repoPaths.mjs";

/**
 * #74 — a project that already has AGENTS.md / CLAUDE.md (a web 3D
 * template's own AGENTS.md, or one the user wrote) gets the verse8-mcp
 * section with the skills catalog on a default attach; the text outside
 * the section stays byte for byte, and a re-attach refreshes the section
 * instead of adding a second one.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, "..", "fixtures");
// agent8-templates main 2fcae55: each web 3D template's AGENTS.md (the file
// the backend puts in a new project's first commit) and its package.json.
const TEMPLATES = [
  "basic-3d",
  "basic-3d-freeview",
  "basic-3d-sideview",
  "basic-3d-quarterview",
  "basic-3d-firstpersonview",
  "basic-3d-flightview",
  "basic-3d-minecraft",
];
const templateDoc = (t) => fs.readFileSync(path.join(fixtures, "templates", t, "AGENTS.md"), "utf8");
const templateDeps = (t) =>
  JSON.parse(fs.readFileSync(path.join(fixtures, "templates", t, "package.json"), "utf8")).dependencies;
const BASIC_3D_AGENTS = templateDoc("basic-3d");
const BASIC_3D_DEPS = templateDeps("basic-3d");
// AGENTS.md that upstream/main (24b34f2) wrote on a fresh attach of a
// project with no dependencies — the catalog unmarked.
const PRE_74_DOC = fs.readFileSync(path.join(fixtures, "agents-docs", "pre-74-template.AGENTS.md"), "utf8");

const USER_AGENTS = "# My game\r\n\r\nUse tabs. Never touch `legacy/`.\r\n";
const OPTS = { overwrite: false, projectId: "test", walletAddress: null };

function project(files, deps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-agents-section-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.mkdirSync(path.join(root, ".verse8"));
  fs.writeFileSync(path.join(root, ".verse8", "project.json"), '{"version":1,"projectId":"test"}\n');
  setDeps(root, deps);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(root, name), body);
  return root;
}
const setDeps = (root, deps) =>
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: deps }));
const read = (root, name) => fs.readFileSync(path.join(root, name), "utf8");
const write = (root, name, body) => fs.writeFileSync(path.join(root, name), body);
const count = (text, needle) => text.split(needle).length - 1;
const crlf = (s) => s.replace(/\n/g, "\r\n");

/**
 * Make a file symlink; false only where Windows refuses it for lack of
 * privilege (as `tryLinkFile` in attachSymlinkGuard.test.mjs). Any other
 * error is a real failure.
 */
function tryLink(target, link) {
  try {
    fs.symlinkSync(target, link, "file");
    return true;
  } catch (e) {
    if (process.platform === "win32" && (e.code === "EPERM" || e.code === "EACCES")) return false;
    throw e;
  }
}

function withProject(files, deps, fn) {
  const root = project(files, deps);
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Text outside the section (marker lines included in the section). */
function outside(text) {
  const s = text.indexOf(AGENTS_BLOCK_START);
  const e = text.indexOf(AGENTS_BLOCK_END);
  assert.ok(s >= 0 && e > s, "section markers present and in order");
  const nl = text.indexOf("\n", e);
  return text.slice(0, s) + (nl === -1 ? "" : text.slice(nl + 1));
}

function section(text) {
  return text.slice(text.indexOf(AGENTS_BLOCK_START), text.indexOf(AGENTS_BLOCK_END));
}

function partsFor(deps) {
  return withProject({}, deps, (root) => {
    const sel = selectProjectSkills(listSkillResources(), root, vendorPluginsRoot());
    return { catalog: renderSkillsCatalog(sel.active), instructions: renderPluginInstructions(sel.plugins) };
  });
}
const blockFor = (deps, withRules = true) => renderManagedBlock({ ...partsFor(deps), withRules });

/**
 * Like `partsFor`, but from the skills this package ships only: skills in
 * the developer's own skill cache (listSkillResources reads it too) would
 * make the size checks depend on the machine.
 */
function bundledPartsFor(deps) {
  return withProject({}, deps, (root) => {
    const bundled = listSkillResources().filter((s) => s.fsPath.startsWith(REPO_ROOT + path.sep));
    const sel = selectProjectSkills(bundled, root, vendorPluginsRoot());
    return { catalog: renderSkillsCatalog(sel.active), instructions: renderPluginInstructions(sel.plugins) };
  });
}

// ---------------------------------------------------------------- web templates

test("attach on the basic-3d template: AGENTS.md gets the section, its own text is unchanged, CLAUDE.md is a copy, project counts as attached", () => {
  withProject({ "AGENTS.md": BASIC_3D_AGENTS }, BASIC_3D_DEPS, (root) => {
    assert.equal(detectAttachment(root).checks.agentsDoc, false, "the template's AGENTS.md alone carries no verse8 signature");
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r.agentsDoc, "updated");
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "copied" });
    assert.equal(r.agentsDocWarning, undefined);

    // Template text kept byte for byte; attach adds one blank line, then the section.
    const agents = read(root, "AGENTS.md");
    assert.equal(agents, `${BASIC_3D_AGENTS}\n${blockFor(BASIC_3D_DEPS)}`);
    assert.equal(read(root, "CLAUDE.md"), agents);

    // The template's stack installs the r3f plugin: its skill and rules are in the section.
    assert.ok(fs.existsSync(path.join(root, ".claude", "skills", "r3f-rapier-essentials", "SKILL.md")));
    const s = section(agents);
    assert.ok(s.includes("| `r3f-rapier-essentials` |"));
    const installed = fs
      .readdirSync(path.join(root, ".claude", "skills"))
      .filter((n) => fs.existsSync(path.join(root, ".claude", "skills", n, "SKILL.md")));
    assert.ok(installed.length > 0);
    for (const name of installed) assert.ok(s.includes(`| \`${name}\` |`), `catalog row for installed skill ${name}`);
    assert.ok(s.includes(partsFor(BASIC_3D_DEPS).instructions.trim()), "plugin instructions in the section");
    // The template says `bun run dev`; the section's rules override it, and come first.
    assert.match(s, /never\s+`bun run dev`/);
    assert.ok(s.indexOf("## Verse8 rules") < s.indexOf("## Available Verse8 skills"));

    const state = detectAttachment(root);
    assert.equal(state.checks.agentsDoc, true);
    assert.equal(state.attached, true);
  });
});

test("attach on every web 3D template (with its own dependencies): section added after the untouched text, CLAUDE.md copied, attached", () => {
  for (const t of TEMPLATES) {
    const deps = templateDeps(t);
    withProject({ "AGENTS.md": templateDoc(t) }, deps, (root) => {
      const r = applyAttachmentArtifacts(root, OPTS);
      assert.equal(r.agentsDoc, "updated", t);
      assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "copied" }, t);
      assert.equal(r.agentsDocWarning, undefined, t);
      const agents = read(root, "AGENTS.md");
      assert.equal(agents, `${templateDoc(t)}\n${blockFor(deps)}`, t);
      assert.equal(read(root, "CLAUDE.md"), agents, t);
      assert.equal(detectAttachment(root).attached, true, t);
    });
  }
});

test("a section whose marker lines were deleted is not listed twice: the doc is left alone with a warning", () => {
  for (const [label, start] of [["web template", BASIC_3D_AGENTS], ["verse8 template", null]]) {
    withProject(start === null ? {} : { "AGENTS.md": start }, {}, (root) => {
      applyAttachmentArtifacts(root, OPTS);
      const stripped = read(root, "AGENTS.md")
        .split("\n")
        .filter((l) => !l.startsWith("<!-- verse8-mcp:"))
        .join("\n");
      write(root, "AGENTS.md", stripped);
      const r = applyAttachmentArtifacts(root, OPTS);
      assert.equal(r.agentsDocFiles["AGENTS.md"], "legacy-catalog", label);
      assert.equal(read(root, "AGENTS.md"), stripped, label);
      assert.equal(count(read(root, "AGENTS.md"), "## Available Verse8 skills"), 1, label);
      assert.match(r.agentsDocWarning, /put the section's two marker lines back/, label);
    });
  }
});

test("the malformed-section warning says to delete the whole section, not only the markers", () => {
  withProject({ "AGENTS.md": `# Mine\n${AGENTS_BLOCK_END}\n${AGENTS_BLOCK_START}\n` }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.match(r.agentsDocWarning, /delete the whole section \(both marker lines and everything between them\)/);
  });
});

test("a section write keeps the doc's file mode", () => {
  for (const mode of [0o600, 0o755]) {
    withProject({ "AGENTS.md": "# Mine\n" }, {}, (root) => {
      fs.chmodSync(path.join(root, "AGENTS.md"), mode);
      assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "section-added");
      assert.equal(fs.statSync(path.join(root, "AGENTS.md")).mode & 0o777, mode);
    });
  }
});

// Codex reads only the first 32 KiB of AGENTS.md (`project_doc_max_bytes`).
test("size: on every web 3D template, the rules and the whole doc stay within the first 32 KiB", () => {
  assert.ok(Buffer.byteLength(AGENTS_BLOCK_RULES) <= 900, `rules are ${Buffer.byteLength(AGENTS_BLOCK_RULES)} bytes`);
  for (const t of TEMPLATES) {
    const doc = upsertManagedBlock(templateDoc(t), bundledPartsFor(templateDeps(t))).content;
    const rulesEnd = doc.indexOf("## Available Verse8 skills");
    assert.ok(doc.indexOf("## Verse8 rules") < rulesEnd);
    assert.ok(Buffer.byteLength(doc.slice(0, rulesEnd)) <= 32 * 1024, `${t}: rules end past 32 KiB`);
    assert.ok(Buffer.byteLength(doc) <= 32 * 1024, `${t}: AGENTS.md with the section is ${Buffer.byteLength(doc)} bytes`);
  }
});

/** A dependency set that turns on every vendored plugin that is gated on packages. */
function allPluginDeps() {
  const deps = {};
  for (const name of fs.readdirSync(vendorPluginsRoot())) {
    const manifest = path.join(vendorPluginsRoot(), name, "plugin.json");
    if (!fs.existsSync(manifest)) continue;
    for (const pkg of JSON.parse(fs.readFileSync(manifest, "utf8")).requiresPackage ?? []) deps[pkg] = "*";
  }
  return deps;
}

const LIMIT = 32 * 1024;
const PREVIEW_HEADING = "## Preview server upload and verse mismatch";
const VX_HEADING = "## VX Shop items (only when the game sells something for VX)";

// Codex reads only the first 32 KiB (`project_doc_max_bytes`). In the verse8
// template only the rules go before the section, so as little as possible
// pushes the plugin rules toward the cut; the two rare-case notes (preview
// upload, VX Shop) go after it and are what a cut drops first (#77 / PR #86
// review). Web template docs: their own text and the verse8 rules first.
test("32 KiB: with every plugin on, the template rules and the verse8 rules stay within the first 32 KiB; only the rare-case notes follow the section", () => {
  const parts = bundledPartsFor(allPluginDeps());
  const head = (doc, upTo) => Buffer.byteLength(doc.slice(0, upTo));

  // The verse8 template, fresh and migrated from a pre-#74 doc.
  const fresh = renderTemplateDoc(AGENTS_MD_TEMPLATE, parts);
  const migrated = upsertManagedBlock(PRE_74_DOC, parts).content;
  assert.ok(Buffer.byteLength(fresh) > LIMIT, "the scenario: the whole doc is past 32 KiB");
  for (const [label, doc] of [["fresh template", fresh], ["migrated pre-#74 doc", migrated]]) {
    const sectionAt = doc.indexOf(AGENTS_BLOCK_START);
    const sectionEnd = doc.indexOf(AGENTS_BLOCK_END);
    const anchor = doc.indexOf(TEMPLATE_ANCHOR_HEADING);
    assert.ok(anchor >= 0 && anchor < sectionAt, `${label}: the last rule section comes before the section`);
    // Nothing between that rule section and the section.
    assert.equal(doc.slice(anchor, sectionAt).search(/\n## /), -1, `${label}: no other section before the catalog`);
    for (const h of [PREVIEW_HEADING, VX_HEADING]) {
      assert.ok(doc.indexOf(h) > sectionEnd, `${label}: ${h} after the section`);
    }
    assert.ok(doc.indexOf(VX_HEADING) > doc.indexOf(PREVIEW_HEADING), `${label}: VX Shop is last`);
    assert.ok(head(doc, sectionAt) <= LIMIT, `${label}: template rules end at ${head(doc, sectionAt)} B`);
  }

  // The web 3D templates: their own text and the verse8 rules.
  for (const t of TEMPLATES) {
    const doc = upsertManagedBlock(templateDoc(t), parts).content;
    const rulesEnd = doc.indexOf("## Available Verse8 skills");
    assert.ok(doc.indexOf("## Verse8 rules") < rulesEnd && doc.indexOf(AGENTS_BLOCK_START) >= templateDoc(t).length);
    assert.ok(head(doc, rulesEnd) <= LIMIT, `${t}: rules end at ${head(doc, rulesEnd)} B`);
  }
});

/** The P0 rule lines of a vendored plugin's instructions. */
function p0Lines(plugin) {
  const file = path.join(vendorPluginsRoot(), plugin, "instructions", "AGENTS.md");
  // CRLF on a Windows checkout of skills-vendor/: drop the "\r" too.
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.includes("P0 (MANDATORY)"));
}

// PR #86 review: on the largest stacks — agent8-templates 2fcae55's
// basic-3d-*-multiplay and incanto-* package.json — the doc passes 32 KiB.
// Template text before the catalog pushes the plugins' P0 rules out; these
// must stay within what Codex reads (as on main before #74).
test("32 KiB: on the multiplay and incanto template stacks, the plugins' leading P0 rules stay within the first 32 KiB", () => {
  const dir = path.join(fixtures, "template-deps");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 9);
  for (const f of files) {
    const deps = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).dependencies;
    const doc = renderTemplateDoc(AGENTS_MD_TEMPLATE, bundledPartsFor(deps));
    assert.ok(Buffer.byteLength(doc) > LIMIT, `${f}: the scenario is past 32 KiB`);
    const read = Buffer.from(doc).subarray(0, LIMIT).toString("utf8");
    // gameserver's rules ("Read `gameserver-sdk` before…", "Do NOT write
    // server code from assumptions…") come first in every one of them.
    for (const line of p0Lines("gameserver")) assert.ok(read.includes(line), `${f}: ${line.slice(0, 60)}`);
    if (f.includes("multiplay")) {
      const kept = p0Lines("localization").filter((l) => read.includes(l)).length;
      assert.ok(kept >= 3, `${f}: localization P0 rules within 32 KiB: ${kept}`);
    }
  }
});

test("size: the markers and catalog intro do not grow the full template past its pre-#74 size", () => {
  // Pre-#74: the catalog intro (heading through the table header) plus the
  // newline before the plugin instructions was 687 bytes, with no markers.
  const parts = bundledPartsFor({});
  const rows = parts.catalog.slice(parts.catalog.indexOf("|-------|---------|---------|\n") + 30);
  const overhead =
    Buffer.byteLength(renderTemplateDoc("{{SKILLS_CATALOG}}", parts)) -
    Buffer.byteLength(rows) -
    Buffer.byteLength(parts.instructions);
  assert.ok(overhead <= 687, `section overhead is ${overhead} bytes`);
});

// ---------------------------------------------------------------- user docs

test("attach on a user-written AGENTS.md (CRLF) and CLAUDE.md: each keeps every byte outside the section", () => {
  const userClaude = "# Claude notes\n\nPrefer small commits.";
  withProject({ "AGENTS.md": USER_AGENTS, "CLAUDE.md": userClaude }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "section-added" });
    assert.equal(read(root, "AGENTS.md"), `${USER_AGENTS}\r\n${crlf(blockFor({}))}`);
    // No final newline in the user's file: a blank line is added before the section, nothing else.
    assert.equal(read(root, "CLAUDE.md"), `${userClaude}\n\n${blockFor({})}`);
  });
});

test("a user doc that only mentions verse8_checkpoint still gets the rules (it is not the verse8 template)", () => {
  const doc = "# Mine\n\nWe use verse8_checkpoint.\n";
  assert.equal(isVerse8Template(doc), false);
  assert.match(upsertManagedBlock(doc, partsFor({})).content, /## Verse8 rules/);
  // The template carries the anchor the check relies on.
  assert.ok(AGENTS_MD_TEMPLATE.includes(`\n${TEMPLATE_ANCHOR_HEADING}\n`));
  assert.ok(isVerse8Template(renderTemplateDoc(AGENTS_MD_TEMPLATE, partsFor({}))));
});

test("separator: a doc ending in a blank line gets no extra one; an empty doc gets the section alone, rules included", () => {
  const parts = partsFor({});
  const block = renderManagedBlock({ ...parts, withRules: true });
  assert.deepEqual(upsertManagedBlock("# x\n\n", parts), { content: `# x\n\n${block}`, action: "added" });
  assert.deepEqual(upsertManagedBlock("# x\n", parts), { content: `# x\n\n${block}`, action: "added" });
  assert.deepEqual(upsertManagedBlock("", parts), { content: block, action: "added" });
  withProject({ "AGENTS.md": "" }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "copied" });
    assert.equal(read(root, "AGENTS.md"), block);
  });
});

// ---------------------------------------------------------------- re-attach

test("re-attach refreshes the section in place: one section, outside text unchanged, nothing written when current", () => {
  withProject({ "AGENTS.md": BASIC_3D_AGENTS }, {}, (root) => {
    applyAttachmentArtifacts(root, OPTS);
    const first = read(root, "AGENTS.md");
    // The user edits around the section and inside it.
    const edited = `Intro line\n${first.replace("## Available Verse8 skills", "## stale")}Footer\n`;
    write(root, "AGENTS.md", edited);

    // A dependency added since: the r3f plugin's skills must now be listed.
    setDeps(root, BASIC_3D_DEPS);
    const r2 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r2.agentsDocFiles["AGENTS.md"], "section-updated");
    const second = read(root, "AGENTS.md");
    assert.equal(count(second, AGENTS_BLOCK_START), 1);
    assert.equal(count(second, AGENTS_BLOCK_END), 1);
    assert.equal(count(second, "## Available Verse8 skills"), 1);
    assert.doesNotMatch(second, /## stale/);
    assert.match(section(second), /`r3f-rapier-essentials`/);
    // Everything outside the markers — the user's lines and the blank line
    // the first attach put before the section — is as it was.
    assert.equal(outside(second), `Intro line\n${BASIC_3D_AGENTS}\nFooter\n`);

    const r3 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r3.agentsDoc, "skipped-existing");
    assert.deepEqual(r3.agentsDocFiles, { "AGENTS.md": "unchanged", "CLAUDE.md": "unchanged" });
    assert.equal(read(root, "AGENTS.md"), second);
  });
});

test("re-attach: an end marker with no final newline after it stays that way, and a current section is unchanged", () => {
  withProject({ "AGENTS.md": "# Mine\n" }, {}, (root) => {
    applyAttachmentArtifacts(root, OPTS);
    const trimmed = read(root, "AGENTS.md").replace(/\n$/, "");
    write(root, "AGENTS.md", trimmed);
    write(root, "CLAUDE.md", trimmed);
    const r2 = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r2.agentsDocFiles, { "AGENTS.md": "unchanged", "CLAUDE.md": "unchanged" });
    assert.equal(read(root, "AGENTS.md"), trimmed);

    setDeps(root, BASIC_3D_DEPS);
    const r3 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r3.agentsDocFiles["AGENTS.md"], "section-updated");
    const after = read(root, "AGENTS.md");
    assert.ok(after.endsWith(AGENTS_BLOCK_END), "still no final newline");
    assert.match(after, /`r3f-rapier-essentials`/);
  });
  // The same in a CRLF doc: no stray "\r" is left after the end marker.
  withProject({ "AGENTS.md": USER_AGENTS }, {}, (root) => {
    applyAttachmentArtifacts(root, OPTS);
    const trimmed = read(root, "AGENTS.md").replace(/\r\n$/, "");
    write(root, "AGENTS.md", trimmed);
    assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "unchanged");
    setDeps(root, BASIC_3D_DEPS);
    assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "section-updated");
    const after = read(root, "AGENTS.md");
    assert.ok(after.endsWith(AGENTS_BLOCK_END), JSON.stringify(after.slice(-30)));
    assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "unchanged");
  });
});

test("re-attach on a CRLF doc: the section is refreshed in CRLF, outside text unchanged, then unchanged", () => {
  withProject({ "AGENTS.md": USER_AGENTS }, {}, (root) => {
    applyAttachmentArtifacts(root, OPTS);
    setDeps(root, BASIC_3D_DEPS);
    const r2 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r2.agentsDocFiles["AGENTS.md"], "section-updated");
    const doc = read(root, "AGENTS.md");
    assert.equal(doc.replace(/\r\n/g, "").includes("\n"), false, "no bare LF");
    assert.equal(doc, `${USER_AGENTS}\r\n${crlf(blockFor(BASIC_3D_DEPS))}`);
    const r3 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r3.agentsDocFiles["AGENTS.md"], "unchanged");
    assert.equal(read(root, "AGENTS.md"), doc);
  });
});

test("a fresh attach writes the template with the section; the next attach changes nothing", () => {
  withProject({}, {}, (root) => {
    const r1 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r1.agentsDoc, "created");
    assert.deepEqual(r1.agentsDocFiles, { "AGENTS.md": "created", "CLAUDE.md": "created" });
    const agents = read(root, "AGENTS.md");
    assert.equal(count(agents, AGENTS_BLOCK_START), 1);
    assert.doesNotMatch(section(agents), /## Verse8 rules/, "the template has its own rules");
    const r2 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r2.agentsDoc, "skipped-existing");
    assert.equal(read(root, "AGENTS.md"), agents);
  });
});

test("re-attach after CLAUDE.md was deleted: it is recreated as a copy of the current AGENTS.md", () => {
  withProject({ "AGENTS.md": "# Mine\n" }, {}, (root) => {
    applyAttachmentArtifacts(root, OPTS);
    fs.rmSync(path.join(root, "CLAUDE.md"));
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "unchanged", "CLAUDE.md": "copied" });
    assert.ok(fs.readFileSync(path.join(root, "CLAUDE.md")).equals(fs.readFileSync(path.join(root, "AGENTS.md"))));
  });
});

// ---------------------------------------------------------------- docs written before #74

test("a doc written before #74 is migrated: its unmarked catalog is removed, the section goes where a fresh template has it, every other byte is kept", () => {
  const heading = PRE_74_DOC.indexOf("## Available Verse8 skills\n");
  const anchor = PRE_74_DOC.indexOf(`${TEMPLATE_ANCHOR_HEADING}\n`);
  assert.ok(heading > 0 && anchor > heading);
  for (const eol of ["\n", "\r\n"]) {
    // A Windows checkout (core.autocrlf=true) turns the committed LF file into CRLF.
    const legacy = eol === "\n" ? PRE_74_DOC : crlf(PRE_74_DOC);
    withProject({ "AGENTS.md": legacy, "CLAUDE.md": legacy }, {}, (root) => {
      const r = applyAttachmentArtifacts(root, OPTS);
      assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-migrated", "CLAUDE.md": "section-migrated" });
      assert.equal(r.agentsDocWarning, undefined, "nothing of the user's was in the old range");
      const doc = read(root, "AGENTS.md");
      const lf = doc.replace(/\r\n/g, "\n");
      assert.equal(lf.length === doc.length, eol === "\n", "line ends kept");
      assert.equal(count(doc, "## Available Verse8 skills"), 1);
      // The template's last sections now come before the section, as in a fresh template.
      // After the "not sure this project is attached" section, before the
      // preview and VX Shop notes — the order of a fresh template.
      const preview = PRE_74_DOC.indexOf(PREVIEW_HEADING);
      assert.ok(preview > anchor);
      assert.equal(
        lf,
        `${PRE_74_DOC.slice(0, heading)}${PRE_74_DOC.slice(anchor, preview)}${blockFor({}, false)}\n${PRE_74_DOC.slice(preview)}`,
      );
      const r2 = applyAttachmentArtifacts(root, OPTS);
      assert.equal(r2.agentsDocFiles["AGENTS.md"], "unchanged");
    });
  }
});

test("a doc written before #74 with the user's notes after the old catalog: the notes stay where they were, with a warning", () => {
  const heading = PRE_74_DOC.indexOf("## Available Verse8 skills\n");
  const anchor = PRE_74_DOC.indexOf(`${TEMPLATE_ANCHOR_HEADING}\n`);
  const note = "My note: always use the blue palette.\n\n";
  const legacy = `${PRE_74_DOC.slice(0, anchor)}${note}${PRE_74_DOC.slice(anchor)}`;
  withProject({ "AGENTS.md": legacy }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-migrated", "CLAUDE.md": "copied" });
    assert.match(r.agentsDocWarning, /AGENTS\.md: its skills list from an older verse8-mcp was removed .* kept where it was/);
    const doc = read(root, "AGENTS.md");
    assert.equal(count(doc, "## Available Verse8 skills"), 1, "the old table is gone");
    // The text after the old table (older plugin rules, then the note) now
    // starts where the old catalog began; the section follows the
    // "not sure this project is attached" section.
    const kept = PRE_74_DOC.slice(PRE_74_DOC.indexOf("\n\n", PRE_74_DOC.lastIndexOf("| `", anchor)) + 2, anchor);
    const preview = PRE_74_DOC.indexOf(PREVIEW_HEADING);
    assert.ok(doc.startsWith(`${PRE_74_DOC.slice(0, heading)}${kept}${note}${PRE_74_DOC.slice(anchor, preview)}${AGENTS_BLOCK_START}`));
    assert.ok(doc.indexOf(note) < doc.indexOf(AGENTS_BLOCK_START), "before the section");
    assert.ok(doc.endsWith(PRE_74_DOC.slice(preview)), "the preview and VX notes after it");
    assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "unchanged");
  });
});

test("pre-#74 migration places the section after the real anchor, finds indented headings, and never appends into an unclosed code block", () => {
  const parts = partsFor({});
  const block = renderManagedBlock({ ...parts, withRules: false });
  const anchor = PRE_74_DOC.indexOf(`${TEMPLATE_ANCHOR_HEADING}\n`);
  const preview = PRE_74_DOC.indexOf(PREVIEW_HEADING);

  // An earlier copy of the anchor heading (in a code block near the top) is
  // not where the section goes: it goes after the anchor that ended the old
  // catalog, so the template rules are not pushed later.
  const copy = `\`\`\`md\n${TEMPLATE_ANCHOR_HEADING}\n\`\`\`\n\n`;
  const at = PRE_74_DOC.indexOf("\n## ") + 1; // the start of the first section
  const withCopy = `${PRE_74_DOC.slice(0, at)}${copy}${PRE_74_DOC.slice(at)}`;
  const r1 = upsertManagedBlock(withCopy, parts);
  assert.equal(r1.action, "migrated");
  assert.ok(r1.content.includes(copy), "the copy is untouched");
  assert.ok(r1.content.indexOf(AGENTS_BLOCK_START) > r1.content.lastIndexOf(TEMPLATE_ANCHOR_HEADING));
  assert.ok(r1.content.indexOf(AGENTS_BLOCK_START) < r1.content.indexOf(PREVIEW_HEADING));

  // An indented next heading still counts as the next heading.
  const indented = `${PRE_74_DOC.slice(0, preview)}  ${PRE_74_DOC.slice(preview)}`;
  const r2 = upsertManagedBlock(indented, parts);
  assert.equal(r2.action, "migrated");
  assert.ok(r2.content.includes(`${block}\n  ${PREVIEW_HEADING}`), "section right before the indented heading");

  // No heading after the anchor, and the doc ends inside an open fence:
  // appending would put the section inside that code block.
  const unclosed = `${PRE_74_DOC.slice(0, preview)}\`\`\`\nnot closed\n`;
  assert.ok(anchor < preview);
  assert.deepEqual(upsertManagedBlock(unclosed, parts), { content: unclosed, action: "unclosed-fence" });
});

test("a broken link is followed as the other doc only when that doc is truly missing and the link opens it afterwards", (t) => {
  // Both docs point at the same missing file.
  withProject({}, {}, (root) => {
    if (!tryLink("missing.md", path.join(root, "AGENTS.md"))) return t.skip("file symlinks need privilege on this Windows host");
    tryLink("missing.md", path.join(root, "CLAUDE.md"));
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "dangling-link", "CLAUDE.md": "dangling-link" });
    assert.equal(fs.existsSync(path.join(root, "missing.md")), false, "nothing written through them");
  });
  // AGENTS.md → CLAUDE.md → missing.md: neither is a missing doc.
  withProject({}, {}, (root) => {
    tryLink("CLAUDE.md", path.join(root, "AGENTS.md"));
    tryLink("missing.md", path.join(root, "CLAUDE.md"));
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "dangling-link", "CLAUDE.md": "dangling-link" });
    assert.equal(fs.existsSync(path.join(root, "missing.md")), false);
  });
  // CLAUDE.md → docs/alias → ../missing/../AGENTS.md: the walk names the
  // root AGENTS.md, but the kernel cannot pass the missing folder, so after
  // AGENTS.md is created CLAUDE.md still does not open.
  withProject({}, {}, (root) => {
    fs.mkdirSync(path.join(root, "docs"));
    tryLink("../missing/../AGENTS.md", path.join(root, "docs", "alias"));
    tryLink(path.join("docs", "alias"), path.join(root, "CLAUDE.md"));
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "created", "CLAUDE.md": "dangling-link" });
    assert.match(r.agentsDocWarning, /CLAUDE\.md: it is a link to a file that does not exist/);
    assert.ok(fs.existsSync(path.join(root, "AGENTS.md")));
  });
  // The plain alias still works: CLAUDE.md → AGENTS.md (missing) follows it.
  withProject({}, {}, (root) => {
    tryLink("AGENTS.md", path.join(root, "CLAUDE.md"));
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "created", "CLAUDE.md": "created" });
    assert.equal(read(root, "CLAUDE.md"), read(root, "AGENTS.md"));
  });
});

test("a doc written before #74 whose catalog was edited inside the intro or table is left alone, with a warning", () => {
  const legacy = PRE_74_DOC.replace("| Skill | Purpose | MCP URI |", "My own paragraph.\n\n| Skill | Purpose | MCP URI |");
  assert.notEqual(legacy, PRE_74_DOC);
  assert.deepEqual(upsertManagedBlock(legacy, partsFor({})), { content: legacy, action: "legacy-unrecognized" });
  withProject({ "AGENTS.md": legacy }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "legacy-catalog", "CLAUDE.md": "not-created" });
    assert.equal(read(root, "AGENTS.md"), legacy);
    assert.match(r.agentsDocWarning, /AGENTS\.md: it has a verse8 skills list .* outside any verse8-mcp section/);
    assert.match(r.agentsDocWarning, /up to, not including, `## If you are not sure this project is attached`/);
  });
});

test("legacy migration guards: without the anchor heading after the catalog, or verse8's rules, nothing is cut and no second list is added", () => {
  const parts = partsFor({});
  const heading = PRE_74_DOC.indexOf("## Available Verse8 skills\n");
  // The template's anchor heading moved before the catalog: it is still the
  // verse8 template, but there is no "next heading" to end the old range.
  const anchorLine = `${TEMPLATE_ANCHOR_HEADING}\n`;
  const moved = `${anchorLine}${PRE_74_DOC.replace(anchorLine, "## Something else\n")}`;
  assert.ok(isVerse8Template(moved));
  assert.deepEqual(upsertManagedBlock(moved, parts), { content: moved, action: "legacy-unrecognized" });
  // A user doc without verse8's rules is not the template either.
  const userDoc = "## Available Verse8 skills\n\nmy own list\n\n## If you are not sure this project is attached\n";
  assert.deepEqual(upsertManagedBlock(userDoc, parts), { content: userDoc, action: "legacy-unrecognized" });
  // Inside a code block the heading is an example, not a list.
  const example = "# Mine\n\n```md\n## Available Verse8 skills\n```\n";
  assert.equal(upsertManagedBlock(example, parts).action, "added");
  // A pre-#74 catalog that was the "no skills bundled" line.
  const noSkills = PRE_74_DOC.replace(
    PRE_74_DOC.slice(heading, PRE_74_DOC.indexOf("\n\n", PRE_74_DOC.lastIndexOf("| `")) + 1),
    "## Available Verse8 skills\n\n_(no skills bundled)_\n",
  );
  const r0 = upsertManagedBlock(noSkills, parts);
  assert.match(r0.action, /^migrated/);
  assert.equal(count(r0.content, "## Available Verse8 skills"), 1);
  assert.equal(count(r0.content, "_(no skills bundled)_"), 0);
  // The catalog heading as the doc's first line.
  const atTop = PRE_74_DOC.slice(heading) + PRE_74_DOC.slice(0, heading);
  const r3 = upsertManagedBlock(atTop, parts);
  assert.equal(r3.action, "migrated");
  const anchorAt = atTop.indexOf(anchorLine);
  const anchorSection = atTop.slice(anchorAt, atTop.indexOf(PREVIEW_HEADING));
  assert.ok(r3.content.startsWith(`${anchorSection}${renderManagedBlock({ ...parts, withRules: false })}\n${PREVIEW_HEADING}`));
  assert.equal(count(r3.content, "## Available Verse8 skills"), 1);
});

// ---------------------------------------------------------------- malformed and odd docs

test("a doc with one marker without the other, more than one of either, or the end first is left exactly as is", () => {
  const S = AGENTS_BLOCK_START;
  const E = AGENTS_BLOCK_END;
  const cases = {
    "two starts": `# Mine\n${S}\nold\n${S}\n${E}\n`,
    "two ends": `# Mine\n${S}\nold\n${E}\nmine\n${E}\n`,
    "start only": `# Mine\n${S}\nold\n`,
    "end only": `# Mine\nold\n${E}\nmine\n`,
    "end before start": `# Mine\n${E}\nmy text between\n${S}\n`,
  };
  for (const [label, doc] of Object.entries(cases)) {
    assert.deepEqual(upsertManagedBlock(doc, partsFor({})), { content: doc, action: "malformed" }, label);
    withProject({ "AGENTS.md": doc, "CLAUDE.md": "# other\n" }, {}, (root) => {
      const r = applyAttachmentArtifacts(root, OPTS);
      assert.equal(r.agentsDocFiles["AGENTS.md"], "malformed-section", label);
      assert.equal(read(root, "AGENTS.md"), doc, label);
      assert.match(r.agentsDocWarning, /AGENTS\.md: its verse8-mcp section markers are broken/, label);
    });
  }
});

test("a malformed AGENTS.md is not copied into a missing CLAUDE.md, and the result says why", () => {
  const doc = `# Mine\n${AGENTS_BLOCK_END}\n${AGENTS_BLOCK_START}\n`;
  withProject({ "AGENTS.md": doc }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "malformed-section", "CLAUDE.md": "not-created" });
    assert.equal(r.agentsDoc, "skipped-existing");
    assert.equal(fs.existsSync(path.join(root, "CLAUDE.md")), false);
    assert.match(r.agentsDocWarning, /CLAUDE\.md: it is missing and was not created/);
  });
});

test("a marker shown inside a fenced code block is not a marker", () => {
  const doc = `# Mine\n\n\`\`\`md\n${AGENTS_BLOCK_START}\n\`\`\`\n`;
  const r = upsertManagedBlock(doc, partsFor({}));
  assert.equal(r.action, "added");
  assert.ok(r.content.startsWith(doc));
  assert.equal(upsertManagedBlock(r.content, partsFor({})).action, "unchanged");
});

test("fences close only on the same character and length: re-attach never adds a second section", () => {
  const docs = {
    "~~~ inside ```": "# Mine\n\n```md\n~~~\nnot a fence end\n```\n",
    "```js inside ````": "# Mine\n\n````\n```js\n````\n",
    "longer closing fence": "# Mine\n\n```\ncode\n`````\n",
  };
  for (const [label, doc] of Object.entries(docs)) {
    withProject({ "AGENTS.md": doc }, {}, (root) => {
      assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "section-added", label);
      const first = read(root, "AGENTS.md");
      assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "unchanged", label);
      assert.equal(read(root, "AGENTS.md"), first, label);
      assert.equal(count(first, AGENTS_BLOCK_START), 1, label);
    });
  }
});

test("a doc that ends inside an unclosed code block is left alone, with a warning", () => {
  for (const doc of ["# Mine\n\n```\ncode with no end\n", "# Mine\n\n```md\n~~~\n"]) {
    assert.deepEqual(upsertManagedBlock(doc, partsFor({})), { content: doc, action: "unclosed-fence" });
    withProject({ "AGENTS.md": doc }, {}, (root) => {
      const r = applyAttachmentArtifacts(root, OPTS);
      assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "unclosed-code-block", "CLAUDE.md": "not-created" });
      assert.equal(read(root, "AGENTS.md"), doc);
      assert.match(r.agentsDocWarning, /AGENTS\.md: it ends inside a code block/);
      assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "unclosed-code-block");
      assert.equal(read(root, "AGENTS.md"), doc, "still one doc, no section added on re-attach");
    });
  }
});

test("only CLAUDE.md present: AGENTS.md is created as its copy", () => {
  withProject({ "CLAUDE.md": "# Claude only\n" }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "copied", "CLAUDE.md": "section-added" });
    assert.equal(read(root, "CLAUDE.md"), `# Claude only\n\n${blockFor({})}`);
    assert.equal(read(root, "AGENTS.md"), read(root, "CLAUDE.md"));
  });
});

test("a CLAUDE.md that only imports @AGENTS.md is left alone; the section goes into AGENTS.md once", () => {
  withProject({ "AGENTS.md": "# Mine\n", "CLAUDE.md": "@AGENTS.md\n" }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "imports-agents" });
    assert.equal(read(root, "CLAUDE.md"), "@AGENTS.md\n");
    assert.equal(r.agentsDocWarning, undefined);
  });
  withProject({ "CLAUDE.md": "@AGENTS.md\n" }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "created", "CLAUDE.md": "imports-agents" });
    assert.equal(r.agentsDoc, "updated", "an existing CLAUDE.md was kept; only AGENTS.md is new");
    assert.equal(read(root, "AGENTS.md"), renderTemplateDoc(AGENTS_MD_TEMPLATE, partsFor({})));
  });
});

test("imports-only CLAUDE.md: other text, other imports and an existing section are judged as Claude Code reads them", () => {
  const cases = [
    ["# Notes\n@AGENTS.md\n", "section-added"],
    ["@docs/x.md\n", "section-added"],
    ["@./AGENTS.md\n", "imports-agents"],
    [`@AGENTS.md\n\n${blockFor({})}`, "imports-agents"],
  ];
  for (const [claude, want] of cases) {
    withProject({ "AGENTS.md": "# Mine\n", "CLAUDE.md": claude }, {}, (root) => {
      assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["CLAUDE.md"], want, JSON.stringify(claude));
    });
  }
});

test("overwriteAgentsDoc with only AGENTS.md: AGENTS.md is overwritten, CLAUDE.md is created", () => {
  withProject({ "AGENTS.md": "# Mine\n" }, {}, (root) => {
    const r = applyAttachmentArtifacts(root, { ...OPTS, overwrite: true });
    assert.equal(r.agentsDoc, "overwritten");
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "overwritten", "CLAUDE.md": "created" });
    // Asked again with nothing left to change: nothing is written.
    const again = applyAttachmentArtifacts(root, { ...OPTS, overwrite: true });
    assert.equal(again.agentsDoc, "skipped-existing");
    assert.deepEqual(again.agentsDocFiles, { "AGENTS.md": "unchanged", "CLAUDE.md": "unchanged" });
  });
});

test("overwriteAgentsDoc with an AGENTS.md that is a folder: the folder is left alone, CLAUDE.md is created", () => {
  withProject({}, {}, (root) => {
    fs.mkdirSync(path.join(root, "AGENTS.md"));
    const r = applyAttachmentArtifacts(root, { ...OPTS, overwrite: true });
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "unreadable", "CLAUDE.md": "created" });
    assert.match(r.agentsDocWarning, /AGENTS\.md: it exists but is not a readable file/);
    assert.ok(fs.statSync(path.join(root, "AGENTS.md")).isDirectory());
  });
});

// ---------------------------------------------------------------- encodings

test("a doc that is not UTF-8 text is left byte for byte and reported; it is not copied", () => {
  const cases = {
    // "# 게임\r\n" as UTF-16LE with its byte-order mark.
    "UTF-16LE with BOM": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("# 게임\r\n", "utf16le")]),
    "UTF-16BE with BOM": Buffer.from([0xfe, 0xff, 0x00, 0x23, 0x00, 0x0a]),
    "UTF-16LE without BOM": Buffer.from("# Game\n", "utf16le"),
    // "# 한글\n" in CP949 / EUC-KR (한 = C7 D1, 글 = B1 DB): not valid UTF-8.
    "CP949": Buffer.from([0x23, 0x20, 0xc7, 0xd1, 0xb1, 0xdb, 0x0a]),
  };
  for (const [label, bytes] of Object.entries(cases)) {
    withProject({}, {}, (root) => {
      fs.writeFileSync(path.join(root, "AGENTS.md"), bytes);
      const r = applyAttachmentArtifacts(root, OPTS);
      assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "not-utf8", "CLAUDE.md": "not-created" }, label);
      assert.equal(r.agentsDoc, "skipped-existing", label);
      assert.ok(fs.readFileSync(path.join(root, "AGENTS.md")).equals(bytes), `${label}: bytes unchanged`);
      assert.equal(fs.existsSync(path.join(root, "CLAUDE.md")), false, label);
      assert.match(r.agentsDocWarning, /AGENTS\.md: it is not UTF-8 text/, label);
    });
  }
  // A non-UTF-8 CLAUDE.md next to a UTF-8 AGENTS.md: only AGENTS.md is updated.
  withProject({ "AGENTS.md": "# Mine\n" }, {}, (root) => {
    fs.writeFileSync(path.join(root, "CLAUDE.md"), cases.CP949);
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "not-utf8" });
    assert.ok(fs.readFileSync(path.join(root, "CLAUDE.md")).equals(cases.CP949));
  });
});

test("a UTF-8 doc with a byte-order mark keeps the mark and its text", () => {
  const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
  withProject({}, {}, (root) => {
    fs.writeFileSync(path.join(root, "AGENTS.md"), Buffer.concat([BOM, Buffer.from("# 게임\n")]));
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "copied" });
    const bytes = fs.readFileSync(path.join(root, "AGENTS.md"));
    assert.ok(bytes.subarray(0, 3).equals(BOM), "BOM kept");
    assert.equal(bytes.subarray(3).toString("utf8"), `# 게임\n\n${blockFor({})}`);
    assert.equal(applyAttachmentArtifacts(root, OPTS).agentsDocFiles["AGENTS.md"], "unchanged");
  });
});

// ---------------------------------------------------------------- docs that cannot be written

test("a read-only CLAUDE.md is left as is and attach still succeeds", (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores file permissions");
  withProject({ "AGENTS.md": "# Mine\n", "CLAUDE.md": "# Locked\n" }, {}, (root) => {
    fs.chmodSync(path.join(root, "CLAUDE.md"), 0o444);
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "unwritable" });
    assert.equal(read(root, "CLAUDE.md"), "# Locked\n");
    assert.match(r.agentsDocWarning, /CLAUDE\.md: it is read-only/);
  });
  // Read-only but already current: nothing to write, so no warning.
  withProject({ "AGENTS.md": "# Mine\n" }, {}, (root) => {
    applyAttachmentArtifacts(root, OPTS);
    fs.chmodSync(path.join(root, "CLAUDE.md"), 0o444);
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "unchanged", "CLAUDE.md": "unchanged" });
    assert.equal(r.agentsDocWarning, undefined);
  });
});

test("a CLAUDE.md that is a broken link is left alone: the link survives and attach still succeeds", (t) => {
  for (const makeDir of [false, true]) {
    withProject({ "AGENTS.md": "# Mine\n" }, {}, (root) => {
      // docs/ not committed (or present but without the file).
      if (makeDir) fs.mkdirSync(path.join(root, "docs"));
      if (!tryLink(path.join("docs", "CLAUDE.md"), path.join(root, "CLAUDE.md"))) {
        return t.skip("file symlinks need privilege on this Windows host");
      }
      const r = applyAttachmentArtifacts(root, OPTS);
      assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "dangling-link" });
      assert.match(r.agentsDocWarning, /CLAUDE\.md: it is a link to a file that does not exist/);
      assert.equal(fs.lstatSync(path.join(root, "CLAUDE.md")).isSymbolicLink(), true);
      assert.equal(fs.existsSync(path.join(root, "docs", "CLAUDE.md")), false, "nothing written through it");
      assert.ok(fs.existsSync(path.join(root, ".git", "hooks", "pre-commit")));
    });
  }
});

test("the only doc is a broken CLAUDE.md link: AGENTS.md gets the template, the link is left in place", (t) => {
  withProject({}, {}, (root) => {
    if (!tryLink(path.join("docs", "CLAUDE.md"), path.join(root, "CLAUDE.md"))) {
      return t.skip("file symlinks need privilege on this Windows host");
    }
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "created", "CLAUDE.md": "dangling-link" });
    assert.equal(r.agentsDoc, "created");
    assert.equal(read(root, "AGENTS.md"), renderTemplateDoc(AGENTS_MD_TEMPLATE, partsFor({})));
    assert.equal(fs.lstatSync(path.join(root, "CLAUDE.md")).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(root, "docs", "CLAUDE.md")), false);
  });
});

test("a read-only pre-#74 doc with the user's note is left as is, and no migration warning is given", (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores file permissions");
  const anchor = PRE_74_DOC.indexOf(`${TEMPLATE_ANCHOR_HEADING}\n`);
  const legacy = `${PRE_74_DOC.slice(0, anchor)}My note.\n\n${PRE_74_DOC.slice(anchor)}`;
  withProject({ "AGENTS.md": legacy }, {}, (root) => {
    fs.chmodSync(path.join(root, "AGENTS.md"), 0o444);
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "unwritable", "CLAUDE.md": "not-created" });
    assert.equal(read(root, "AGENTS.md"), legacy);
    assert.doesNotMatch(r.agentsDocWarning, /was removed and the section added/);
    assert.match(r.agentsDocWarning, /AGENTS\.md: it is read-only, so attach did not change it/);
  });
});

test("an AGENTS.md that is a folder is left alone and not used as a copy source", () => {
  withProject({}, {}, (root) => {
    fs.mkdirSync(path.join(root, "AGENTS.md"));
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "unreadable", "CLAUDE.md": "not-created" });
    assert.ok(fs.statSync(path.join(root, "AGENTS.md")).isDirectory());
    assert.equal(fs.existsSync(path.join(root, "CLAUDE.md")), false);
  });
});

test("rollback: when the second doc's write fails, the first doc gets its bytes and mode back and the link survives", (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores folder permissions");
  withProject({ "AGENTS.md": "# Mine\n" }, {}, (root) => {
    fs.chmodSync(path.join(root, "AGENTS.md"), 0o600);
    // CLAUDE.md links to a writable file in a read-only folder: the temp
    // file next to it cannot be made, so its write fails after AGENTS.md
    // was already written.
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "docs", "CLAUDE.md"), "# Claude\n");
    if (!tryLink(path.join("docs", "CLAUDE.md"), path.join(root, "CLAUDE.md"))) {
      return t.skip("file symlinks need privilege on this Windows host");
    }
    fs.chmodSync(path.join(root, "docs"), 0o555);
    try {
      assert.throws(() => applyAttachmentArtifacts(root, OPTS), /EACCES|EPERM/);
      assert.equal(read(root, "AGENTS.md"), "# Mine\n");
      assert.equal(fs.statSync(path.join(root, "AGENTS.md")).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(path.join(root, "CLAUDE.md")).isSymbolicLink(), true);
      assert.equal(read(root, "CLAUDE.md"), "# Claude\n");
    } finally {
      fs.chmodSync(path.join(root, "docs"), 0o755);
    }
  });
});
