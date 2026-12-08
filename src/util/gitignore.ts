/**
 * The patterns of one .gitignore file, matched the way git matches them
 * (gitignore(5)), against one path at a time:
 *
 *  - a blank line or a line starting with `#` is skipped (`\#` is a `#`);
 *    trailing spaces are dropped unless escaped with `\`;
 *  - a leading `!` re-includes (`\!` is a `!`);
 *  - a trailing `/` matches folders only;
 *  - a pattern with a `/` at its start or middle is relative to the
 *    .gitignore's folder; one without matches the name at any depth;
 *  - `*` and `?` do not match `/`; `[...]` is a class (`[!...]` / `[^...]`
 *    negates); `\` escapes the next character;
 *  - a leading `**` and slash matches in every folder, a trailing slash
 *    and `**` everything inside, a `**` between slashes zero or more
 *    folders; any other `**` is a plain `*`;
 *  - the last pattern that matches decides.
 *
 * Only the path itself is judged. Its folders are the caller's to judge
 * (git does not look inside an ignored folder, and the upload's walk does
 * not either), so a file of a folder that a deeper .gitignore re-included
 * is matched on its own, as git matches it.
 *
 * Written here rather than taken from a library: a public `ignore` package
 * call also judges the path's parent folders under the same file's
 * patterns, which differs from git when a deeper file re-includes a folder.
 */

export interface GitignoreRule {
  re: RegExp;
  negative: boolean;
  dirOnly: boolean;
  /** Matched against the whole path relative to the .gitignore's folder, not just the name. */
  anchored: boolean;
}

/** A character class at `glob[i]` (`[`), as a regex class and the index after it, or null when it is not closed. */
function charClass(glob: string, i: number): { re: string; next: number } | null {
  let j = i + 1;
  let negate = false;
  if (glob[j] === "!" || glob[j] === "^") {
    negate = true;
    j++;
  }
  let body = "";
  let first = true;
  for (; j < glob.length; j++) {
    const c = glob[j];
    if (c === "]" && !first) return { re: `[${negate ? "^" : ""}${body}]`, next: j + 1 };
    first = false;
    if (c === "\\" && j + 1 < glob.length) {
      j++;
      body += `\\${glob[j]}`;
    } else if (c === "/") {
      return null;
    } else if (c === "]" || c === "^" || c === "\\" || c === "[") {
      body += `\\${c}`;
    } else {
      body += c;
    }
  }
  return null;
}

const escapeRe = (c: string): string => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The regex body of a glob (no anchors). */
function globToRe(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; ) {
    if (glob.startsWith("**", i)) {
      const atStart = i === 0;
      const before = atStart || glob[i - 1] === "/";
      const after = i + 2 === glob.length ? "end" : glob[i + 2] === "/" ? "slash" : "other";
      if (before && after === "slash") {
        // `**/` at the start or `/**/`: zero or more folders.
        out += "(?:[^/]*/)*";
        i += 3;
        continue;
      }
      if (before && after === "end" && !atStart) {
        // a trailing `/**`: everything inside.
        out += ".+";
        i += 2;
        continue;
      }
      if (atStart && after === "end") {
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 2;
      continue;
    }
    const c = glob[i];
    if (c === "*") {
      out += "[^/]*";
      i++;
    } else if (c === "?") {
      out += "[^/]";
      i++;
    } else if (c === "[") {
      const cls = charClass(glob, i);
      if (cls) {
        out += cls.re;
        i = cls.next;
      } else {
        out += "\\[";
        i++;
      }
    } else if (c === "\\" && i + 1 < glob.length) {
      out += escapeRe(glob[i + 1]);
      i += 2;
    } else {
      out += escapeRe(c);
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
export function parseGitignore(text: string, ignorecase: boolean): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const raw of text.split("\n")) {
    let line = trimTrailingSpaces(raw.replace(/\r$/, ""));
    if (line === "" || line.startsWith("#")) continue;
    let negative = false;
    if (line.startsWith("!")) {
      negative = true;
      line = line.slice(1);
    } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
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
    rules.push({ re: new RegExp(`^${globToRe(line)}$`, ignorecase ? "i" : ""), negative, dirOnly, anchored });
  }
  return rules;
}

/**
 * What these rules say about `relPosix` (relative to the .gitignore's
 * folder, `/`-separated, no trailing `/`): ignored, re-included, or
 * neither when no rule matches. `isDir`: the path is a folder.
 */
export function matchGitignore(rules: GitignoreRule[], relPosix: string, isDir: boolean): { ignored: boolean; unignored: boolean } {
  const name = relPosix.slice(relPosix.lastIndexOf("/") + 1);
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i];
    if (r.dirOnly && !isDir) continue;
    if (r.re.test(r.anchored ? relPosix : name)) return { ignored: !r.negative, unignored: r.negative };
  }
  return { ignored: false, unignored: false };
}
