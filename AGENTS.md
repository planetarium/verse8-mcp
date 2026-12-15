# verse8-mcp — contributor notes

## Language

Write PR titles and bodies, commit messages, code comments and `docs/` in
English — this is a public repo and PRs #14–#19 set the convention.

## Commits and PRs

- Commit prefixes: `feat` · `fix` · `chore` · `docs` · `refactor` · `ci`,
  with an optional scope, e.g. `fix(instructions): …`.
- PR body sections, in this order: `## Problem` · `## How it was confirmed`
  (only when measured) · `## Why it diverged` · `## Changes` ·
  `## Verification` · `## Left out`.

## Checks

```bash
npm run build                       # tsc
npm test                            # smoke (needs GNU `timeout`) + unit
npm run check:subtree-sha           # skills-vendor/ matches package.json
bash scripts/verify-invariants.sh   # every listed invariant is tagged
```

More in [docs/development.md](docs/development.md).

## Deploying (배포 시키기)

What an agent does when the user asks to deploy this repo. People reading it
for the first time start at README "Releasing"; the commands are the same.

### What "deploy" means here

Deploying this repo is releasing a new version of the `@verse8/mcp` npm
package. It is not `verse8_deploy`, the tool that publishes a game from a game
project. There is no staging: the only target is the npm registry. This repo
is not a game project, so if a Verse8 MCP server is attached to your session,
its game-project rules (`verse8_bootstrap`, `verse8_checkpoint` in place of
`git commit`) do not apply here.

| Who gets a release | How |
| --- | --- |
| `npx -y @verse8/mcp` users | the new `latest` on npm, as soon as it is published |
| Claude Code / Codex plugin users | the exact pin in `plugins/verse8/` on `main`, once the release PR merges |
| MCP Registry | `server.json` on `main`, when someone runs the "MCP Registry" workflow |

- You need a `gh` login with write access to `planetarium/verse8-mcp` and
  Node ≥ 18.17. You need no `.env`, no npm login and no 1Password item.
- Publishing cannot be undone. npm never accepts the same version twice, and
  unpublishing is limited and breaks installs. **Ask the user once, right
  before publishing**, and do nothing irreversible before that answer.
- Never run `npm publish` with a personal login. Publishing goes through the
  "Release to npm" workflow (`.github/workflows/release.yml`, GitHub OIDC). Until
  an npm owner registers that workflow as a trusted publisher (see
  "One-time setup" below), an npm owner (`verse8dev`) publishes by hand.

### Phrases

| The user says | Do |
| --- | --- |
| "배포해줘", "prod 배포해줘", "release", "publish" | The release steps below, from the outgoing-change check through the check in a fresh folder, then report. |
| "스테이징에 배포해줘" | Answer that this repo has no staging. The nearest thing is the rehearsal in step 5, which publishes nothing. Offer it. |
| (any of the above, but nothing changed) | Report "나갈 변경 없음" (no outgoing changes) and stop. |

The one question is the publish confirmation in step 6. Do not ask anything
else on the way unless a step fails.

### Release steps

`R=planetarium/verse8-mcp`. Work in a clone whose `origin` is
`planetarium/verse8-mcp`, and run `git fetch origin` first. A clone made after
`.gitattributes` landed has LF line endings on every OS; the pre-publish
guard refuses a CRLF tarball either way.

1. **Outgoing changes.** Compare what is on npm with `main`:
   ```bash
   P=$(npm view @verse8/mcp version)
   REL=$(git log -1 --no-merges --format=%H --grep="^chore(release): $P" origin/main)
   git log --oneline --no-merges "$REL"..origin/main -- src hooks skills skills-vendor package.json
   git log --oneline --merges "$REL"..origin/main          # the merged PRs ("Merge pull request #N")
   ```
   `REL` must be the release commit itself, the one that was published, and
   not the merge of the release PR. `--no-merges` makes sure of that, because
   the merge message also contains the PR title. If `REL` is empty because the
   release commit has a different subject, use
   `git log -1 --format=%H -S"\"version\": \"$P\"" origin/main -- package.json`.
   Only these paths change the npm package. Changes under `docs/`, `tests/`,
   `.github/` and `plugins/` reach users without a release. If the list is
   empty, or only has commits that touch `package.json` scripts, report "나갈
   변경 없음" (no outgoing changes) and stop.
2. **Version.** Read the commits and the PRs they belong to
   (`gh pr view <N> -R $R`). Use a patch bump for fixes only. Use a minor
   bump for new tools or behavior and for breaking changes, which pre-1.0
   allows in a minor (see the `CHANGELOG.md` header). A change is breaking
   if a call that worked before now fails or answers differently: a
   refused input, a new or renamed error code, or a changed result field. A
   version that an earlier entry's "Known issues" promised is not binding.
   Pick by this rule and say so in the entry. Say which version you chose
   and why in the report.
