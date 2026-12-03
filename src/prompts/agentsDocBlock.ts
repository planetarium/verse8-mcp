/**
 * The verse8-mcp managed section of AGENTS.md / CLAUDE.md (#74).
 *
 * `verse8_attach` owns only the two marker lines below and the text between
 * them. A project that already has its own agents doc — the AGENTS.md of a
 * web 3D template (`basic-3d` and its `basic-3d-*` variants), or one the
 * user wrote — keeps its own text; attach appends the section once (after
 * a blank line, if the doc does not end in one) and refreshes it in place
 * on every later run, so the skill catalog follows the installed skills
 * without `overwriteAgentsDoc`. The only other change outside the section
 * is the migration of a doc written before #74 (see `upsertManagedBlock`).
 *
 * Section content:
 *   - the skills catalog, then the active plugins' instructions — always;
 *   - before them, a short set of verse8 rules — unless the doc is the full
 *     verse8 template, which has them already. A template AGENTS.md lists
 *     `bun run dev` as its dev command; these rules are what tells the agent
 *     to use `verse8_preview` / `verse8_checkpoint` / `verse8_deploy`
 *     instead. They lead the section, so within the section a host that
 *     reads only the first 32 KiB (Codex `project_doc_max_bytes`) cuts the
 *     plugin instructions before them. The section as a whole sits after
 *     the doc's own text, so a doc already near 32 KiB pushes it out.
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
 * Rules for a doc that is not the verse8 template. Kept short: it is added
 * to docs we do not own, ahead of a catalog that can run to several KiB.
 * Scoped to agents that have the verse8-mcp tools, since other agents (the
 * web editor's) may read the same committed file.
 */
export const AGENTS_BLOCK_RULES = `## Verse8 rules (verse8-mcp)

This is a Verse8 project. When the verse8-mcp tools (\`verse8_*\`) are
available, these rules win over anything else in this file:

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

/**
 * A heading only the verse8 template has (since its first version), right
 * after the catalog placeholder. Pinned by a unit test.
 */
export const TEMPLATE_ANCHOR_HEADING = "## If you are not sure this project is attached";

/**
 * True when `text` is the full verse8 template (which carries its own
 * rules). A user doc that merely mentions `verse8_checkpoint` is not.
 */
export function isVerse8Template(text: string): boolean {
  return text.includes("verse8_checkpoint") && text.includes(TEMPLATE_ANCHOR_HEADING);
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

/**
 * Lines whose text (leading blanks aside) starts with `prefix`. The whole
 * line is the marker: attach rewrites it with the section. Lines inside a
 * fenced code block (a doc that shows the marker as an example) are not
 * markers.
 */
function markerLines(text: string, prefix: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let inFence = false;
  let at = 0;
  while (at < text.length) {
    const nl = text.indexOf("\n", at);
    const end = nl === -1 ? text.length : nl + 1;
    const line = text.slice(at, nl === -1 ? text.length : nl).trimStart();
    if (/^(```|~~~)/.test(line)) inFence = !inFence;
    else if (!inFence && line.startsWith(prefix)) spans.push({ start: at, end });
    at = end;
  }
  return spans;
}

/**
 * Docs written before #74 hold the catalog unmarked, from its heading up to
 * the template's anchor heading. `eol` is the file's line ending: a file
 * committed with LF comes back CRLF on a Windows checkout
 * (`core.autocrlf=true`) without anyone editing it.
 */
function findLegacyCatalog(text: string, eol: string): { start: number; end: number } | null {
  if (!isVerse8Template(text)) return null;
  const heading = `## Available Verse8 skills${eol}`;
  let start = 0;
  if (!text.startsWith(heading)) {
    const at = text.indexOf(`${eol}${heading}`);
    if (at === -1) return null;
    start = at + eol.length;
  }
  const next = text.indexOf(`${eol}${TEMPLATE_ANCHOR_HEADING}${eol}`, start);
  if (next === -1) return null;
  return { start, end: next + eol.length };
}

/**
 * Add or refresh the managed section in an existing agents doc. Refreshing
 * returns the text outside the marker lines byte for byte; adding keeps the
 * doc's text and appends a blank line (if it has none at the end) and the
 * section. A doc that does not
 * have exactly one start and one end marker (either missing, or more than
 * one), or has the end before the start, is left as is (`malformed`)
 * rather than guessed at.
 *
 * A doc written before #74 (the full template with an unmarked catalog) has
 * the range from the catalog heading up to the template's next heading
 * replaced by the section — that range was the catalog attach wrote.
 */
export function upsertManagedBlock(
  existing: string,
  parts: { catalog: string; instructions: string },
): { content: string; action: ManagedBlockAction } {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const render = (outside: string) => {
    const block = renderManagedBlock({ ...parts, withRules: !isVerse8Template(outside) });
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
    let block = render(before + after);
    // The end marker may be the last line with no line break after it.
    if (ends[0].end === existing.length && !existing.endsWith("\n")) {
      block = block.slice(0, block.length - eol.length);
    }
    const content = before + block + after;
    return { content, action: content === existing ? "unchanged" : "updated" };
  }

  const legacy = findLegacyCatalog(existing, eol);
  if (legacy) {
    const before = existing.slice(0, legacy.start);
    const after = existing.slice(legacy.end);
    const block = render(before + after);
    // The template keeps a blank line between the section and the next heading.
    return { content: `${before}${block}${eol}${after}`, action: "updated" };
  }

  const block = render(existing);
  if (existing.length === 0) return { content: block, action: "added" };
  const sep = existing.endsWith(`${eol}${eol}`) ? "" : existing.endsWith(eol) ? eol : `${eol}${eol}`;
  return { content: `${existing}${sep}${block}`, action: "added" };
}

/**
 * True when a CLAUDE.md's own text (outside the section) is only Claude
 * Code imports, one of them AGENTS.md — the agent already reads AGENTS.md
 * through it, so a section here would load the catalog twice.
 */
export function onlyImportsAgentsDoc(text: string): boolean {
  const starts = markerLines(text, START_PREFIX);
  const ends = markerLines(text, END_PREFIX);
  const own =
    starts.length === 1 && ends.length === 1 && ends[0].start > starts[0].start
      ? text.slice(0, starts[0].start) + text.slice(ends[0].end)
      : text;
  const lines = own.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  return (
    lines.length > 0 &&
    lines.every((l) => l.startsWith("@")) &&
    lines.some((l) => l === "@AGENTS.md" || l === "@./AGENTS.md")
  );
}
