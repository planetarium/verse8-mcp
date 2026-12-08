import test from "node:test";
import assert from "node:assert/strict";

import * as fs from "node:fs";
import * as path from "node:path";

import { parseEnvPins, resolveAgent8Pin } from "../../dist/util/gameserverPin.js";
import { DEPLOY_CLI_VERSION, locateDeployCli } from "../../dist/util/deployCli.js";
import { buildPreflightSteps } from "../../dist/tools/preview.js";
import { REPO_ROOT } from "./_repoPaths.mjs";

function withEnv(name, value, fn) {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

test("resolveAgent8Pin: package.json pin (latest) is used by default", () => {
  // package.json ships with { gameserver-node: 'latest' }.
  const gs = withEnv("VERSE8_GAMESERVER_BUILD_PIN", undefined, () =>
    resolveAgent8Pin("gameserver-node"),
  );
  assert.equal(gs.source, "package.json");
  assert.equal(gs.nameArg, "@agent8/gameserver-node@latest");
});

test("resolveAgent8Pin: VERSE8_GAMESERVER_BUILD_PIN env overrides package.json", () => {
  const gs = withEnv(
    "VERSE8_GAMESERVER_BUILD_PIN",
    "gameserver-node=1.2.3,deploy=4.5.6",
    () => resolveAgent8Pin("gameserver-node"),
  );
  assert.equal(gs.source, "env");
  assert.equal(gs.nameArg, "@agent8/gameserver-node@1.2.3");
});

test("parseEnvPins: `pkg=ver,pkg=ver`, blanks trimmed, entries without a name or a version dropped", () => {
  assert.deepEqual(parseEnvPins(" gameserver-node = 1.2.3 ,deploy=4.5.6,novalue=,=1.0.0,bare"), { "gameserver-node": "1.2.3", deploy: "4.5.6" });
  assert.deepEqual(parseEnvPins(undefined), {});
});

test("resolveAgent8Pin: missing env entry falls through to package.json pin", () => {
  // The env pin names another package only; gameserver-node falls through.
  const gs = withEnv("VERSE8_GAMESERVER_BUILD_PIN", "other=9.9.9", () =>
    resolveAgent8Pin("gameserver-node"),
  );
  assert.equal(gs.source, "package.json");
  assert.equal(gs.nameArg, "@agent8/gameserver-node@latest");
});

test("buildPreflightSteps: gameserver=true threads pinned argv into the build's npx invocation (package.json pin)", () => {
  withEnv("VERSE8_GAMESERVER_BUILD_PIN", undefined, () => {
    const steps = buildPreflightSteps("bun update", true);
    // install + gameserver build + deploy --preview
    assert.equal(steps.length, 3);
    const build = steps[1];
    assert.equal(build.cmd, "npx");
    assert.ok(
      build.args.some((a) => a.startsWith("@agent8/gameserver-node@")),
      `build argv missing pinned package: ${JSON.stringify(build.args)}`,
    );
  });
});

test("buildPreflightSteps: VERSE8_GAMESERVER_BUILD_PIN env wins over package.json for the build, and does not move the deploy CLI", () => {
  const pinned = withEnv("VERSE8_GAMESERVER_BUILD_PIN", undefined, () => buildPreflightSteps("bun update", true)[2]);
  const said = [];
  const realError = console.error;
  console.error = (...args) => said.push(args.join(" "));
  withEnv(
    "VERSE8_GAMESERVER_BUILD_PIN",
    "gameserver-node=7.7.7,deploy=8.8.8",
    () => {
      let steps;
      try {
        steps = buildPreflightSteps("bun update", true);
        buildPreflightSteps("bun update", true);
      } finally {
        console.error = realError;
      }
      // Said once, not on every call.
      assert.equal(said.filter((line) => line.includes("ignoring deploy=8.8.8 in VERSE8_GAMESERVER_BUILD_PIN")).length, 1, said.join("\n"));
      const build = steps[1];
      assert.ok(build.args.includes("@agent8/gameserver-node@7.7.7"));
      // The step that gets the login token runs one exact version, whatever
      // the environment asks for.
      const deploy = steps[2];
      assert.deepEqual(deploy.args, pinned.args);
      assert.equal(deploy.command, `@agent8/deploy@${DEPLOY_CLI_VERSION} --preview`);
      assert.equal(deploy.args.some((a) => a.includes("8.8.8")), false);
    },
  );
});

// INV-19: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
test("the deploy CLI is a dependency at one exact version, installed at that version, and not an npx pin", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.match(DEPLOY_CLI_VERSION, /^\d+\.\d+\.\d+$/);
  // Exact: no range (`^`, `~`), no tag (`latest`).
  assert.equal(pkg.dependencies["@agent8/deploy"], DEPLOY_CLI_VERSION);
  assert.equal("deploy" in pkg.verse8.gameserverPin, false, "the deploy CLI is not fetched by npx");
  const cli = locateDeployCli();
  assert.equal(cli.ok, true, JSON.stringify(cli));
  const root = path.join(REPO_ROOT, "node_modules", "@agent8", "deploy");
  assert.equal(fs.realpathSync(cli.script), fs.realpathSync(path.join(root, "bin", "agent8.js")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version, DEPLOY_CLI_VERSION);
});
