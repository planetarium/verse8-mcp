// Plugin packaging invariants (plugins/verse8 + .claude-plugin/marketplace.json
// for Claude Code, .agents/plugins/marketplace.json for Codex).
//
// The plugin launches the published npm package with `npx`, and the Claude
// plugin directory blocks unpinned launchers. Every release therefore has to
// move five numbers together: package.json `version`, the `@verse8/mcp@x`
// pin in plugins/verse8/.mcp.json, plugins/verse8/.claude-plugin/plugin.json
// `version` (which is what makes installed users pick up the update), and the
// `version` and `@verse8/mcp@x` pin in plugins/verse8/.codex-plugin/plugin.json.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";

const ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN_DIR = path.join(ROOT, "plugins", "verse8");

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
}

const pkg = readJson("package.json");
const plugin = readJson("plugins/verse8/.claude-plugin/plugin.json");
const mcp = readJson("plugins/verse8/.mcp.json");
const marketplace = readJson(".claude-plugin/marketplace.json");
const EXACT = /^\d+\.\d+\.\d+$/;

test("plugin.json version equals package.json version", () => {
  assert.match(plugin.version, EXACT);
  assert.equal(plugin.version, pkg.version);
});

test(".mcp.json launches the exact package.json version of @verse8/mcp", () => {
  const server = mcp.mcpServers.verse8;
  assert.ok(server, "mcpServers.verse8 missing");
  assert.equal(server.command, "npx");
  const spec = server.args.find((a) => a.startsWith("@verse8/mcp"));
  assert.equal(spec, `@verse8/mcp@${pkg.version}`);
});

test("marketplace entry points at the plugin folder under the same name", () => {
  const entry = marketplace.plugins.find((p) => p.name === plugin.name);
  assert.ok(entry, `marketplace.json has no entry named ${plugin.name}`);
  assert.equal(path.resolve(ROOT, entry.source), PLUGIN_DIR);
});

test("plugin folder carries README (≥40 words outside code blocks) and LICENSE", () => {
  const readme = fs.readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8");
  const prose = readme.replace(/```[\s\S]*?```/g, " ");
  assert.ok(prose.split(/\s+/).filter(Boolean).length >= 40);
  assert.ok(fs.existsSync(path.join(PLUGIN_DIR, "LICENSE")));
});

// Codex reads the same plugin folder through .agents/plugins/marketplace.json
// and plugins/verse8/.codex-plugin/plugin.json, which carries its own server
// declaration (Codex accepts `tool_timeout_sec` there; Claude's .mcp.json
// stays as it is). Its version and pin move with the other three.
const codexPlugin = readJson("plugins/verse8/.codex-plugin/plugin.json");
const codexMarketplace = readJson(".agents/plugins/marketplace.json");

test("Codex plugin.json version equals package.json version", () => {
  assert.equal(codexPlugin.name, plugin.name);
  assert.equal(codexPlugin.version, pkg.version);
});

test("Codex plugin.json launches the exact package.json version with a tool timeout of at least 300 s", () => {
  const server = codexPlugin.mcpServers?.verse8;
  assert.ok(server, "mcpServers.verse8 missing");
  assert.equal(server.type, "stdio");
  assert.equal(server.command, "npx");
  assert.deepEqual(server.args, mcp.mcpServers.verse8.args);
  assert.ok(server.args.includes(`@verse8/mcp@${pkg.version}`));
  // Codex defaults to 60 s; asset generation needs 120-180 s and
  // verse8_upload_project of a large folder 300 s (docs/manual-install.md).
  assert.ok(server.tool_timeout_sec >= 300, `tool_timeout_sec is ${server.tool_timeout_sec}`);
});

test("Codex plugin.json declares empty hooks so Codex skips the Claude-only hooks/hooks.json", () => {
  // Without a `hooks` key Codex parses hooks/hooks.json and warns on its
  // Claude-only `modules` field.
  assert.deepEqual(codexPlugin.hooks, { hooks: {} });
});

test("Codex marketplace uses the Claude marketplace name and points at the same plugin folder", () => {
  // Same `verse8@verse8-plugins` on both hosts.
  assert.equal(codexMarketplace.name, marketplace.name);
  const entry = codexMarketplace.plugins.find((p) => p.name === plugin.name);
  assert.ok(entry, `.agents/plugins/marketplace.json has no entry named ${plugin.name}`);
  assert.equal(entry.source.source, "local");
  assert.equal(path.resolve(ROOT, entry.source.path), PLUGIN_DIR);
});

test("plugin folder has no lockfile or package manager config (directory holds/blocks)", () => {
  for (const f of ["package.json", "package-lock.json", "bun.lock", "bun.lockb", ".npmrc", "bunfig.toml"]) {
    assert.ok(!fs.existsSync(path.join(PLUGIN_DIR, f)), `${f} must not be in the plugin folder`);
  }
});
