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
  renderTemplateDoc,
  upsertManagedBlock,
} from "../../dist/prompts/agentsDocBlock.js";
import { renderSkillsCatalog, renderPluginInstructions } from "../../dist/resources/skillCatalog.js";
import { listSkillResources, vendorPluginsRoot } from "../../dist/resources/skills.js";
import { selectProjectSkills } from "../../dist/resources/pluginGate.js";

/**
 * #74 — a project that already has AGENTS.md / CLAUDE.md (a web 3D
 * template's own AGENTS.md, or one the user wrote) gets the verse8-mcp
 * section with the skills catalog on a default attach; the text outside
 * the section stays byte for byte, and a re-attach refreshes the section
 * instead of adding a second one.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// agent8-templates main 2fcae55, basic-3d/AGENTS.md — the file the backend
// puts in a new basic-3d project's first commit.
const BASIC_3D_AGENTS = fs.readFileSync(
  path.resolve(here, "..", "fixtures", "templates", "basic-3d", "AGENTS.md"),
  "utf8",
);
// Same dependencies as that template's package.json (2fcae55).
const BASIC_3D_DEPS = {
  "@agent8/gameserver": "^2.0.1",
  "@react-three/drei": "^10.7.9",
  "@react-three/fiber": "^9.8.2",
  "@react-three/rapier": "^2.2.0",
  react: "~19.3.1",
  "react-dom": "~19.3.1",
  three: "^0.187.0",
};
const USER_AGENTS = "# My game\r\n\r\nUse tabs. Never touch `legacy/`.\r\n";
const OPTS = { overwrite: false, projectId: "test", walletAddress: null };

function project(files, deps = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-agents-section-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.mkdirSync(path.join(root, ".verse8"));
  fs.writeFileSync(path.join(root, ".verse8", "project.json"), '{"version":1,"projectId":"test"}\n');
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: deps }));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(root, name), body);
  return root;
}

const read = (root, name) => fs.readFileSync(path.join(root, name), "utf8");
const count = (text, needle) => text.split(needle).length - 1;

/** Text outside the section, for the byte-for-byte check. */
function outside(text) {
  const s = text.indexOf(AGENTS_BLOCK_START);
  const e = text.indexOf(AGENTS_BLOCK_END);
  assert.ok(s >= 0 && e > s, "section markers present and in order");
  const afterEnd = text.indexOf("\n", e) + 1;
  return text.slice(0, s) + text.slice(afterEnd);
}

function section(text) {
  return text.slice(text.indexOf(AGENTS_BLOCK_START), text.indexOf(AGENTS_BLOCK_END));
}