3. **Release branch.** Run `git switch -c release/x.y.z origin/main`, then
   `npm ci`. Move every version field together (the list with reasons is in
   [docs/development.md › Releasing](docs/development.md#releasing)):
   - `npm version x.y.z --no-git-tag-version`, which updates `package.json`
     and `package-lock.json`
   - `version` in `plugins/verse8/.claude-plugin/plugin.json` and
     `plugins/verse8/.codex-plugin/plugin.json`
   - the `@verse8/mcp@x.y.z` pin in `plugins/verse8/.mcp.json` and
     `plugins/verse8/.codex-plugin/mcp.json`
   - `version` and `packages[0].version` in `server.json`
   - `SERVER_INFO.version` in `src/server.ts`. No test checks it; the check
     in step 10 does.

   Add a `CHANGELOG.md` entry in the existing format (Breaking changes ·
   Known issues · Added · Fixed, with PR and issue numbers). Then check:
   ```bash
   git grep -n -F "$P" -- . ':!CHANGELOG.md' ':!skills-vendor' ':!package-lock.json'   # pass = no output (exit 1); read any line it prints
   node --test tests/unit/pluginManifest.test.mjs tests/unit/serverJson.test.mjs
   ```
4. **Release PR.** Commit as `chore(release): x.y.z — <one-line summary>`,
   push the branch, and open a PR to `main` with the same title. Use the body
   sections from "Commits and PRs" above. Wait for CI:
   `gh pr checks <n> -R $R --watch`. **Do not merge yet.**
5. **Rehearse.** Run `gh workflow run release.yml -R $R --ref release/x.y.z -f version=x.y.z -f dry_run=true`,
   then `gh run list -R $R --workflow release.yml --branch release/x.y.z -L 1 --json databaseId`
   and `gh run watch <id> -R $R --exit-status`. This runs the unit tests,
   both gates, the pre-publish guard and `npm publish --dry-run`, and it
   publishes nothing. Prefer it to a local run. Locally,
   `npm publish --dry-run` covers only the build, the guard and the two
   version tests. To match CI, add `npm run test:unit`,
   `bash scripts/check-subtree-sha.sh` and `bash scripts/verify-invariants.sh`.
   On Windows those three do not match CI: about 18 unit tests that rely on
   file modes, symlinks and process spawning fail, and Git Bash's `sha256sum`
   prints a different hash. Also, `bash` must be Git's, not WSL's (see
   [Publishing by hand](docs/development.md#publishing-by-hand)).
6. **Ask.** Ask: "Publish `@verse8/mcp@x.y.z` to npm now? A published
   version cannot be taken back." Include the outgoing list and the rehearsal
   result. Stop here if the user declines.
7. **Publish.** Run `gh workflow run release.yml -R $R --ref release/x.y.z -f version=x.y.z`
   and watch it as in step 5. It publishes with provenance and waits until npm
   serves the version.
   - If the `npm publish` step fails with an auth error (`E404`, `ENEEDAUTH`,
     `EOTP`, or a message about OIDC or a trusted publisher), the trusted
     publisher is not set up and nothing was published. Confirm with
     `npm view @verse8/mcp@x.y.z version` (expect `E404`). Then ask the user to
     publish by hand as an npm owner from the release branch
     ([docs/development.md › Publishing by hand](docs/development.md#publishing-by-hand)).
     Wait for them to say it is done.
8. **Merge only once npm serves it.** When `npm view @verse8/mcp@x.y.z version`
   prints `x.y.z`, run `gh pr merge <n> -R $R --merge`. If you merge earlier,
   the plugins on `main` pin a version npm does not have yet, and plugin users
   get no server.
9. **MCP Registry.** Run `gh workflow run mcp-registry.yml -R $R --ref main`,
   then watch that run. It waits on its own until npm serves `x.y.z` with
   `mcpName`, so you can start it right after the merge.
10. **Check in a fresh folder.** In a new empty directory, start the
    published package and ask it for its version and tools:
    ```bash
    printf '%s\n' \
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"release-check","version":"0"}}}' \
      '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
      | npx -y @verse8/mcp@x.y.z
    ```
    The `id: 1` answer's `serverInfo.version` must be `x.y.z`, and `id: 2`
    must list the tools. Also check that `npm view @verse8/mcp dist-tags.latest`
    prints `x.y.z`.
11. **Report** the version and why you chose it, the outgoing PRs, how it was
    published (the workflow run URL, or by hand), `npm view` output, the
    `serverInfo.version` from step 10, the MCP Registry run, and the merged
    release PR.

If a step fails, report the failing step with the `##[error]` lines from
`gh run view <id> -R $R --log-failed`, then stop. Look for the cause before
you run anything again.

### Taking a release back

Ask the user before any of these.

- Plugin users: revert the release PR's merge on `main`. The plugins then pin
  the previous version again.
- `npx -y @verse8/mcp` users: publish a fixed patch release. Only an npm owner
  can deprecate the bad version or move `latest` back:
  `npm deprecate @verse8/mcp@x.y.z "<reason>"`,
  `npm dist-tag add @verse8/mcp@<previous> latest`. Do not unpublish.

### One-time setup (npm owner)

The workflow cannot publish until an owner of `@verse8/mcp` (`npm owner ls @verse8/mcp`)
does one of these:

- On npmjs.com, open `@verse8/mcp` → Settings → Trusted publishing →
  GitHub Actions. Set organization `planetarium`, repository `verse8-mcp`,
  workflow filename `release.yml`, environment `npm`, and allow `npm publish`.
- Or, with npm ≥ 11.15 and 2FA, run
  `npm trust github @verse8/mcp --file release.yml --repo planetarium/verse8-mcp --env npm --allow-publish`.

A trusted publisher that has not published within 2 days expires. Set it up
right before the release that will use it. After the first successful
workflow release, the owner can turn on "Require two-factor authentication
and disallow tokens" under Publishing access.

### 1Password

Releasing needs nothing from 1Password. The Verse8 vault item
`verse8-mcp/.env` holds one key, `AGENT8_SKILLS_SYNC_TOKEN`. It is the token
the "Sync agent8-skills" workflow uses, kept so the GitHub secret can be
registered again. To get it, run `op inject -i .env.1password -o .env`. Never
print the value or put it in a doc, log or PR.
