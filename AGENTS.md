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
  "Release to npm" workflow (`.github/workflows/release.yml`, GitHub OIDC). Its
  publish job runs only from `release/<version>` (the GitHub `npm` environment
  allows only `release/*` and has no required reviewers, so the user's answer
  in step 6 is the only confirmation). Until the one-time setup below
  is done, an npm owner (`verse8dev`) publishes by hand.

### Phrases

| The user says | Do |
| --- | --- |
| "배포해줘", "prod 배포해줘", "release", "publish" | The release steps below, from the outgoing-change check through the check in a fresh folder, then report. |
| "스테이징에 배포해줘" | Answer that this repo has no staging. The nearest thing is the rehearsal in step 5, which publishes nothing. Offer it. |
| A release phrase above, but nothing changed (step 1) | Report "나갈 변경 없음" (no outgoing changes) and stop. |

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
   REL=$(git log -1 --no-merges --format=%H --grep="^chore(release): ${P//./\\.}\( \|$\)" origin/main)
   git log --oneline --no-merges "$REL"..origin/main -- src hooks skills skills-vendor README.md package.json tsconfig.json
   git log --oneline --merges "$REL"..origin/main          # the merged PRs ("Merge pull request #N")
   ```
   `REL` must be the release commit itself, the one that was published, and
   not the merge of the release PR. `--no-merges` makes sure of that, because
   the merge message also contains the PR title. The pattern escapes the dots
   and ends at the version, so `0.12.1` does not match `0.12.10`. If `REL` is
   empty because the release commit has a different subject, use
   `REL=$(git log -1 --format=%H -S"\"version\": \"$P\"" origin/main -- package.json)`.
   If `REL` is still empty, stop and report that the published version's
   commit was not found. With an empty `REL`, the range `..origin/main` means
   `HEAD..origin/main`, which can be empty and would wrongly read as "no
   outgoing changes".
   The paths are the package's `files` (`dist/` is built from `src/` with
   `tsconfig.json`) plus `package.json`, so only they change the npm package.
   Changes under `docs/`, `tests/`, `.github/` and `plugins/` reach users
   without a release. If the list is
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
   - `SERVER_INFO.version` in `src/server.ts`

   Add a `CHANGELOG.md` entry in the existing format (Breaking changes ·
   Known issues · Added · Fixed, with PR and issue numbers). Then check:
   ```bash
   git grep -n -F "$P" -- . ':!CHANGELOG.md' ':!skills-vendor' ':!package-lock.json'   # pass = no output (exit 1); read any line it prints
   node --test tests/unit/pluginManifest.test.mjs tests/unit/serverJson.test.mjs   # every field above, SERVER_INFO included
   ```
4. **Release PR.** Commit as `chore(release): x.y.z — <one-line summary>`,
   push the branch, and open a PR to `main` with the same title. Use the body
   sections from "Commits and PRs" above. Wait for CI:
   `gh pr checks <n> -R $R --watch`. **Do not merge yet.**
5. **Rehearse.** Dispatch the workflow with `dry_run`, and watch the run the
   dispatch created. `gh workflow run` only queues the dispatch, and the run
   shows up a few seconds later, so `-L 1` right away can return an older run.
   Pick the run by its time, commit and title instead. Your clock can be a few
   seconds ahead of GitHub's (`createdAt` came out before `since` once), so
   `since` starts 2 minutes back and the title tells a rehearsal from a publish:
   ```bash
   since=$(node -p "new Date(Date.now()-120000).toISOString().slice(0,19)+'Z'"); git fetch -q origin; sha=$(git rev-parse origin/release/x.y.z)
   gh workflow run release.yml -R $R --ref release/x.y.z -f version=x.y.z -f dry_run=true
   # repeat every few seconds until it prints an id:
   gh run list -R $R --workflow release.yml --event workflow_dispatch --branch release/x.y.z -L 5 \
     --json databaseId,createdAt,headSha,displayTitle \
     --jq ".[] | select(.createdAt >= \"$since\" and .headSha == \"$sha\" and (.displayTitle | startswith(\"Rehearse\"))) | .databaseId"
   gh run watch <id> -R $R --exit-status
   ```
   The run is titled `Rehearse @verse8/mcp@x.y.z`. Its `check` job runs the
   build, the unit tests, both gates on Node 22 as in CI, the pre-publish guard
   and `npm publish --dry-run`. It publishes nothing, and the publish job is
   skipped. Write down `sha`. Prefer this to a local run. Locally, run
   `npm run build && npm run test:unit && bash scripts/check-subtree-sha.sh && bash scripts/verify-invariants.sh && npm publish --dry-run`
   in that order, because the unit tests import `dist/`. On Windows the local
   result does not match CI: about 18 unit tests that rely on file modes,
   symlinks and process spawning fail, and Git Bash's `sha256sum` prints a
   different hash. Also, `bash` must be Git's, not WSL's (see
   [Publishing by hand](docs/development.md#publishing-by-hand)).
6. **Ask.** Ask: "Publish `@verse8/mcp@x.y.z` to npm now? A published
   version cannot be taken back." Include the outgoing list and the rehearsal
   result. Stop here if the user declines. Run `git fetch origin`, then check
   whether the release branch moved since the rehearsal (`git rev-parse origin/release/x.y.z` differs from `sha`),
   rehearse again first.
7. **Publish.** Dispatch the same way without `dry_run`
   (`gh workflow run release.yml -R $R --ref release/x.y.z -f version=x.y.z`).
   Find the new run as in step 5 (filter on `startswith("Publish")`, with a new `since`). Its title must be
   `Publish @verse8/mcp@x.y.z` and its `headSha` must be `sha`. Then watch it.
   The publish job starts at once, with no approval click. It refuses any
   branch other than `release/x.y.z`, and any version that is already on npm
   or not above `latest`. It then publishes with provenance and waits up to
   10 minutes until npm serves the version (about 2 minutes in the 0.12.0
   release).
   - If the run fails **before or at** the `npm publish` step, nothing was
     published. Confirm that `npm view @verse8/mcp@x.y.z version` answers
     `E404` (npm 11 exits 1 with `E404` for a missing version of an existing
     package). A failing `npm publish` step means the one-time setup is not
     done (`E401`, `E403`, `E404`, `ENEEDAUTH`, `EOTP` or a message about OIDC
     or a trusted publisher). In that case, ask the user to publish by hand as
     an npm owner from the release branch at `sha`
     ([docs/development.md › Publishing by hand](docs/development.md#publishing-by-hand)),
     and wait for them to say it is done.
   - If only the last step, "Wait for npm to serve it", failed, the version
     **is** published. Do not dispatch again. Repeat
     `npm view @verse8/mcp@x.y.z version` until it answers, then go on.
8. **Merge only once npm serves it.** When `npm view @verse8/mcp@x.y.z version`
   prints `x.y.z`, run `gh pr merge <n> -R $R --merge --match-head-commit <sha>`.
   This makes `main` get exactly the commit that was published. If the branch
   moved after publishing, the merge is refused: stop and report, and do not
   merge. If you merge before npm serves the version, the plugins on `main`
   pin a version npm does not have yet, and plugin users get no server.
9. **MCP Registry.** Run `gh workflow run mcp-registry.yml -R $R --ref main`.
   Find the new run as in step 5, without the title filter (`--workflow mcp-registry.yml --branch main`,
   `headSha` = the merge commit), then watch it. It waits on its own until
   npm serves `x.y.z` with `mcpName`, so you can start it right after the
   merge.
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

The workflow cannot publish until people do both parts below, in this order.
Do the GitHub part first. Without reviewers, the `npm` environment only
limits which branch names may publish, so write access is publish access:
anyone who can push a `release/*` branch can publish from it with an edited
workflow. The team accepted this; the agent's question in step 6 is the only
confirmation, not a barrier.

1. **GitHub (a repo admin).** Go to Settings → Environments → create `npm`.
   - Required reviewers: none. Anyone with write access may publish (the
     team's decision); the confirmation is the agent's question in step 6.
   - Deployment branches and tags: Selected branches, rule `release/*`.
     Main is not allowed, because releases publish from the release branch
     before the merge.
2. **npm (an owner of `@verse8/mcp`, `npm owner ls @verse8/mcp`).** Do one of these:
   - On npmjs.com, open `@verse8/mcp` → Settings → Trusted publishing →
     GitHub Actions. Set organization `planetarium`, repository
     `verse8-mcp`, workflow filename `release.yml`, environment `npm`, and
     "Allow npm publish".
   - Or, with npm ≥ 11.15 and 2FA on the account, run
     `npm trust github @verse8/mcp --file release.yml --repo planetarium/verse8-mcp --env npm --allow-publish`.

Either way, also set the package's Publishing access to "Require two-factor
authentication and disallow tokens".

Per npm's docs ([trusted publishers](https://docs.npmjs.com/trusted-publishers),
[`npm trust`](https://docs.npmjs.com/cli/v12/commands/npm-trust)), a new
trusted publisher that has not published within 2 days expires and must be
recreated. Set it up right before the release that will use it, and confirm
the command against `npm help trust` when you run it. The workflow file name
and the environment name are half of the npm setting, so rename them only
together with it.

### 1Password

Releasing needs nothing from 1Password. The Verse8 vault item
`verse8-mcp/.env` holds one key, `AGENT8_SKILLS_SYNC_TOKEN`. It is the token
the "Sync agent8-skills" workflow uses, kept so the GitHub secret can be
registered again. To get it, run `op inject -i .env.1password -o .env`. Never
print the value or put it in a doc, log or PR.
