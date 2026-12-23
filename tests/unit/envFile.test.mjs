// Unit tests for `.env` materialization.
//
// The verse8 runtime requires VITE_AGENT8_ACCOUNT + VITE_AGENT8_VERSE to
// exist in every attached project. `ensureVerseIdentity` enforces this with
// an "once set, never auto-overwritten" policy: a different logged-in
// wallet does NOT replace an existing binding — the user must opt into
// overwrite explicitly.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  ACCOUNT_KEY,
  VERSE_KEY,
  ensureVerseIdentity,
  parseDotenv,
  readEnvValue,
  upsertEnvLines,
} from "../../dist/context/envFile.js";

const WALLET_A = "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const WALLET_B = "0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

const readEnvAccount = (dir) => readEnvValue(dir, ACCOUNT_KEY, [".env"]).value;
const readEnvVerse = (dir) => readEnvValue(dir, VERSE_KEY, [".env"]).value;

function tmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "verse8-env-"));
}

function readEnv(projectDir) {
  return fs.readFileSync(path.join(projectDir, ".env"), "utf8");
}

// ------------------------------------------------------------------
// parseDotenv
// ------------------------------------------------------------------

test("parseDotenv: parses KEY=value pairs, ignores blanks and comments", () => {
  const raw = ["# header", "", "A=1", "B = two", "# inline-comment=no", "C=\"quoted\""].join("\n");
  const m = parseDotenv(raw);
  assert.equal(m.get("A"), "1");
  assert.equal(m.get("B"), "two");
  assert.equal(m.get("C"), "quoted");
  assert.equal(m.has("inline-comment"), false);
});

test("parseDotenv: last assignment wins", () => {
  const m = parseDotenv("X=old\nX=new\n");
  assert.equal(m.get("X"), "new");
});

test("parseDotenv: reads `export ` lines and trailing comments as dotenv (Vite, @agent8/deploy) does", () => {
  const m = parseDotenv(
    [
      "export A=1",
      "B=abc # note",
      "C=abc#note",
      'D="quoted # kept" # dropped',
      "E='single' # dropped",
      "F=",
      "G= # only a comment",
    ].join("\n"),
  );
  assert.equal(m.get("A"), "1");
  assert.equal(m.get("B"), "abc");
  assert.equal(m.get("C"), "abc");
  assert.equal(m.get("D"), "quoted # kept");
  assert.equal(m.get("E"), "single");
  assert.equal(m.get("F"), "");
  assert.equal(m.get("G"), "");
  assert.equal(m.has("export A"), false);
});

test("parseDotenv: a quoted value counts as quoted only when the closing quote ends the value (space or `#` after it); otherwise the whole text is the value, as dotenv reads it", () => {
  const m = parseDotenv(
    [
      'A="live"-staging',
      "B='live'x # note",
      'C="live" ',
      'D="live"#note',
      'E="live"  # note',
      "F=`live` # note",
      "G=`live`-x",
    ].join("\n"),
  );
  // Backticks quote like dotenv's other two quote characters.
  assert.equal(m.get("F"), "live");
  assert.equal(m.get("G"), "`live`-x");
  assert.equal(m.get("A"), '"live"-staging');
  assert.equal(m.get("B"), "'live'x");
  assert.equal(m.get("C"), "live");
  assert.equal(m.get("D"), "live");
  assert.equal(m.get("E"), "live");
});

test("parseDotenv: a lone CR ends a line, as in dotenv — a quoted value before it stays quoted and the next key is read", () => {
  const m = parseDotenv('VITE_AGENT8_VERSE="live"\rOTHER=keep\r\nLAST=1');
  assert.equal(m.get("VITE_AGENT8_VERSE"), "live");
  assert.equal(m.get("OTHER"), "keep");
  assert.equal(m.get("LAST"), "1");
});

