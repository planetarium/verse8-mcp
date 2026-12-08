/**
 * The patterns of one .gitignore file, matched the way git matches them
 * (gitignore(5), git's wildmatch), against one path at a time:
 *
 *  - a UTF-8 byte-order mark at the start of the file is skipped; patterns
 *    are taken as written, and file names are made composed (NFC) on
 *    macOS only, as git does there;
 *  - a blank line or a line starting with `#` is skipped (`\#` is a `#`);
 *    trailing spaces are dropped unless escaped with `\`;
 *  - a leading `!` re-includes (`\!` is a `!`);
 *  - a trailing `/` matches folders only;
 *  - a pattern with a `/` at its start or middle is relative to the
 *    .gitignore's folder; one without matches the name at any depth;
 *  - `*` and `?` do not match `/`; `[...]` is a class (`[!...]` / `[^...]`
 *    negates, `a-z` ranges, POSIX classes such as `[:digit:]`, `\x` is a
 *    literal x); `\` escapes the next character;
 *  - a leading `**` and slash matches in every folder, a trailing slash
 *    and `**` everything inside, a `**` between slashes zero or more
 *    folders; any other `**` is a plain `*`;
 *  - a range whose start is after its end adds nothing (`[z-a]` is `[z]`);
 *  - a pattern git cannot match — an
 *    unknown POSIX class, a `[` that is never closed, a trailing lone `\` —
 *    matches nothing, as in git;
 *  - the last pattern that matches decides.
 *
 * Matching never backtracks: a pattern is a small automaton and a name is
 * read once, carrying the set of pattern positions it can be at, so the
 * cost is at most (pattern length × name length) whatever the pattern —
 * `*a*a*a*a*a*b` against a long name costs no more than any other pattern.
 * A caller can also give a budget for the whole walk (GitignoreBudget).
 *
 * Only the path itself is judged. Its folders are the caller's to judge
 * (git does not look inside an ignored folder, and the upload's walk does
 * not either), so a file of a folder that a deeper .gitignore re-included
 * is matched on its own, as git matches it.
 */

type Token =
  | { t: "char"; c: string }
  | { t: "one" } // `?`: one character but `/`
  | { t: "class"; test: (c: string) => boolean } // never `/`
  | { t: "star" } // `*`: any run without `/`
  | { t: "any" } // one character, `/` included
  | { t: "anystar" } // any run, `/` included
  | { t: "dirs" }; // zero or more "<segment>/" groups

export interface GitignoreRule {
  /** null when git would match nothing with this pattern. */
  tokens: Token[] | null;
  negative: boolean;
  dirOnly: boolean;
  /** Matched against the whole path relative to the .gitignore's folder, not just the name. */
  anchored: boolean;
  ignorecase: boolean;
  /** The pattern is this text exactly (no wildcard): compared directly. */
  exact?: string;
  /** The pattern is `*` then this text (no other wildcard): a suffix check. */
  suffix?: string;
}

/** Plain-text shortcuts for the commonest patterns (`node_modules`, `*.log`). */
function shortcuts(tokens: Token[] | null, ignorecase: boolean): { exact?: string; suffix?: string } {
  if (!tokens) return {};
  const fold = (s: string): string => (ignorecase ? s.toLowerCase() : s);
  const lit = (ts: Token[]): string | null => (ts.every((t) => t.t === "char") ? ts.map((t) => (t as { c: string }).c).join("") : null);
  const all = lit(tokens);
  if (all !== null) return { exact: fold(all) };
  if (tokens[0].t === "star") {
    const rest = lit(tokens.slice(1));
    if (rest !== null) return { suffix: fold(rest) };
  }
  return {};
}

/** Lines longer than this are not patterns a project writes; they are skipped. */
export const MAX_GITIGNORE_LINE = 4096;
/** Patterns past this many in one file are not read. */
export const MAX_GITIGNORE_RULES = 10_000;