function partsFor(deps) {
  const root = project({}, deps);
  try {
    const sel = selectProjectSkills(listSkillResources(), root, vendorPluginsRoot());
    return { catalog: renderSkillsCatalog(sel.active), instructions: renderPluginInstructions(sel.plugins) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("attach on the basic-3d template: AGENTS.md gets the section, its own text is unchanged, CLAUDE.md is a copy, project counts as attached", () => {
  const root = project({ "AGENTS.md": BASIC_3D_AGENTS }, BASIC_3D_DEPS);
  try {
    assert.equal(detectAttachment(root).checks.agentsDoc, false, "the template's AGENTS.md alone carries no verse8 signature");
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r.agentsDoc, "updated");
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "copied" });

    const agents = read(root, "AGENTS.md");
    // Template text kept byte for byte; attach adds one blank line, then the section, at the end.
    assert.equal(agents, `${BASIC_3D_AGENTS}\n${agents.slice(agents.indexOf(AGENTS_BLOCK_START))}`);
    assert.ok(agents.endsWith(`${AGENTS_BLOCK_END}\n`));
    assert.equal(read(root, "CLAUDE.md"), agents);

    const s = section(agents);
    assert.match(s, /## Available Verse8 skills/);
    // Every installed skill has a catalog row.
    for (const name of fs.readdirSync(path.join(root, ".claude", "skills"))) {
      if (fs.existsSync(path.join(root, ".claude", "skills", name, "SKILL.md"))) {
        assert.ok(s.includes(`| \`${name}\` |`), `catalog row for installed skill ${name}`);
      }
    }
    // The template says `bun run dev`; the section's rules override it, and come first.
    assert.match(s, /never\s+`bun run dev`/);
    assert.ok(s.indexOf("## Verse8 rules") < s.indexOf("## Available Verse8 skills"));

    const state = detectAttachment(root);
    assert.equal(state.checks.agentsDoc, true);
    assert.equal(state.attached, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("attach on a user-written AGENTS.md (CRLF) and CLAUDE.md: each keeps every byte outside the section", () => {
  const userClaude = "# Claude notes\n\nPrefer small commits.";
  const root = project({ "AGENTS.md": USER_AGENTS, "CLAUDE.md": userClaude });
  try {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-added", "CLAUDE.md": "section-added" });
    const agents = read(root, "AGENTS.md");
    const claude = read(root, "CLAUDE.md");
    assert.ok(agents.startsWith(`${USER_AGENTS}\r\n${AGENTS_BLOCK_START}\r\n`));
    assert.equal(agents.replace(/\r\n/g, "").includes("\n"), false, "section follows the file's CRLF line ends");
    // No trailing newline in the user's file: a blank line is added before the section, nothing else.
    assert.ok(claude.startsWith(`${userClaude}\n\n${AGENTS_BLOCK_START}\n`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("re-attach refreshes the section in place: one section, outside text unchanged, nothing written when current", () => {
  const root = project({ "AGENTS.md": BASIC_3D_AGENTS });
  try {
    applyAttachmentArtifacts(root, OPTS);
    const first = read(root, "AGENTS.md");
    // The user edits around the section and inside it.
    const edited = `Intro line\n${first.replace("## Available Verse8 skills", "## stale")}Footer\n`;
    fs.writeFileSync(path.join(root, "AGENTS.md"), edited);

    // A dependency added since: the r3f plugin's skills must now be listed.
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: BASIC_3D_DEPS }));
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
    assert.equal(outside(second), outside(edited));

    const r3 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r3.agentsDoc, "skipped-existing");
    assert.deepEqual(r3.agentsDocFiles, { "AGENTS.md": "unchanged", "CLAUDE.md": "unchanged" });
    assert.equal(read(root, "AGENTS.md"), second);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a doc with two start markers is left exactly as is", () => {
  const broken = `# Mine\n${AGENTS_BLOCK_START}\nold\n${AGENTS_BLOCK_START}\n${AGENTS_BLOCK_END}\n`;
  const root = project({ "AGENTS.md": broken, "CLAUDE.md": "# other\n" });
  try {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r.agentsDocFiles["AGENTS.md"], "malformed-section");
    assert.equal(read(root, "AGENTS.md"), broken);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("only CLAUDE.md present: AGENTS.md is created as its copy", () => {
  const root = project({ "CLAUDE.md": "# Claude only\n" });
  try {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "copied", "CLAUDE.md": "section-added" });
    assert.equal(read(root, "AGENTS.md"), read(root, "CLAUDE.md"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a doc written before #74 (unmarked catalog in the full template) is migrated, not given a second catalog", () => {
  const parts = partsFor({});
  const catalogAndInstr = `${parts.catalog}\n${parts.instructions}`;
  const legacy = AGENTS_MD_TEMPLATE.replace("{{SKILLS_CATALOG}}", () => catalogAndInstr);
  const root = project({ "AGENTS.md": legacy, "CLAUDE.md": legacy });
  try {
    const r = applyAttachmentArtifacts(root, OPTS);
    assert.deepEqual(r.agentsDocFiles, { "AGENTS.md": "section-updated", "CLAUDE.md": "section-updated" });
    const agents = read(root, "AGENTS.md");
    // Same bytes a fresh attach writes, so it stays put on the next run.
    assert.equal(agents, renderTemplateDoc(AGENTS_MD_TEMPLATE, parts));
    assert.equal(count(agents, "## Available Verse8 skills"), 1);
    // The full template has its own rules: no second copy in the section.
    assert.doesNotMatch(section(agents), /## Verse8 rules/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a fresh attach writes the template with the section; the next attach changes nothing", () => {
  const root = project({});
  try {
    const r1 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r1.agentsDoc, "created");
    const agents = read(root, "AGENTS.md");
    assert.equal(count(agents, AGENTS_BLOCK_START), 1);
    const r2 = applyAttachmentArtifacts(root, OPTS);
    assert.equal(r2.agentsDoc, "skipped-existing");
    assert.equal(read(root, "AGENTS.md"), agents);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Codex reads only the first 32 KiB of AGENTS.md (`project_doc_max_bytes`).
test("size: the rules on a template doc stay small and inside the first 32 KiB, ahead of the catalog", () => {
  assert.ok(Buffer.byteLength(AGENTS_BLOCK_RULES) <= 900, `rules are ${Buffer.byteLength(AGENTS_BLOCK_RULES)} bytes`);
  const doc = upsertManagedBlock(BASIC_3D_AGENTS, partsFor(BASIC_3D_DEPS)).content;
  // basic-3d on its own stack: the whole doc, catalog and plugin rules included, fits.
  assert.ok(Buffer.byteLength(doc) <= 32 * 1024, `basic-3d AGENTS.md with the section is ${Buffer.byteLength(doc)} bytes`);
});

test("size: the markers and catalog intro do not grow the full template past its pre-#74 size", () => {
  // Pre-#74: the catalog intro (heading through the table header) plus the
  // newline before the plugin instructions was 687 bytes, with no markers.
  // Now the markers + intro must fit in that.
  const parts = partsFor({});
  const rows = parts.catalog.slice(parts.catalog.indexOf("|-------|---------|---------|\n") + 30);
  const overhead =
    Buffer.byteLength(renderTemplateDoc("{{SKILLS_CATALOG}}", parts)) -
    Buffer.byteLength(rows) -
    Buffer.byteLength(parts.instructions);
  assert.ok(overhead <= 687, `section overhead is ${overhead} bytes`);
});
