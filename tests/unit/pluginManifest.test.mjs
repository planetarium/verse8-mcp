// Plugin packaging invariants (plugins/verse8 + .claude-plugin/marketplace.json
// for Claude Code, .agents/plugins/marketplace.json for Codex).
//
// The plugin launches the published npm package with `npx`, and the Claude
// plugin directory blocks unpinned launchers. Every release therefore has to
// move five numbers together: package.json `version`, the `@verse8/mcp@x`
// pin in plugins/verse8/.mcp.json, plugins/verse8/.claude-plugin/plugin.json
// `version` (which is what makes installed users pick up the update), the
// `version` in plugins/verse8/.codex-plugin/plugin.json and the `@verse8/mcp@x`
// pin in plugins/verse8/.codex-plugin/mcp.json.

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
// and plugins/verse8/.codex-plugin/plugin.json. That file points `mcpServers`
// at its own server file, .codex-plugin/mcp.json (Claude's .mcp.json stays as
// it is). A path, not an inline object: Codex 0.141.0 and older read
// `mcpServers` only as a path and fail on the whole plugin.json otherwise.
// Its version and pin move with the other three.
const codexPlugin = readJson("plugins/verse8/.codex-plugin/plugin.json");
const codexMcp = readJson("plugins/verse8/.codex-plugin/mcp.json");
const codexMarketplace = readJson(".agents/plugins/marketplace.json");

test("Codex plugin.json name matches the Claude plugin and its version equals package.json version", () => {
  assert.equal(codexPlugin.name, plugin.name);
  assert.match(codexPlugin.version, EXACT);
  assert.equal(codexPlugin.version, pkg.version);
});

test("Codex plugin.json points mcpServers at .codex-plugin/mcp.json by a ./ path", () => {
  assert.equal(codexPlugin.mcpServers, "./.codex-plugin/mcp.json");
});

test("Codex server file launches the exact package.json version with a tool timeout of 300 s", () => {
  const server = codexMcp.mcpServers?.verse8;
  assert.ok(server, "mcpServers.verse8 missing");
  assert.equal(server.type, "stdio");
  assert.equal(server.command, "npx");
  assert.deepEqual(server.args, mcp.mcpServers.verse8.args);
  assert.ok(server.args.includes(`@verse8/mcp@${pkg.version}`));
  // A number: Codex drops a server whose tool_timeout_sec is a string, without
  // a warning. 300 s is what the docs promise; it also is Codex's own default
  // from 0.141.0 on (docs/manual-install.md).
  assert.equal(server.tool_timeout_sec, 300);
});

test("Codex plugin.json declares an empty hooks object", () => {
  // Without a `hooks` key Codex parses hooks/hooks.json and warns on its
  // Claude-only `modules` field.
  assert.deepEqual(codexPlugin.hooks, { hooks: {} });
});

test("Codex marketplace uses the Claude marketplace name and points at the same plugin folder", () => {
  // Same `verse8@verse8-plugins` on both hosts.
  assert.equal(codexMarketplace.name, marketplace.name);
  const entries = codexMarketplace.plugins.filter((p) => p.name === plugin.name);
  assert.equal(entries.length, 1, `.agents/plugins/marketplace.json needs exactly one entry named ${plugin.name}`);
  const entry = entries[0];
  assert.equal(entry.source.source, "local");
  // Codex refuses a local path that does not start with ./
  assert.ok(entry.source.path.startsWith("./"), `source.path is ${entry.source.path}`);
  assert.equal(path.resolve(ROOT, entry.source.path), PLUGIN_DIR);
  // NOT_AVAILABLE would make `codex plugin add verse8@verse8-plugins` fail.
  assert.equal(entry.policy?.installation, "AVAILABLE");
});

test("plugin folder has no lockfile or package manager config (directory holds/blocks)", () => {
  for (const f of ["package.json", "package-lock.json", "bun.lock", "bun.lockb", ".npmrc", "bunfig.toml"]) {
    assert.ok(!fs.existsSync(path.join(PLUGIN_DIR, f)), `${f} must not be in the plugin folder`);
  }
});
