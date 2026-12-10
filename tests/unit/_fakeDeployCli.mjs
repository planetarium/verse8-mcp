// Shared by the tests that reach the preview / publish upload step. verse8-mcp
// runs its own installed copy of `@agent8/deploy` there (util/deployCli.ts),
// so a fake `npx` on PATH no longer stands in for it: without this a test
// would start the real CLI with the test's token.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { _setDeployCliForTests } from "../../dist/util/deployCli.js";

/**
 * Make verse8-mcp run a script with `body` as the deploy CLI. `body` is
 * CommonJS; `fs`, `path` and `a` (the argv joined by spaces) are defined.
 * The script sits in a folder of its own, outside every project. Returns its
 * path and `restore`, which puts the installed CLI back.
 */
export function fakeDeployCli(body = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-fake-deploy-cli-"));
  const script = path.join(dir, "agent8.cjs");
  fs.writeFileSync(
    script,
    ['const fs = require("fs"); const path = require("path");', 'const a = process.argv.slice(2).join(" ");', body].join("\n"),
  );
  _setDeployCliForTests(script);
  return {
    script,
    restore() {
      _setDeployCliForTests(undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
