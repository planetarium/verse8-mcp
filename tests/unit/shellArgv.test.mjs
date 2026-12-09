// Unit tests for the Windows-shell helpers shared by verse8_preview's
// preflight and verse8_deploy (src/util/shellArgv.ts).

import { test } from "node:test";
import assert from "node:assert/strict";

import { stepsUseShell, stepUsesShell, unsafeShellTokens } from "../../dist/util/shellArgv.js";
import { buildDeploySteps } from "../../dist/tools/deploy.js";
import { buildPreflightSteps } from "../../dist/tools/preview.js";

test("child steps use the shell on Windows only", () => {
  assert.equal(stepsUseShell("win32"), true);
  assert.equal(stepsUseShell("linux"), false);
  assert.equal(stepsUseShell("darwin"), false);
});

test("a direct step never goes through the shell, on Windows either; the other steps do there", () => {
  assert.equal(stepUsesShell({ direct: true }, "win32"), false);
  assert.equal(stepUsesShell({}, "win32"), true);
  assert.equal(stepUsesShell({ direct: true }, "linux"), false);
  assert.equal(stepUsesShell({}, "linux"), false);
  assert.equal(stepUsesShell({}, "darwin"), false);
});

// INV-20: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
test("on Windows the step that gets the login token (node + the deploy CLI's path) runs without a shell; install and build run through it", () => {
  const publish = buildDeploySteps({ installCommand: "bun update", gameserver: true, verseId: "0xabc-1", account: "0xabc", baseEnv: {}, token: "tok" });
  const previewSteps = buildPreflightSteps("bun update", true, { baseEnv: {}, token: "tok" });
  for (const steps of [publish, previewSteps]) {
    const tokenStep = steps.at(-1);
    assert.equal(tokenStep.env.V8_ACCESS_TOKEN, "tok");
    assert.equal(stepUsesShell(tokenStep, "win32"), false, tokenStep.command);
    for (const step of steps.slice(0, -1)) {
      assert.equal(step.env.V8_ACCESS_TOKEN, undefined, step.command);
      assert.equal(stepUsesShell(step, "win32"), true, step.command);
      assert.equal(stepUsesShell(step, "linux"), false, step.command);
    }
  }
});

test("unsafeShellTokens accepts paths and flags, refuses shell syntax", () => {
  assert.deepEqual(
    unsafeShellTokens(["npm", "ci", "--no-audit", "@agent8/deploy@1.5.5", "C:\\Users\\RUNNER~1\\x.cjs", "/tmp/x.cjs", "--registry=https://r.example/"]),
    [],
  );
  for (const bad of ["&&", "a|b", "x;y", ">out", "%PATH%", "^", "(x)", '"q"', "'q'", "$(id)", "`id`", "a&b", "*"]) {
    assert.deepEqual(unsafeShellTokens(["bun", bad]), [bad], bad);
  }
});

test("unsafeShellTokens ignores empty tokens", () => {
  assert.deepEqual(unsafeShellTokens(["", "bun", "update"]), []);
});
