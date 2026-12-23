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
 * is the migration of a doc written before #74, which replaces the unmarked
 * catalog attach wrote then (see `upsertManagedBlock`).
 *
 * Section content:
 *   - the skills catalog, then the active plugins' instructions — always;
 *   - before them, a short set of verse8 rules — unless the doc is the full
 *     verse8 template, which has them already. A template AGENTS.md lists
 *     `bun run dev` as its dev command; these rules are what tells the agent
 *     to use `verse8_preview` / `verse8_checkpoint` / `verse8_deploy`
 *     instead. They lead the section, so within the section a host that
 *     reads only the first 32 KiB (Codex `project_doc_max_bytes`) cuts the
 *     plugin instructions before them. Attach appends the section after
 *     the doc's own text (and refreshes it wherever it is later), so a doc
 *     already near 32 KiB pushes it out.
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
- Commit only with \`verse8_checkpoint\` or \`verse8_preview\` — never
  \`git commit\` or \`--no-verify\`; the commit-msg hook rejects others.
- Show a change with \`verse8_preview\` (commit + dev server) — never
  \`bun run dev\` / \`vite\` via Bash. \`bun run typecheck\` and \`bun test\`
  are fine.
- Publish only with \`verse8_deploy\` (\`dryRun: true\` first). A push
  deploys nothing. Never edit \`VITE_AGENT8_VERSE\` or \`.agent8.lock\`; on
  \`verse_identity_mismatch\` ask the user which game it is.
`;

/**
 * A heading only the verse8 template has (since its first version). Docs
 * written before #74 have it right after the unmarked catalog. Pinned by a
 * unit test.
 */
export const TEMPLATE_ANCHOR_HEADING = "## If you are not sure this project is attached";

/** The skills catalog's heading (`renderSkillsCatalog`). */
const CATALOG_HEADING = "## Available Verse8 skills";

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

/**
 * - `added` / `updated` / `unchanged`: the section was appended / refreshed
 *   / already current.
 * - `migrated`: a doc written before #74 had its unmarked catalog removed
 *   and the section appended at its end; nothing else in it changed.
 * - `migrated-kept-text`: the same, but text after the old catalog table
 *   (older plugin instructions, or the user's own notes) did not match what
 *   attach writes today, so it stayed where it was.
 * - `malformed`: one marker without the other, more than one of either, or
 *   the end before the start — left as is.
 * - `legacy-unrecognized`: a skills list outside any section that attach
 *   cannot safely replace (an old catalog without the shape attach wrote, or
 *   a section whose marker lines were deleted) — left as is rather than cut
 *   or listed twice.
 * - `unclosed-fence`: the doc ends inside a fenced code block, where an
 *   appended section would not be seen as markdown — left as is.
 */
export type ManagedBlockAction =
  | "added"
  | "updated"
  | "unchanged"
  | "migrated"
  | "migrated-kept-text"
  | "malformed"
  | "legacy-unrecognized"
  | "unclosed-fence";

interface LineSpan {
  start: number;
  /** Index just past the line's terminator (or the end of the text). */
  end: number;
}

interface ScannedLine extends LineSpan {
  /** The line without its terminator. */
  text: string;
  /** Inside a fenced code block (fence lines included). */
  inFence: boolean;
}

/**
 * Split `text` into lines and mark the ones inside fenced code blocks, the
 * CommonMark way: a fence opens with three or more backticks or tildes
 * (indented at most three spaces; a backtick fence's info string has no
 * backtick), and closes only on a line of the same character, at least as
 * long, with nothing after it but blanks. An unclosed fence runs to the end.
 */
function scanLines(text: string): { lines: ScannedLine[]; endsInFence: boolean } {
  const lines: ScannedLine[] = [];
  let fence: { char: string; len: number } | null = null;
  let at = 0;
  while (at < text.length) {
    const nl = text.indexOf("\n", at);
    const end = nl === -1 ? text.length : nl + 1;
    const raw = text.slice(at, nl === -1 ? text.length : nl).replace(/\r$/, "");
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        lines.push({ start: at, end, text: raw, inFence: true });
        fence = null;
      } else {
        lines.push({ start: at, end, text: raw, inFence: true });
      }
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
      if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
        fence = { char: open[1][0], len: open[1].length };
        lines.push({ start: at, end, text: raw, inFence: true });
      } else {
        lines.push({ start: at, end, text: raw, inFence: false });
      }
    }
    at = end;
  }
  return { lines, endsInFence: fence !== null };
}

/**
 * Lines outside fenced code blocks whose text (leading blanks aside) starts
 * with `prefix`. The whole line is the marker: attach rewrites it with the
 * section. A marker shown in a code block (as an example) is not one.
 */
function markerLines(text: string, prefix: string): LineSpan[] {
  return scanLines(text)
    .lines.filter((l) => !l.inFence && l.text.trimStart().startsWith(prefix))
    .map(({ start, end }) => ({ start, end }));
}