test("readEnvVerse / readEnvAccount: a trailing comment and `export ` are not part of the value", () => {
  const dir = tmpProject();
  try {
    fs.writeFileSync(path.join(dir, ".env"), `export ${ACCOUNT_KEY}=${WALLET_A}\n${VERSE_KEY}=${WALLET_A}-1 # main verse\n`);
    assert.equal(readEnvAccount(dir), WALLET_A);
    assert.equal(readEnvVerse(dir), `${WALLET_A}-1`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------
// upsertEnvLines
// ------------------------------------------------------------------

test("upsertEnvLines: appends missing keys, preserves others", () => {
  const out = upsertEnvLines("EXISTING=1\n", [["VITE_AGENT8_ACCOUNT", "0xDEAD"]]);
  assert.match(out, /^EXISTING=1$/m);
  assert.match(out, /^VITE_AGENT8_ACCOUNT=0xDEAD$/m);
});

test("upsertEnvLines: replaces only the matching line", () => {
  const out = upsertEnvLines("A=old\nB=keep\n", [["A", "new"]]);
  assert.match(out, /^A=new$/m);
  assert.match(out, /^B=keep$/m);
});

test("upsertEnvLines: an `export KEY=` line is replaced in place, keeping the prefix, not duplicated", () => {
  const out = upsertEnvLines("export A=old\nB=keep\n", [["A", "new"]]);
  assert.equal(out, "export A=new\nB=keep\n");
});

test("upsertEnvLines: with `export KEY=a` then `KEY=b`, the line that is read (the last) is the one replaced", () => {
  const out = upsertEnvLines("export A=a\nA=b\nB=keep\n", [["A", "new"]]);
  assert.equal(out, "export A=a\nA=new\nB=keep\n");
  assert.equal(parseDotenv(out).get("A"), "new");
});

test("upsertEnvLines: a CRLF file keeps its lines apart — a replaced key does not swallow the line break before it", () => {
  const raw = "A=old\r\nFOO=1\r\nB=old\r\n";
  const out = upsertEnvLines(raw, [["A", "x"], ["B", "y"]]);
  assert.equal(out, "A=x\r\nFOO=1\r\nB=y\r\n");
  const m = parseDotenv(out);
  assert.equal(m.get("FOO"), "1");
  assert.equal(m.get("B"), "y");
});

test("ensureVerseIdentity: an empty verse (`export KEY=` or `KEY= # note`) counts as missing — a verse is minted, never reported as \"\"", () => {
  for (const line of [`export ${VERSE_KEY}=`, `${VERSE_KEY}= # note`]) {
    const dir = tmpProject();
    try {
      fs.writeFileSync(path.join(dir, ".env"), `${ACCOUNT_KEY}=${WALLET_A}\n${line}\n`);
      const r = ensureVerseIdentity(dir, WALLET_A);
      assert.equal(r.status, "added-missing", line);
      assert.match(r.verse, new RegExp(`^${WALLET_A}-\\d+$`), line);
      assert.equal(readEnvVerse(dir), r.verse, line);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  // An empty account is missing too: the login fills it, not "".
  const dir = tmpProject();
  try {
    fs.writeFileSync(path.join(dir, ".env"), `export ${ACCOUNT_KEY}=\n${VERSE_KEY}=${WALLET_A}-1\n`);
    const r = ensureVerseIdentity(dir, WALLET_A);
    assert.equal(r.status, "added-missing");
    assert.equal(r.account, WALLET_A);
    assert.equal(readEnvAccount(dir), WALLET_A);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureVerseIdentity overwrite: a CRLF .env stays readable — every key keeps its own line", () => {
  const dir = tmpProject();
  try {
    fs.writeFileSync(path.join(dir, ".env"), `${ACCOUNT_KEY}=${WALLET_A}\r\nFOO=1\r\n${VERSE_KEY}=${WALLET_A}-1\r\n`);
    const o = ensureVerseIdentity(dir, WALLET_B, { overwrite: true });
    // The exact body: every key on its own CRLF line (a lone CR would still
    // parse, so reading the values back would not show a joined line).
    assert.equal(readEnv(dir), `${ACCOUNT_KEY}=${WALLET_B}\r\nFOO=1\r\n${VERSE_KEY}=${o.verse}\r\n`);
    assert.doesNotMatch(readEnv(dir), /\r(?!\n)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureVerseIdentity: `export ` lines and trailing comments count as set — nothing is minted or rewritten (attach / checkpoint)", () => {
  const dir = tmpProject();
  try {
    const body = `export ${ACCOUNT_KEY}=${WALLET_A} # me\nexport ${VERSE_KEY}=${WALLET_A}-1 # main\n`;
    fs.writeFileSync(path.join(dir, ".env"), body);
    const r = ensureVerseIdentity(dir, WALLET_A);
    assert.deepEqual(r.written, [".agent8.lock"]);
    assert.equal(r.minted, false);
    assert.equal(r.verse, `${WALLET_A}-1`);
    assert.equal(readEnv(dir), body);
    // overwriteEnv replaces both lines in place.
    const o = ensureVerseIdentity(dir, WALLET_B, { overwrite: true });
    assert.equal(o.status, "overwrote");
    const after = readEnv(dir);
    assert.equal(after.split("\n").filter((l) => l.includes(VERSE_KEY)).length, 1, after);
    // The account line too: replaced in place, not left stale above a new one.
    assert.equal(after.split("\n").filter((l) => l.includes(ACCOUNT_KEY)).length, 1, after);
    assert.match(after, new RegExp(`^export ${ACCOUNT_KEY}=${WALLET_B}$`, "m"));
    assert.match(after, new RegExp(`^export ${VERSE_KEY}=${o.verse}$`, "m"));
    assert.equal(readEnvVerse(dir), o.verse);
    assert.equal(readEnvAccount(dir), WALLET_B);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------
// ensureVerseIdentity — lifecycle
// ------------------------------------------------------------------

test("ensureVerseIdentity: creates fresh .env with ACCOUNT + VERSE", () => {
  const dir = tmpProject();
  try {
    const r = ensureVerseIdentity(dir, WALLET_A);
    assert.equal(r.status, "created");
    assert.equal(r.account, WALLET_A);
    assert.match(r.verse, /^0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-\d{13}$/);
    const body = readEnv(dir);
    assert.match(body, new RegExp(`^${ACCOUNT_KEY}=${WALLET_A}$`, "m"));
    assert.match(body, new RegExp(`^${VERSE_KEY}=${WALLET_A}-\\d{13}$`, "m"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureVerseIdentity: idempotent when both keys already match", () => {
  const dir = tmpProject();
  try {
    ensureVerseIdentity(dir, WALLET_A);
    const body1 = readEnv(dir);
    const mtime1 = fs.statSync(path.join(dir, ".env")).mtimeMs;
    // wait a tick to ensure any write would change mtime
    const r = ensureVerseIdentity(dir, WALLET_A);
    assert.equal(r.status, "already-present");
    const body2 = readEnv(dir);
    assert.equal(body2, body1);
    const mtime2 = fs.statSync(path.join(dir, ".env")).mtimeMs;
    assert.equal(mtime2, mtime1, "already-present path must not rewrite the file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// INV-5: `.env` ACCOUNT/VERSE is immutable once set
test("ensureVerseIdentity: account mismatch → preserve + hint (no overwrite)", () => {
  const dir = tmpProject();
  try {
    ensureVerseIdentity(dir, WALLET_A);
    const before = readEnv(dir);
    // Silence the expected warn so test output stays clean.
    const origErr = console.error;
    console.error = () => {};
    let r;
    try {
      r = ensureVerseIdentity(dir, WALLET_B);
    } finally {
      console.error = origErr;
    }
    assert.equal(r.status, "mismatch-preserved");
    assert.equal(r.existingAccount, WALLET_A);
    assert.equal(r.currentAccount, WALLET_B);
    assert.match(r.hint, /overwriteEnv: true/);
    // File unchanged.
    assert.equal(readEnv(dir), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// INV-5: `.env` ACCOUNT/VERSE is immutable once set
// INV-7: `overwriteAllSkills: true` does not cascade to .env (and vice-versa)
test("ensureVerseIdentity: overwrite: true replaces account AND verse", () => {
  const dir = tmpProject();
  try {
    ensureVerseIdentity(dir, WALLET_A);
    const r = ensureVerseIdentity(dir, WALLET_B, { overwrite: true });
    assert.equal(r.status, "overwrote");
    assert.equal(r.account, WALLET_B);
    assert.match(r.verse, /^0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB-\d{13}$/);
    const body = readEnv(dir);
    assert.match(body, new RegExp(`^${ACCOUNT_KEY}=${WALLET_B}$`, "m"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// INV-5: `.env` ACCOUNT/VERSE is immutable once set
test("ensureVerseIdentity: VERSE reused verbatim when present", () => {
  const dir = tmpProject();
  try {
    // Hand-craft a .env with a specific VERSE timestamp we control.
    const fixedVerse = `${WALLET_A}-1000000000000`;
    fs.writeFileSync(
      path.join(dir, ".env"),
      `${ACCOUNT_KEY}=${WALLET_A}\n${VERSE_KEY}=${fixedVerse}\n`,
    );
    const r = ensureVerseIdentity(dir, WALLET_A);
    assert.deepEqual(r.written, [".agent8.lock"], ".env is not rewritten");
    assert.equal(r.verse, fixedVerse, "existing VERSE must not be regenerated");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureVerseIdentity: only VERSE missing → repair using existing ACCOUNT", () => {
  const dir = tmpProject();
  try {
    fs.writeFileSync(path.join(dir, ".env"), `${ACCOUNT_KEY}=${WALLET_A}\n`);
    const r = ensureVerseIdentity(dir, WALLET_A);
    assert.equal(r.status, "added-missing");
    assert.match(r.verse, /^0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-\d{13}$/);
    const body = readEnv(dir);
    assert.match(body, new RegExp(`^${VERSE_KEY}=${WALLET_A}-\\d{13}$`, "m"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureVerseIdentity: only ACCOUNT missing → patch without touching VERSE", () => {
  const dir = tmpProject();
  try {
    const keepVerse = `${WALLET_A}-1234567890123`;
    fs.writeFileSync(path.join(dir, ".env"), `${VERSE_KEY}=${keepVerse}\nOTHER=preserve\n`);
    const r = ensureVerseIdentity(dir, WALLET_A);
    assert.equal(r.status, "added-missing");
    assert.equal(r.verse, keepVerse);
    const body = readEnv(dir);
    assert.match(body, new RegExp(`^${ACCOUNT_KEY}=${WALLET_A}$`, "m"));
    assert.match(body, /^OTHER=preserve$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureVerseIdentity: skips when no wallet address", () => {
  const dir = tmpProject();
  try {
    const r = ensureVerseIdentity(dir, null);
    assert.equal(r.status, "skipped-not-logged-in");
    assert.equal(fs.existsSync(path.join(dir, ".env")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureVerseIdentity: preserves unrelated keys and comments", () => {
  const dir = tmpProject();
  try {
    fs.writeFileSync(
      path.join(dir, ".env"),
      `# top comment\nDEBUG=true\nOTHER_KEY=value\n`,
    );
    ensureVerseIdentity(dir, WALLET_A);
    const body = readEnv(dir);
    assert.match(body, /^# top comment$/m);
    assert.match(body, /^DEBUG=true$/m);
    assert.match(body, /^OTHER_KEY=value$/m);
    assert.match(body, new RegExp(`^${ACCOUNT_KEY}=${WALLET_A}$`, "m"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------
// readEnvAccount — lazy read helper
// ------------------------------------------------------------------

test("readEnvAccount: returns null when .env is absent", () => {
  const dir = tmpProject();
  try {
    assert.equal(readEnvAccount(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readEnvAccount: returns the account when present", () => {
  const dir = tmpProject();
  try {
    fs.writeFileSync(path.join(dir, ".env"), `${ACCOUNT_KEY}=${WALLET_A}\n`);
    assert.equal(readEnvAccount(dir), WALLET_A);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readEnvVerse: returns VITE_AGENT8_VERSE when present", () => {
  const dir = tmpProject();
  try {
    fs.writeFileSync(
      path.join(dir, ".env"),
      `${ACCOUNT_KEY}=${WALLET_A}\n${VERSE_KEY}=${WALLET_A}-999\n`,
    );
    assert.equal(readEnvVerse(dir), `${WALLET_A}-999`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readEnvVerse: returns null when VITE_AGENT8_VERSE missing", () => {
  const dir = tmpProject();
  try {
    fs.writeFileSync(path.join(dir, ".env"), "UNRELATED=x\n");
    assert.equal(readEnvVerse(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readEnvVerse: returns null when .env absent", () => {
  const dir = tmpProject();
  try {
    assert.equal(readEnvVerse(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// INV-14: a refused write names the tool that was called. verse8_checkpoint
// self-heals .env through this same helper, and its log used to tell the
// user to run verse8_attach again.
test("ensureVerseIdentity: a .env linked outside is refused, naming the calling tool", () => {
  const dir = tmpProject();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-env-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "env"), "");
    fs.symlinkSync(path.join(outside, "env"), path.join(dir, ".env"));
    for (const tool of ["verse8_checkpoint", "verse8_attach"]) {
      assert.throws(
        () => ensureVerseIdentity(dir, WALLET_A, { tool }),
        (e) => {
          assert.equal(e.name, "ProjectWriteError");
          assert.match(e.message, new RegExp(`${tool} writes only inside the project folder; remove or replace the link and run ${tool} again`));
          const other = tool === "verse8_attach" ? "verse8_checkpoint" : "verse8_attach";
          assert.doesNotMatch(e.message, new RegExp(other));
          assert.doesNotMatch(e.detail, /again/);
          return true;
        },
      );
    }
    assert.equal(fs.readFileSync(path.join(outside, "env"), "utf8"), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("ensureVerseIdentity: the not-logged-in hint names the calling tool", () => {
  const dir = tmpProject();
  try {
    assert.match(ensureVerseIdentity(dir, null, { tool: "verse8_checkpoint" }).hint, /then re-run verse8_checkpoint\./);
    assert.match(ensureVerseIdentity(dir, null).hint, /then re-run verse8_attach\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
