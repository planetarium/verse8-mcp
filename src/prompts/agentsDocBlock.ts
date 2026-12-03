/**
 * The verse8-mcp managed section of AGENTS.md / CLAUDE.md (#74).
 *
 * `verse8_attach` owns only the text between the two marker lines below.
 * A project that already has its own agents doc — a web template's
 * AGENTS.md (basic-3d-*), or one the user wrote — keeps every byte outside
 * the markers; attach adds the section once and refreshes it in place on
 * every later run, so the skill catalog follows the installed skills
 * without `overwriteAgentsDoc`.
 *
 * Section content:
 *   - the skills catalog, then the active plugins' instructions — always;
 *   - before them, a short set of verse8 rules — only when the text outside
 *     the section carries no verse8 rules of its own (the full verse8
 *     template does). A template AGENTS.md lists `bun run dev` as its dev
 *     command; these rules are what tells the agent to use `verse8_preview`
 *     / `verse8_checkpoint` / `verse8_deploy` instead, and they come first
 *     so a host that reads only the first 32 KiB (Codex
 *     `project_doc_max_bytes`) cuts the plugin instructions, not them.
 *
 * The section also carries the `verse8-mcp` signature `detectAttachment`
 * looks for, so a project whose only agents doc is a template's counts as
 * attached once attach has run.
 */

export const AGENTS_BLOCK_START =
  "<!-- verse8-mcp:start — verse8_attach rewrites everything up to verse8-mcp:end -->";
export const AGENTS_BLOCK_END = "<!-- verse8-mcp:end -->";

const START_PREFIX = "<!-- verse8-mcp:start";
const END_PREFIX = "<!-- verse8-mcp:end";

/**
 * Rules for a doc that has none of verse8's own. Kept short: it is added to
 * docs we do not own, ahead of a catalog that can run to several KiB.
 */
export const AGENTS_BLOCK_RULES = `## Verse8 rules (verse8-mcp)

This is a Verse8 project attached to the verse8-mcp MCP server. Where the
text above says otherwise, these rules win:

- Start every turn with \`verse8_bootstrap({userRequest: "<user's message>"})\`
  and follow its \`workflow.nextAction\`.
- Commit only with \`verse8_checkpoint\` — never \`git commit\` or
  \`--no-verify\`; the commit-msg hook rejects other messages.
- Show a change with \`verse8_preview\` (commit + dev server) — never
  \`bun run dev\` / \`vite\` via Bash. \`bun run typecheck\` and \`bun test\`
  are fine.
- Publish only with \`verse8_deploy\` (\`dryRun: true\` first). A push
  deploys nothing. Never edit \`VITE_AGENT8_VERSE\`.
`;

/** True when `text` already carries verse8's rules (the full template does). */
export function hasVerse8Rules(text: string): boolean {
  return text.includes("verse8_checkpoint");
}

/**
 * The full verse8 template with its `{{SKILLS_CATALOG}}` placeholder
 * replaced by the managed section (no rules: the template has them).
 */
export function renderTemplateDoc(
  template: string,
  parts: { catalog: string; instructions: string },
): string {
  const block = renderManagedBlock({ ...parts, withRules: false });
  return template.replace("{{SKILLS_CATALOG}}", () => block.replace(/\n$/, ""));
}

/** The section, markers included, ending in a newline. */
export function renderManagedBlock(parts: {
  catalog: string;
  instructions: string;
  withRules: boolean;
}): string {
  const body = [
    parts.withRules ? AGENTS_BLOCK_RULES : "",
    parts.catalog,
    parts.instructions,
  ]
    .filter((s) => s.length > 0)
    .map((s) => s.replace(/\n+$/, ""))
    .join("\n\n");
  return `${AGENTS_BLOCK_START}\n${body}\n${AGENTS_BLOCK_END}\n`;
}

export type ManagedBlockAction = "added" | "updated" | "unchanged" | "malformed";

interface LineSpan {
  start: number;
  /** Index just past the line's terminator (or the end of the text). */
  end: number;
}

function markerLines(text: string, prefix: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let at = 0;
  while (at <= text.length) {
    const nl = text.indexOf("\n", at);
    const lineEnd = nl === -1 ? text.length : nl;
    if (text.slice(at, lineEnd).trimStart().startsWith(prefix)) {
      spans.push({ start: at, end: nl === -1 ? text.length : nl + 1 });
    }
    if (nl === -1) break;
    at = nl + 1;
  }
  return spans;
}

// Docs written before #74 hold the catalog unmarked, between these two
// headings of the verse8 template.
const LEGACY_CATALOG_HEADING = "## Available Verse8 skills\n";
const LEGACY_NEXT_HEADING = "## If you are not sure this project is attached\n";

function findLegacyCatalog(text: string): { start: number; end: number } | null {
  if (!hasVerse8Rules(text)) return null;
  // We wrote these files with LF; a CRLF copy was rewritten by someone else.
  if (text.includes("\r\n")) return null;
  let start = 0;
  if (!text.startsWith(LEGACY_CATALOG_HEADING)) {
    const at = text.indexOf(`\n${LEGACY_CATALOG_HEADING}`);
    if (at === -1) return null;
    start = at + 1;
  }
  const next = text.indexOf(`\n${LEGACY_NEXT_HEADING}`, start);
  if (next === -1) return null;
  return { start, end: next + 1 };
}

/**
 * Add or refresh the managed section in an existing agents doc. Text
 * outside the markers is returned byte for byte. A doc with more than one
 * start or end marker, or an end before the start, is left as is
 * (`malformed`) rather than guessed at.
 */
export function upsertManagedBlock(
  existing: string,
  parts: { catalog: string; instructions: string },
): { content: string; action: ManagedBlockAction } {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const render = (outside: string) => {
    const block = renderManagedBlock({ ...parts, withRules: !hasVerse8Rules(outside) });
    return eol === "\n" ? block : block.replace(/\n/g, "\r\n");
  };

  const starts = markerLines(existing, START_PREFIX);
  const ends = markerLines(existing, END_PREFIX);
  if (starts.length > 0 || ends.length > 0) {
    if (starts.length !== 1 || ends.length !== 1 || ends[0].start < starts[0].start) {
      return { content: existing, action: "malformed" };
    }
    const before = existing.slice(0, starts[0].start);
    const after = existing.slice(ends[0].end);
    const block = render(before + after);
    // The end marker may be the last line with no newline after it.
    const trimmedBlock =
      ends[0].end === existing.length && !existing.endsWith("\n")
        ? block.replace(/\r?\n$/, "")
        : block;
    const content = before + trimmedBlock + after;
    return { content, action: content === existing ? "unchanged" : "updated" };
  }

  const legacy = findLegacyCatalog(existing);
  if (legacy) {
    const before = existing.slice(0, legacy.start);
    const after = existing.slice(legacy.end);
    const block = render(before + after);
    // The template keeps a blank line between the section and the next heading.
    return { content: `${before}${block}\n${after}`, action: "updated" };
  }

  const block = render(existing);
  if (existing.length === 0) return { content: block, action: "added" };
  const sep = existing.endsWith(`${eol}${eol}`) ? "" : existing.endsWith(eol) ? eol : `${eol}${eol}`;
  return { content: `${existing}${sep}${block}`, action: "added" };
}