/**
 * Docs written before #74 hold the catalog unmarked, from its heading up to
 * the template's anchor heading. `eol` is the file's line ending: a file
 * committed with LF comes back CRLF on a Windows checkout
 * (`core.autocrlf=true`) without anyone editing it.
 *
 * `tableEnd` is just past the catalog's last table row. It is null when the
 * range does not have the shape every earlier attach wrote — the heading, a
 * blank line, one intro paragraph, a blank line, the table (or the
 * "no skills bundled" line) — so text there may be the user's.
 */
function findLegacyCatalog(
  text: string,
  eol: string,
): { start: number; tableEnd: number | null; end: number } | null {
  if (!isVerse8Template(text)) return null;
  const heading = `${CATALOG_HEADING}${eol}`;
  let start = 0;
  if (!text.startsWith(heading)) {
    const at = text.indexOf(`${eol}${heading}`);
    if (at === -1) return null;
    start = at + eol.length;
  }
  const next = text.indexOf(`${eol}${TEMPLATE_ANCHOR_HEADING}${eol}`, start);
  if (next === -1) return null;
  const end = next + eol.length;

  const lines = text.slice(start, end).split(eol);
  const lineAt = (i: number) => lines[i] ?? "\u0000";
  let i = 1;
  let ok = lineAt(i++) === "";
  if (ok && lineAt(i) === "_(no skills bundled)_") {
    i++;
  } else if (ok) {
    const introStart = i;
    while (lineAt(i) !== "" && !lineAt(i).startsWith("|") && i < lines.length) i++;
    ok = i > introStart && lineAt(i++) === "";
    ok = ok && lineAt(i++).startsWith("| Skill |") && lineAt(i++).startsWith("|--");
    while (ok && lineAt(i).startsWith("| `")) i++;
  }
  const tableEnd = ok ? start + lines.slice(0, i).reduce((n, l) => n + l.length + eol.length, 0) : null;
  return { start, tableEnd, end };
}

/**
 * Add or refresh the managed section in an existing agents doc. Refreshing
 * returns the text outside the marker lines byte for byte; adding keeps the
 * doc's text and appends a blank line (if it has none at the end) and the
 * section. A doc with one marker without the other, more than one of
 * either, or the end before the start is left as is (`malformed`) rather
 * than guessed at.
 *
 * A doc written before #74 (the full template with an unmarked catalog) has
 * that catalog — heading, intro and table — removed, and the section put
 * where a fresh template has it: after the "not sure this project is
 * attached" section, before the next heading (or at the end). The text
 * after the table up to the template's next heading goes too only when it
 * is today's plugin instructions; otherwise it stays where it was
 * (`migrated-kept-text`). A catalog without that shape is left alone.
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
    if (legacy.tableEnd === null) return { content: existing, action: "legacy-unrecognized" };
    const before = existing.slice(0, legacy.start);
    const after = existing.slice(legacy.end);
    // What follows the table: the plugin instructions that attach wrote, if
    // it still matches today's; anything else may be the user's and stays.
    const rest = existing.slice(legacy.tableEnd, legacy.end);
    const restNorm = rest.replace(/\r\n/g, "\n").trim();
    const matches = restNorm === "" || restNorm === parts.instructions.trim();
    // The section goes where a fresh template has it: right after the
    // "not sure this project is attached" section, ahead of the template's
    // rare-case notes (preview upload, VX Shop) — or at the end of a doc
    // from a template version that had none.
    const kept = matches ? "" : rest.replace(/^(\r?\n)+/, "");
    const remaining = `${before}${kept}${after}`;
    const block = render(remaining);
    // The anchor heading is where `after` starts (`findLegacyCatalog` ended
    // the old range there) — not the first occurrence of its text, which
    // could be an earlier copy in the user's own text or a code block.
    const anchorAt = before.length + kept.length;
    const scanned = scanLines(remaining);
    const nextHeading = scanned.lines.find(
      (l) => l.start > anchorAt && !l.inFence && /^ {0,3}##[ \t]/.test(l.text),
    );
    if (!nextHeading && scanned.endsInFence) {
      // Appended at the end, the section would sit inside the unclosed code
      // block and never be found again; leave the doc as it is.
      return { content: existing, action: "unclosed-fence" };
    }
    const content = nextHeading
      ? `${remaining.slice(0, nextHeading.start)}${block}${eol}${remaining.slice(nextHeading.start)}`
      : `${remaining}${separatorBefore(remaining, eol)}${block}`;
    return { content, action: matches ? "migrated" : "migrated-kept-text" };
  }

  // A skills list outside any section — a section whose marker lines were
  // deleted, or an old catalog without the template's shape — would be
  // listed twice if a new section were appended, and the old copy would
  // never be refreshed. Leave the doc for the user to fix.
  const scanned = scanLines(existing);
  if (scanned.lines.some((l) => !l.inFence && l.text.trim() === CATALOG_HEADING)) {
    return { content: existing, action: "legacy-unrecognized" };
  }

  if (scanned.endsInFence) return { content: existing, action: "unclosed-fence" };

  const block = render(existing);
  return { content: `${existing}${separatorBefore(existing, eol)}${block}`, action: "added" };
}

/** What goes between a doc and a section appended to it: one blank line. */
function separatorBefore(text: string, eol: string): string {
  if (text.length === 0 || text.endsWith(`${eol}${eol}`)) return "";
  return text.endsWith(eol) ? eol : `${eol}${eol}`;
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
