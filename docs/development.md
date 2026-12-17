# 개발

## 빌드

```bash
npm run build
```

TypeScript를 `dist/`로 컴파일.

## Dev

```bash
npm run dev
```

`tsx src/index.ts` 실행.

## 테스트

```bash
npm test
```

전체 스위트: `npm run build && bash tests/smoke.sh && npm run test:unit`. 유닛만:

```bash
npm run test:unit
```

`test:unit` preloads `tests/setup/isolateGit.cjs`, which points `GIT_CONFIG_GLOBAL` at an empty file and sets `GIT_CONFIG_NOSYSTEM=1`, so a global `core.hooksPath` on your machine is never touched. To run one file directly, keep the preload: `node --require ./tests/setup/isolateGit.cjs --test tests/unit/<file>.test.mjs`.

분할 smoke 스위트 (M4.1) — 라이브 mock에 대해 단일 서브셋 실행:

```bash
bash tests/smoke/login.sh
bash tests/smoke/attach.sh
bash tests/smoke/new-project.sh
bash tests/smoke/preview.sh
bash tests/smoke/skills.sh
```

## Audit

```bash
npm run audit
```

`npm audit --audit-level=high` — 의존성 트리에 high/critical advisory가 있으면 실패.

## Invariants

The production invariants are listed in [security.md › Invariants](./security.md#invariants). Every test or source line that enforces one carries an `INV-n:` / `MCP-UP-n:` tag comment (`//` in TS/JS, `#` in `tests/smoke.sh`); list them with `git grep -nE '(INV|MCP-UP)-[0-9]+:'`. `bash scripts/verify-invariants.sh` (run in CI) fails when a listed invariant has no tag or a tag names an unlisted ID. When you change or move a tagged test, move its tag with it.

```bash
bash scripts/check-subtree-sha.sh
```

## Pre-publish guard

```bash
bash scripts/prepublish-guard.sh
```

`npm publish` 시 `prepublishOnly` 스크립트로 자동 실행됩니다. AC-SECURITY-2 강제 — 타볼이 secret-shape 문자열이나 sourcemap을 운반하지 않음.

It also refuses a tarball with CRLF line endings. A Windows clone with `core.autocrlf=true` used to check every file out CRLF, and the shipped `hooks/` scripts then failed on macOS/Linux (`/bin/sh^M: bad interpreter`). `.gitattributes` now checks text files out with LF everywhere. A clone made before it keeps its CRLF files until they are checked out again, so publish from a fresh clone. In such a clone, `prepublish-guard: real repo tarball passes the guard` in `npm run test:unit` fails too, because it copies the working tree. Check the files out again, or make a fresh clone. `skills-vendor/` is marked `-text`, so git keeps its bytes exactly as committed, which is what its hash pin needs.

## Releasing

A release is a new `@verse8/mcp` version on npm. The step-by-step procedure an agent follows when asked to deploy, including when to ask the user, is in [AGENTS.md › Deploying](../AGENTS.md#deploying-배포-시키기). This section covers the parts it relies on.

The server is also listed on the official MCP Registry (registry.modelcontextprotocol.io) as `io.github.planetarium/verse8-mcp`, from `server.json`.

On every release:

1. Move every version number `prepublishOnly` checks to the new version `x.y.z` together — `tests/unit/pluginManifest.test.mjs` and `tests/unit/serverJson.test.mjs` fail otherwise, and `npm publish` stops:
   - `package.json` — `version` (`npm version x.y.z --no-git-tag-version` also updates `package-lock.json`)
   - `plugins/verse8/.claude-plugin/plugin.json` — `version` (what makes installed plugin users pick up the update)
   - `plugins/verse8/.mcp.json` — the pinned `@verse8/mcp@x.y.z` in `mcpServers.verse8.args`
   - `plugins/verse8/.codex-plugin/plugin.json` — `version` (the Codex plugin; Codex finds it through `.agents/plugins/marketplace.json`)
   - `plugins/verse8/.codex-plugin/mcp.json` — the pinned `@verse8/mcp@x.y.z` in `mcpServers.verse8.args`
   - `server.json` — `version` and `packages[0].version`
   - `src/server.ts` — `SERVER_INFO.version`, what the server reports to hosts (checked by `serverJson.test.mjs`)

   Not checked, but part of every release: a `CHANGELOG.md` entry. Confirm with `node --test tests/unit/pluginManifest.test.mjs tests/unit/serverJson.test.mjs` before publishing.
2. Publish from the release branch, **before** merging it: run the **Release to npm** workflow (`.github/workflows/release.yml`) on that branch — `gh workflow run release.yml --ref release/x.y.z -f version=x.y.z`, with `-f dry_run=true` for a rehearsal that publishes nothing. The workflow has two jobs.
   - `check` has read-only permissions and runs on Node 22, as CI does. It runs the build, the unit tests and both gates, then `npm publish --dry-run`, whose `prepublishOnly` runs the build, `scripts/prepublish-guard.sh` and the two tests above.
   - `publish` is skipped for a dry run. It runs only from `release/<version>` (the GitHub `npm` environment allows only `release/*` and has no required reviewers). It refuses a version that is already on npm or not above `latest`, installs without dependency scripts, and publishes with GitHub OIDC (npm Trusted Publishing).

   Publishing works only after the GitHub environment and the npm trusted publisher are set up ([AGENTS.md › One-time setup](../AGENTS.md#one-time-setup-npm-owner)). Until then, an owner publishes by hand (below). The workflow has no push or tag trigger, so merging never publishes. The registry checks that the published package carries `mcpName`. Merge the release PR only once `npm view @verse8/mcp@x.y.z version` answers. Both plugins launch the pin on `main`, and Codex refreshes git marketplaces on its own: a pin merged before its package is on npm leaves every plugin user without a server until it is published.
3. After the release PR is merged — the workflow publishes the `server.json` on `main` — and once `npm view @verse8/mcp@x.y.z mcpName` prints `io.github.planetarium/verse8-mcp`, run the **MCP Registry** workflow from the Actions tab (workflow_dispatch, on `main`). It runs only on dispatch: pushing a `v*` tag does not publish to the registry. It signs in with GitHub OIDC, which grants the `io.github.planetarium/*` namespace, and publishes `server.json`.

The workflow downloads a pinned `mcp-publisher` and checks its SHA-256 before running it. To upgrade, change `MCP_PUBLISHER_VERSION` and `MCP_PUBLISHER_SHA256` together, taking the hash of `mcp-publisher_linux_amd64.tar.gz` from that release's `registry_<version>_checksums.txt`.

### Publishing by hand

Only an npm owner of `@verse8/mcp` (`npm owner ls @verse8/mcp`) can publish by hand. Do it from the release branch, in a fresh clone, with `npm whoami` already answering. `npm publish --auth-type=web` prints a URL to approve in the browser.

On Windows, publish from PowerShell, with Git for Windows' `bash` first on `PATH` (0.10.0 was published this way with npm 11.19.1 and Node 24.22.1):

```powershell
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$env:Path = "C:\Program Files\Git\usr\bin;" + $env:Path   # this window only
(Get-Command bash).Source                                 # must be ...\Git\usr\bin\bash.exe
npm whoami
npm publish --auth-type=web
npm view @verse8/mcp@x.y.z version                        # can take about 2 minutes
```

- If `bash` resolves to the WSL launcher (`AppData\Local\Microsoft\WindowsApps\bash.exe`), `npm pack` inside `prepublishOnly` fails with "WSL 1 is not supported". The guard discards that stderr, so all you see is "npm pack --dry-run --json produced no output".
- Git Bash (mintty) does not look like a TTY to npm, so npm 11 ends with `EOTP` instead of asking for the OTP or waiting for the web approval. Use PowerShell, or `winpty npm.cmd publish --auth-type=web`.

## 클린

```bash
npm run clean
```

`dist/` 제거.