const POSIX: Record<string, (c: string) => boolean> = {
  alnum: (c) => /[A-Za-z0-9]/.test(c),
  alpha: (c) => /[A-Za-z]/.test(c),
  blank: (c) => c === " " || c === "\t",
  cntrl: (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
  digit: (c) => c >= "0" && c <= "9",
  graph: (c) => c.charCodeAt(0) > 32 && c.charCodeAt(0) < 127,
  lower: (c) => c >= "a" && c <= "z",
  print: (c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) < 127,
  punct: (c) => /[!-/:-@[-`{-~]/.test(c),
  space: (c) => /[ \t\n\r\f\v]/.test(c),
  upper: (c) => c >= "A" && c <= "Z",
  xdigit: (c) => /[0-9A-Fa-f]/.test(c),
};

/**
 * The class at `glob[i]` (`[`), read as git's wildmatch reads it: a test
 * and the index after it, or "never" when git would make the pattern match
 * nothing (a class that is never closed, an unknown POSIX class, a `\` at
 * the very end). Each character is a member as it is read; a `-` between
 * two characters adds the range from the one before it to the one after
 * it, so a range whose start is after its end adds nothing (`[z-a]` holds
 * only `z`, as in git). A `\` makes the next character a plain member.
 */
function parseClass(glob: string, i: number, ignorecase: boolean): { test: (c: string) => boolean; next: number } | "never" {
  let j = i + 1;
  let negate = false;
  if (glob[j] === "!" || glob[j] === "^") {
    negate = true;
    j++;
  }
  const parts: Array<(c: string) => boolean> = [];
  let prev: string | null = null;
  let first = true;
  while (j < glob.length) {
    let c = glob[j];
    if (c === "]" && !first) {
      const inSet = (x: string): boolean => parts.some((p) => p(x) || (ignorecase && (p(x.toLowerCase()) || p(x.toUpperCase()))));
      return { test: (x) => x !== "/" && inSet(x) !== negate, next: j + 1 };
    }
    first = false;
    if (c === "\\") {
      j++;
      if (j >= glob.length) return "never";
      c = glob[j];
      const lit = c;
      parts.push((x) => x === lit);
      prev = c;
      j++;
      continue;
    }
    if (c === "-" && prev !== null && j + 1 < glob.length && glob[j + 1] !== "]") {
      let hi = glob[j + 1];
      j += 2;
      if (hi === "\\") {
        if (j >= glob.length) return "never";
        hi = glob[j];
        j++;
      }
      const lo = prev;
      if (lo <= hi) parts.push((x) => x >= lo && x <= hi);
      prev = null;
      continue;
    }
    if (c === "[" && glob[j + 1] === ":") {
      const end = glob.indexOf(":]", j + 2);
      if (end < 0) return "never";
      const name = glob.slice(j + 2, end);
      if (!Object.prototype.hasOwnProperty.call(POSIX, name)) return "never";
      parts.push(POSIX[name]);
      j = end + 2;
      prev = null;
      continue;
    }
    const lit = c;
    parts.push((x) => x === lit);
    prev = c;
    j++;
  }
  return "never";
}

/** The tokens of a glob, or null when git would match nothing with it. */
function tokenize(glob: string, ignorecase: boolean): Token[] | null {
  const out: Token[] = [];
  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith("**", i)) {
      // A run of two or more stars is one `**`, as in git's wildmatch
      // (`***/foo` is `**/foo`).
      let k = i;
      while (glob[k] === "*") k++;
      const atStart = i === 0;
      const before = atStart || glob[i - 1] === "/";
      const after = k === glob.length ? "end" : glob[k] === "/" ? "slash" : "other";
      if (before && after === "slash") {
        out.push({ t: "dirs" });
        i = k + 1;
        continue;
      }
      if (before && after === "end" && !atStart) {
        out.push({ t: "any" }, { t: "anystar" });
        i = k;
        continue;
      }
      if (atStart && after === "end") {
        out.push({ t: "anystar" });
        i = k;
        continue;
      }
      if (out.length === 0 || out[out.length - 1].t !== "star") out.push({ t: "star" });
      i = k;
      continue;
    }
    const c = glob[i];
    if (c === "*") {
      // Consecutive stars are one star.
      if (out.length === 0 || out[out.length - 1].t !== "star") out.push({ t: "star" });
      i++;
    } else if (c === "?") {
      out.push({ t: "one" });
      i++;
    } else if (c === "[") {
      const cls = parseClass(glob, i, ignorecase);
      if (cls === "never") return null;
      out.push({ t: "class", test: cls.test });
      i = cls.next;
    } else if (c === "\\") {
      if (i + 1 >= glob.length) return null;
      out.push({ t: "char", c: glob[i + 1] });
      i += 2;
    } else {
      out.push({ t: "char", c });
      i++;
    }
  }
  return out;
}

/** The trailing spaces git drops: unescaped ones. */
function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " ") {
    // An escaped space (odd number of backslashes before it) stays.
    let k = end - 2;
    let slashes = 0;
    while (k >= 0 && line[k] === "\\") {
      slashes++;
      k--;
    }
    if (slashes % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

/** The rules of one .gitignore's text. `ignorecase`: match as a case-insensitive file system does (git's core.ignorecase). */
export function parseGitignore(text: string, ignorecase: boolean): GitignoreRule[] & { skipped: number } {
  const rules = [] as unknown as GitignoreRule[] & { skipped: number };
  rules.skipped = 0;
  // Patterns are taken as written; file names are made composed (NFC) on
  // macOS only, as git does there (see PRECOMPOSE_NAMES).
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (const raw of body.split("\n")) {
    if (rules.length >= MAX_GITIGNORE_RULES) {
      rules.skipped++;
      continue;
    }
    if (raw.length > MAX_GITIGNORE_LINE) {
      rules.skipped++;
      continue;
    }
    let line = trimTrailingSpaces(raw.replace(/\r$/, ""));
    if (line === "" || line.startsWith("#")) continue;
    let negative = false;
    // `\!` and `\#` are not a negation or a comment; the tokenizer reads the
    // `\` as an escape, as it does anywhere in a pattern.
    if (line.startsWith("!")) {
      negative = true;
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith("/") && !line.endsWith("\\/")) {
      dirOnly = true;
      line = line.replace(/\/+$/, "");
    }
    if (line === "") continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (line === "") continue;
    const tokens = tokenize(line, ignorecase);
    rules.push({ tokens, negative, dirOnly, anchored, ignorecase, ...shortcuts(tokens, ignorecase) });
  }
  return rules;
}

/** A shared allowance of matching steps for a whole walk. */
export interface GitignoreBudget {
  left: number;
}

export class GitignoreBudgetError extends Error {}

/**
 * Whether `tokens` match all of `text`. The set of pattern positions the
 * text can be at is carried along one character at a time (a position of
 * a `dirs` token also has an "inside a segment" state), so nothing is
 * ever tried twice: at most (tokens + 1) × 2 states per character.
 */
function matches(tokens: Token[], text: string, ignorecase: boolean): boolean {
  const n = tokens.length;
  // State s: 2*i = at token i, 2*i+1 = inside a segment of the `dirs` token i.
  let cur = new Uint8Array(2 * n + 2);
  let next = new Uint8Array(2 * n + 2);
  const close = (set: Uint8Array): void => {
    // Zero-width moves only go forward, so one pass in order closes the set.
    for (let i = 0; i < n; i++) {
      if (!set[2 * i]) continue;
      const t = tokens[i].t;
      if (t === "star" || t === "anystar" || t === "dirs") set[2 * (i + 1)] = 1;
    }
  };
  cur[0] = 1;
  close(cur);
  const fold = (s: string): string => (ignorecase ? s.toLowerCase() : s);
  for (const ch of text) {
    next.fill(0);
    let any = false;
    for (let i = 0; i < n; i++) {
      const tok = tokens[i];
      if (cur[2 * i]) {
        switch (tok.t) {
          case "char":
            if (fold(ch) === fold(tok.c)) {
              next[2 * (i + 1)] = 1;
              any = true;
            }
            break;
          case "one":
            if (ch !== "/") {
              next[2 * (i + 1)] = 1;
              any = true;
            }
            break;
          case "class":
            if (tok.test(ch)) {
              next[2 * (i + 1)] = 1;
              any = true;
            }
            break;
          case "any":
            next[2 * (i + 1)] = 1;
            any = true;
            break;
          case "star":
            if (ch !== "/") {
              next[2 * i] = 1;
              any = true;
            }
            break;
          case "anystar":
            next[2 * i] = 1;
            any = true;
            break;
          case "dirs":
            // `/` right away is an empty segment; anything else starts one.
            next[ch === "/" ? 2 * i : 2 * i + 1] = 1;
            any = true;
            break;
        }
      }
      if (tok.t === "dirs" && cur[2 * i + 1]) {
        // Inside a segment: `/` ends it (back to the token), anything else stays.
        next[ch === "/" ? 2 * i : 2 * i + 1] = 1;
        any = true;
      }
    }
    if (!any) return false;
    close(next);
    [cur, next] = [next, cur];
  }
  return cur[2 * n] === 1;
}

/**
 * Whether file names are made composed (NFC) before matching: on macOS
 * only, as git does there (core.precomposeunicode; macOS hands out
 * decomposed names). Elsewhere git compares the bytes as they are, so a
 * decomposed pattern matches a decomposed name and not a composed one.
 */
const PRECOMPOSE_NAMES = process.platform === "darwin";

/**
 * What these rules say about `relPosix` (relative to the .gitignore's
 * folder, `/`-separated, no trailing `/`): ignored, re-included, or
 * neither when no rule matches. `isDir`: the path is a folder. `budget`:
 * matching steps left for the whole walk; running out throws
 * GitignoreBudgetError.
 */
export function matchGitignore(
  rules: GitignoreRule[],
  relPosix: string,
  isDir: boolean,
  budget?: GitignoreBudget,
): { ignored: boolean; unignored: boolean } {
  if (PRECOMPOSE_NAMES) relPosix = relPosix.normalize("NFC");
  const name = relPosix.slice(relPosix.lastIndexOf("/") + 1);
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i];
    if (r.tokens === null) continue;
    if (r.dirOnly && !isDir) continue;
    const text = r.anchored ? relPosix : name;
    if (r.exact !== undefined || r.suffix !== undefined) {
      const t = r.ignorecase ? text.toLowerCase() : text;
      const hit =
        r.exact !== undefined
          ? t === r.exact
          : t.endsWith(r.suffix as string) && !t.slice(0, t.length - (r.suffix as string).length).includes("/");
      if (hit) return { ignored: !r.negative, unignored: r.negative };
      continue;
    }
    if (budget) {
      budget.left -= (r.tokens.length + 1) * (text.length + 1);
      if (budget.left < 0) throw new GitignoreBudgetError("the folder's .gitignore patterns take too long to apply");
    }
    if (matches(r.tokens, text, r.ignorecase)) return { ignored: !r.negative, unignored: r.negative };
  }
  return { ignored: false, unignored: false };
}
