import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import * as url from "node:url";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const GUARD = path.join(REPO_ROOT, "scripts", "prepublish-guard.sh");

function runGuard(cwd) {
  const res = spawnSync("bash", [GUARD], {
    cwd,
    encoding: "utf8",
    env: { ...process.env },
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

/**
 * Stand up a scratch package mirroring the repo layout the guard expects:
 * package.json with a `files` allow-list, plus whatever fixture content
 * the caller wants to seed into dist/ or skills/. `npm pack --dry-run`
 * walks the allow-list from this cwd, so the guard scans ONLY our
 * seeded files.
 */
function scratchPkg(seedFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-prepublish-"));
  const pkg = {
    name: "verse8-guard-test",
    version: "0.0.0",
    files: ["dist/**/*.js", "dist/**/*.d.ts", "hooks/", "skills/**", "README.md"],
  };
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  fs.writeFileSync(path.join(dir, "README.md"), "# test fixture\n");
  for (const [rel, body] of Object.entries(seedFiles)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return {
    dir,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    },
  };
}

test("prepublish-guard: clean tree exits 0", () => {
  const pkg = scratchPkg({
    "dist/index.js": "export const hello = 'world';\n",
    "dist/index.d.ts": "export declare const hello: string;\n",
  });
  try {
    const res = runGuard(pkg.dir);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.match(res.stdout, /0 secret matches/);
  } finally {
    pkg.cleanup();
  }
});

test("prepublish-guard: glpat-* token in dist/ fails", () => {
  const pkg = scratchPkg({
    "dist/index.js":
      "export const leaked = 'token=glpat-abcdefghijklmnopqrstuvwxyz1234';\n",
  });
  try {
    const res = runGuard(pkg.dir);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /glpat-shape/);
  } finally {
    pkg.cleanup();
  }
});

test("prepublish-guard: sourcemap (.map) in tarball fails even when not a real secret", () => {
  const pkg = scratchPkg({
    "dist/leaked.js": "export const safe = 1;\n",
  });
  // Seed the .map file separately so we can also list it explicitly in
  // files; the scratchPkg uses dist/**/*.js allow-list which excludes .map.
  // So add a broader allow-list for this test.
  const pkgJson = JSON.parse(fs.readFileSync(path.join(pkg.dir, "package.json"), "utf8"));
  pkgJson.files = ["dist/**"];
  fs.writeFileSync(
    path.join(pkg.dir, "package.json"),
    JSON.stringify(pkgJson, null, 2),
  );
  fs.writeFileSync(path.join(pkg.dir, "dist", "leaked.js.map"), "{}\n");
  try {
    const res = runGuard(pkg.dir);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /sourcemap in tarball/);
  } finally {
    pkg.cleanup();
  }
});

test("prepublish-guard: docstring reference to 'Bearer token' does NOT false-positive", () => {
  const pkg = scratchPkg({
    "dist/docs.js":
      "// Authorization: Bearer token — this is documentation, not a secret.\n",
  });
  try {
    const res = runGuard(pkg.dir);
    assert.equal(res.status, 0, `false-positive on documentation: ${res.stderr}`);
  } finally {
    pkg.cleanup();
  }
});

test("prepublish-guard: realistic Bearer value (20+ chars) fails", () => {
  const pkg = scratchPkg({
    "dist/leak.js":
      "const h = 'Bearer eyJabc.xyzpayloadLongEnoughToTrip.sig';\n",
  });
  try {
    const res = runGuard(pkg.dir);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /bearer-shape/);
  } finally {
    pkg.cleanup();
  }
});

test("prepublish-guard: wallet env binding with hex value fails; placeholder text does not", () => {
  // Realistic leak → fail.
  const hotPkg = scratchPkg({
    "dist/env.js":
      "export const x = 'VITE_AGENT8_ACCOUNT=0xdeadBEEFdeadBEEFdeadBEEFdeadBEEFdeadBEEF';\n",
  });
  try {
    const hotRes = runGuard(hotPkg.dir);
    assert.notEqual(hotRes.status, 0);
    assert.match(hotRes.stderr, /wallet_env-shape/);
  } finally {
    hotPkg.cleanup();
  }
  // Docstring reference → pass.
  const coldPkg = scratchPkg({
    "dist/docs.js": "// VITE_AGENT8_ACCOUNT= 0x…is the wallet key.\n",
  });
  try {
    const coldRes = runGuard(coldPkg.dir);
    assert.equal(coldRes.status, 0);
  } finally {
    coldPkg.cleanup();
  }
});

// A Windows clone with core.autocrlf=true checks the hook scripts out as
// `#!/bin/sh\r\n`; shipped that way they fail on macOS and Linux with
// "/bin/sh^M: bad interpreter". `.gitattributes` keeps clones LF; this is
// the backstop at the tarball boundary. (dist/ is built by tsc, which writes
// LF, so the risk is in the git-tracked files: hooks/, skills/, README.md.)
test("prepublish-guard: CRLF line endings in a shipped hook fail", () => {
  const pkg = scratchPkg({
    "hooks/pre-commit": "#!/bin/sh\r\nexit 0\r\n",
  });
  try {
    const res = runGuard(pkg.dir);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /hooks\/pre-commit carries CR bytes/);
  } finally {
    pkg.cleanup();
  }
});

// Only the last line is CRLF, and a lone CR sits mid-line elsewhere: any CR
// byte is refused, not only a fully CRLF file.
test("prepublish-guard: a single CR byte in a shipped file fails", () => {
  const pkg = scratchPkg({
    "skills/a/SKILL.md": "# a\nline one\nlast line\r\n",
    "dist/index.js": "export const s = 'a\rb';\n",
  });
  try {
    const res = runGuard(pkg.dir);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /skills\/a\/SKILL\.md carries CR bytes/);
    assert.match(res.stderr, /dist\/index\.js carries CR bytes/);
  } finally {
    pkg.cleanup();
  }
});

test("prepublish-guard: real repo tarball passes the guard (integration)", () => {
  // Build a fresh copy of the real package in a temp dir and run the guard
  // there. Rebuilding the repo's own dist/ here would rewrite files that the
  // other test files, running in parallel, are importing at that moment.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-prepublish-real-"));
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    fs.copyFileSync(path.join(REPO_ROOT, "package.json"), path.join(dir, "package.json"));
    for (const entry of pkg.files) {
      if (entry.startsWith("dist/")) continue; // built below
      const rel = entry.replace(/\/$/, "");
      fs.cpSync(path.join(REPO_ROOT, rel), path.join(dir, rel), { recursive: true });
    }
    const tsc = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
    execFileSync(process.execPath, [tsc, "-p", path.join(REPO_ROOT, "tsconfig.json"), "--outDir", path.join(dir, "dist")], {
      cwd: REPO_ROOT,
    });
    const res = runGuard(dir);
    assert.equal(res.status, 0, `guard failed on real repo: ${res.stderr}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
