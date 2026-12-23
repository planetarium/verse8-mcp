# Changelog

All notable changes to `@verse8/mcp` are documented here. Format is
loosely based on [Keep a Changelog](https://keepachangelog.com/), versioning
follows [SemVer](https://semver.org/) — pre-1.0 minor bumps may include
breaking changes when clearly documented.

## [0.13.0] — 2026-12-23

A minor release: some calls that worked before now stop or answer differently,
and `verse8_attach` has a new input.

A game is known by its id, `VITE_AGENT8_VERSE`. The web editor reads it from
`.agent8.lock` first and makes a new one when a repository has none, while
verse8-mcp used only `.env`. A project whose `.gitignore` excludes those files
could therefore open in the web editor as a new game. Now every tool that acts
on the published game reads the same id, and checkpoints keep it in the
repository. Projects with only `.env`, or with matching files, keep publishing
to the same game.

### Breaking changes

- **Two different game ids stop the tools that act on the published game**
  (#104). When `.agent8.lock` and `.env` name different games, `verse8_deploy`
  (its dryRun too), `verse8_upload_asset` and `verse8_assets` uploads stop with
  the new error `verse_identity_mismatch`. So do `verse8_verse` (except
  `mine`), `verse8_vxshop`, `verse8_deploy_status` and the production
  `verse8_gameserver` when called without `verseId`. Before, they used the
  `.env` id. What to do: decide which game the project is, then run
  `verse8_attach({projectDir, verseId})` with that id; it writes the id to both
  files.
- **The same when the last commit names another game** and `.agent8.lock` has
  no id (#104). A `verse8_checkpoint` that would change or drop the committed
  id then commits nothing and returns `verse_identity_mismatch`, and
  `verse8_preview` stops with it. A checkpoint with `files` that leave the id
  alone still goes through, with a `verseIdentityHint`. If git cannot read the
  last commit, these tools stop as well and say why.
- **Checkpoints commit `.agent8.lock`** (#104), also with `files` and also when
  `.gitignore` excludes it. It holds only the game id and the wallet address;
  an ignored lock with anything else in it is left out, and the result says so.
  `.env` keeps the same id for the game client and is never forced into git.
  The first checkpoint, preview or deploy of an existing project adds the lock,
  even when nothing else changed. With `stageAll: false` the lock is not listed
  in `changedFiles`, unless you edited something else in it.
- **`overwriteEnv` needs a login that can be verified** (#104).
  `verse8_attach({overwriteEnv: true})` makes the new id under the logged-in
  wallet and writes it to both files. Without a verified wallet it returns
  `not_logged_in` and changes nothing; before, it kept the project's account.
- **Merge conflict markers in `.agent8.lock` or `.env` are refused** (#104). A
  checkpoint that stages everything stops with `stage_failed`, and a deploy
  with `invalid_input`. Resolve the conflict and run it again.
- **A linked `.env` is not rewritten** (#104). Before, a link inside the
  project was replaced by a regular file. When the id has to go into it, attach
  reports `refused` in `installed.env`, or `attach_failed` with `verseId` or
  `overwriteEnv`.
- **Result fields** (#104). `envCreatedVerseHint` is gone from checkpoint
  results; `verseIdentityHint` replaces it and can come with a success or an error.
  `installed.env.status` of `verse8_attach` can also be `verse-mismatch` or
  `refused`.

### Known issues

- A repository that already lost its game id is not repaired by itself. If the
  folder the game was published from still has the id in `.env`, run
  `verse8_checkpoint` there once. Do it **before you pull**: if the web editor
  has committed an id of its own since, a pull can overwrite an ignored `.env`
  and the old id with it. If the push is then refused, pull and keep the old id
  when you resolve `.agent8.lock`.
- When a checkpoint stops or fails after staging, restoring the index clears
  git's `skip-worktree` and `assume-unchanged` flags. 0.12.x does this too.
- This version was not run on git older than 2.28. The git options it adds are
  all documented for 2.25.1.

### Added

- `verse8_attach` input `verseId` (#104): the game you chose after a
  `verse_identity_mismatch`. It takes only an id that `.agent8.lock`, `.env` or
  the last commit already has, and does nothing else.

### Fixed

- A project published through verse8-mcp opens as the same game in the web
  editor and in other clones once `.agent8.lock` is pushed (#104).
- A project with its id only in `.agent8.lock` can be deployed; it was refused
  with `missing_verse_env` (#104). Attach and checkpoint copy that id to `.env`
  and no longer make a new one.
- A checkpoint with more than 1 MB of staged file names no longer reports
  `nothing_to_commit` (#104).

## [0.12.1] — 2026-12-18

A patch release: it only updates the pinned deploy CLI, and no call that
worked before fails or answers differently.

### Fixed

- **Deploys upload the game's entry files last** (#102). `@agent8/deploy`
  moves from `1.5.6` to `1.5.7`, which uploads the root `index.html` and
  `version.json` (and `server.js`) only after every other file has uploaded.
  Before, the new entry files could go up before the new bundle, so players
  who loaded the game during a deploy could get 404s for files that were not
  there yet. If any other file fails to upload, the entry files and
  `server.js` are held back, so the previous version keeps serving. A step's
  `command` in `verse8_preview` and `verse8_deploy` results now reads
  `@agent8/deploy@1.5.7 --preview …` / `--prod …`.

## [0.12.0] — 2026-12-17

A minor release, not the 0.11.1 patch that 0.11.0's "Known issues" named: it
adds a tool (`verse8_upload_project`) and new refusals and error codes, which
this project releases as a minor bump.

### Breaking changes

- **Deploy and preview refuse an untrusted upload target** (#87, #85). Before
  the deploy CLI gets the login token, `verse8_preview` and `verse8_deploy`
  now stop with `invalid_input` when the project's `.env` upload address
  (`VITE_AGENT8_REMOTE_URL`) is not a bare `https://` address on `verse8.io`
  or a subdomain (loopback is refused too), or when `.env`, `.agent8.lock` or
  `.deployed` is a link, a folder or a special file. A refused preview reports
  `stage: "preflight_failed"`.
- **The deploy CLI is verse8-mcp's own pinned copy** (#87).
  `@agent8/deploy` is a dependency at exactly `1.5.6` and runs from
  verse8-mcp's install, not `npx -y @agent8/deploy@latest` in the project. A
  `deploy=…` entry in `VERSE8_GAMESERVER_BUILD_PIN` is ignored. A step's
  `command` in results reads `@agent8/deploy@1.5.6 --preview …` /
  `--prod …`.
- **Release note types and tags follow the web publish dialog** (#95, #92).
  A release note type the server no longer offers is refused with the list.
  A tag that is empty once trimmed, contains a comma, or starts with `__` is
  refused; other tags are sent with the existing spelling when one matches
  (`tagsMatched`).
- **New proxy error codes** (#89, #82). A call that waited across a re-login
  or cache reset and whose token changed is not sent and returns
  `token_changed`. `upstream_http_401` and `call_cancelled` are new as well.

### Added

- `verse8_upload_project` (#96, #90): upload a local game folder as a new
  Verse8 project, the way the web import does. It previews what goes out and
  what is left out (the folder's `.gitignore` files apply, and secrets, keys,
  dependencies, build output and history never go), uploads only after you
  choose "Run" in the host's prompt, then hands off to `verse8_open_project`.
  New error codes: `nothing_to_upload`, `upload_too_large`,
  `upload_in_flight`, `upload_outcome_unknown`.
- `verse8_deploy` and `verse8_verse` send theme colors when the image the
  listing shows changes, and a dryRun returns `releaseNoteTypeOptions` and
  `tagOptions` (#95, #92, #49).
- Codex plugin (#97): `codex plugin marketplace add planetarium/verse8-mcp`
  then `codex plugin add verse8@verse8-plugins` installs the pinned server
  with a 300-second tool timeout.

### Fixed

- An asset tool listing that overlaps a re-login or cache reset no longer
  overwrites the newer one, and a late 401 from before the reset no longer
  marks the new token refused (#89, #82).
- verse8-mcp's own writes of `.deployed` no longer follow a link out of the
  project (#87, #85). This closes the 0.11.0 known issue.
- A deploy the host cancelled names `MCP_TOOL_TIMEOUT` (not `MCP_TIMEOUT`) as
  the setting to raise (#97).
- The deploy publish and `verse8_verse` writes check right before writing
  whether the host has cancelled the call (#95).
- The prepublish guard refuses a tarball with CRLF line endings (#99).

## [0.11.0] — 2026-12-04

### Breaking changes

- **`verse8_attach` result `installed.agentsDoc`** (#86, #74). It has a new
  value, `updated`, and `skipped-existing` now means attach wrote nothing.
  Before, a project that already had `AGENTS.md` or `CLAUDE.md` always got
  `skipped-existing`. Now attach adds or refreshes a marked verse8-mcp section
  (the installed-skills catalog) in such a file and reports `updated`; your own
  text stays. Per-file results are in `installed.agentsDocFiles`, and
  `installed.agentsDocWarning` explains what attach left alone. Code that read
  `skipped-existing` as "the doc exists" must also accept `updated`.
- **A doc that links out of the project** (#60, #86). `AGENTS.md` /
  `CLAUDE.md` that is a link leaving the project folder, pointing into `.git`,
  or pointing at a file that is not an agents doc (`.verse8/token`, `.env`,
  `package.json`, …) is no longer read or written. Attach reports it as
  `refused-link` and finishes the rest. Any other attach write that a link
  would send outside the project (`.claude`, `.claude/skills`, `.verse8`, the
  `.gitignore` files) fails with `attach_failed` naming the link.
- **Default 3D engine** (#79). A 3D game without an engine now gets React
  Three Fiber, like the web 3D templates; Incanto is no longer suggested for
  new work. The installed AGENTS.md changes only for new projects, or with
  `overwriteAgentsDoc: true`.
- **Creator actions that need your answer** (#72, #77). Starting a sale and
  repricing a live item in `verse8_vxshop`, making a game visible to more
  people and deleting a comment in `verse8_verse` run only after you choose
  "Run" in a prompt the host shows. A host without elicitation support gets
  `confirm_unavailable` and the action is not run; a declined prompt returns
  `user_cancelled`.
- **`token_invalid` means a 401** (#70). A 5xx, an unreachable API or a 403
  from the token check is now `auth_check_unavailable`.

### Known issues

- A project `.env` upload address and a `.deployed` link are not checked
  before deploy yet. The check ships in the next patch, 0.11.1 (#85).

### Added

- `verse8_logout` and `tokenSource` in `verse8_status` (#70, #67): the status
  check and rejected-token hints say whether the token came from the
  environment, the project folder or the config folder, and what to clear.
- `verse8_git_tokens` (#80, #65): list a project's Git access tokens and
  revoke the unused ones (a preview first; "revoke all" needs your
  confirmation in the host).
- `verse8_credits` (#81, #68): credit balance and recent tool charges. Asset
  tools that fail for lack of credits append the balance and the top-up link;
  in jam projects each `*_generate` call first asks for the jam top-up.
- `verse8_assets` (#78, #69): search the asset library, add picks to
  `src/assets.json`, and upload and register up to 20 files at once.
- `verse8-docs` skill (#73, #71): installed on every create, open or attach;
  points agents at https://docs.verse8.io.
- VX Shop items are created hidden and wired into the game by the agent; the
  sale starts when you confirm (#77, #66).
- `@verse8/mcp` is listed on the official MCP Registry (#75), with
  `server.json` and `mcpName` in `package.json`.

### Fixed

- `verse8_deploy` deploys and records the checkpoint's own commit, not a
  re-read `HEAD` (#57).
- Failed tool results are scrubbed of known token shapes, and
  `verse8_new_project_confirm` returns a git URL without credentials (#59,
  #52, #53).
- `verse8_preview` finds dev servers that listen only on the IPv6 loopback
  (#62, #30).
- `verse8_preview` deploys the game server to the verse the client reads, uploads
  it only when the verse, endpoint or code changed (`serverOnly` forces it),
  and says when the local env files disagree (#83, #76).
- Tool docs, installed skills, hints and the commit-msg hook name only things
  that exist in a game project (#61, #31, #56).

## [0.10.0] — 2026-11-23

### Added — open an existing Verse8 game (#32, #51)

`verse8_open_project({project, targetDir?})` brings an existing game that is
not cloned on this machine yet — wherever it was made — onto it in one call:
it grants a project token, clones
branch `develop` into `<targetDir>/<slug>`, and attaches (hooks, AGENTS.md,
skills, `.env`). `project` is a project path (`owner/game-slug`), the web
editor URL (`…/creator/editor?chat=owner/game-slug`), or a gitlab.verse8.io
URL (GitLab page URLs such as `…/-/tree/develop` resolve to the project).
An editor URL from another Verse8 environment than the server's
`VERSE8_CREATE_URL` returns `environment_mismatch`. Before any token is
granted, an existing target folder returns `clone_target_exists`, and a
target that is a file, sits under a file or is not writable returns
`invalid_parent` (`missing_git` when git cannot run). A project you cannot
access returns the backend's status and message as `token_check_failed` /
`token_grant_failed`; when the project's active-token limit is reached the
hint says where to revoke an unused token (the web editor's Git Clone menu).

The token and clone steps are shared with `verse8_new_project_confirm`.
Confirm now runs the same local checks before it creates the GitLab project,
so a bad `targetDir` no longer leaves a new project and a token behind.

### Fixed — no secrets in checkpoint commit messages from recorded tool calls

Every recorded tool call (input and output) is redacted when it is recorded,
before `verse8_checkpoint` folds it into the pushed commit message. A
tokenized clone URL passed to any tool — even one the tool rejected — no
longer ends up in git history.

### Added — creator tools: game server, deploy status, game page, VX shop (#49, #50)

Four new tools, listed after login:
- `verse8_gameserver` reads the game server through the gateway (GET only):
  status, collections, items, users, global state, recent errors and a log
  stream (`followSeconds`), against `prod` or `preview`. The gateway base is
  `VERSE8_GAMESERVER_URL` (https `*.verse8.io` or loopback only).
- `verse8_deploy_status` reports the published commit and time, review
  status, the latest release note, how local `HEAD` relates to what is
  published, and the prod / preview server state.
- `verse8_verse` lists your games and reads a game, its release notes,
  comments and analytics (DAU / MAU / sessions); it can update the game page
  (title, texts, tags, cover, preview video, visibility), edit a release
  note, and pin or delete a comment.
- `verse8_vxshop` lists shop items, sales and revenue; it can create or edit
  an item (hidden by default), archive / restore it, and answer a dispute.

Every changing action previews first and changes nothing. The preview returns
a `planId`; calling again with the same arguments plus that `planId` runs it.
If the action, target, arguments, a local file or a value read for the
preview changed since then, the run is refused with `plan_mismatch` and says
what changed. Refunds, game deletion and game-database writes are not
exposed. `verse8_preview` gains `serverOnly` (game server build + preview
deploy only). Tool input schemas now carry enums and field descriptions.

### Added — IP asset pools (#34, #36)

`verse8_ip_assets` (listed after login) sends messages to A2A IP asset pools
and gets, cancels or resubscribes to their tasks, exchanging the Verse8 login
for a pool token (RFC 8693). Configure `VERSE8_TOKEN_EXCHANGE_URL` (the token
endpoint, the only host that receives the Verse8 token) and
`VERSE8_A2A_BASE_URL` (the pool base); both must be HTTPS. Sends are
non-blocking and return the task and context IDs right away; a duplicate
message returns the recognized outcome instead of an error. Received files
are saved under private, content-addressed task folders, and attach keeps
downloaded IP assets out of Git.

### Added — `stageAll` for checkpoint / preview / deploy (#40)

`stageAll: false` stages nothing and returns `files_required` with the
changed files, so the caller retries with `files`.
`VERSE8_CHECKPOINT_REQUIRE_FILES=1` makes `false` the default on that
machine; an explicit `stageAll` wins. The default is unchanged (`git add -A`).

### Added — `verse8_deploy` can build from a clean checkout of HEAD (#41)

`buildFrom: "head"` builds and uploads from a temporary checkout of the
committed `HEAD`, so uncommitted edits (another session's included) stay out
of the deployed build. Untracked local files the deploy reads (`.env*`,
`.agent8.lock`, `.crossramp`, `.secret`, `.deployed`) are copied in, and the
checkout is removed afterwards. It is slower (dependencies install from
scratch). The default `"workingTree"` is unchanged but now warns with the
paths that are not in the deployed commit. Both modes record in `playUrl`
the `HEAD` read right after the checkpoint, not a commit made during the
build.

### Added — `verse8-analytics` skill (#45)

A bundled skill, copied into projects on attach, that shows how a game sends
analytics events (a `track()` helper, payload rules, reserved event names)
and what each host does with them.

### Fixed

- `verse8_preview` runs preflight steps through the shell on Windows, so
  `npx` steps no longer fail there. A step with shell syntax in its arguments
  is refused as `preflight_failed`; `verse8_deploy`'s `installCommand` also
  accepts `\` and `~` (#33).
- `verse8_checkpoint` passes the commit message through a file, so a long
  message no longer fails with `ENAMETOOLONG` on Windows. If staging or the
  commit fails, the git index is restored to what it was before the call
  (`indexRestored` in the error) (#40).
- `verse8_status` accepts `projectDir` like the other project tools (#38).

### Other

- The AGENTS.md template says what `$sender.account` is in prod and on the
  local preview, and that the preview server accepts any claimed account.
  Existing projects get it on their next `overwriteAgentsDoc` attach (#42).
- `skills-vendor/` re-synced from agent8-skills: new r3f skills (grass,
  model-placer, navigator, stage-maze, terrain, trigger, water, weather)
  (#29, #55).

## [0.9.1] — 2026-11-06

### Fixed — `verse8_preview` hands the login to the preview deploy (#27)

On a gameserver project, the preflight's `npx @agent8/deploy --preview` step
failed with `V8_ACCESS_TOKEN environment variable is required`, because the
step never received the stored Verse8 login. It now gets `V8_ACCESS_TOKEN`
from the same login `verse8_deploy` uses, and only that step does: install
and `gameserver-node build` run with the sanitized child env, as in
`verse8_deploy`. Without a login, a gameserver preview stops before the
preflight with a hint to call `verse8_login_start`.

### Other

The 0.9.0 tarball already shipped #26, which the 0.9.0 entry does not list:
Nine Chronicles is also detected from a `PROJECT/NineChronicles.md` marker
and from the keywords in `*.json` under `src/`, and the keyword list gained
the Nine Chronicles asset host `jujeongmin.github.io`, matched in every
scanned file.

## [0.9.0] — 2026-11-04

### Added — Nine Chronicles project tags (#24)

`verse8_deploy` tags a project that references Nine Chronicles in its code
with `__9C` + `__review_required`, using the same keyword scan as MSU. A
project that matches both counts as MSU. Results and dry runs gain a
`nineChronicles` field next to `msu`. Publishing these tags needs a g2-sync
that accepts `__9C`.

### Changed — confirm before a 9C update goes to review (#24)

An update that adds `__review_required` to a 9C game now returns a warning:
the game goes to review and may be hidden until it is approved. The tool
description, the `invalid_input` hint and the AGENTS.md template tell the
caller to confirm `warnings` with the user before deploying. Existing
projects get the template text on their next `overwriteAgentsDoc` attach.
The `verse8_deploy` description is now capped at 2,048 characters by a test.

### Fixed — a failed MSU scan no longer reads as 9C (#24)

If a file error stops the MSU scan, no jam tag is added, rather than an
MSU project being tagged 9C. `isMsuProject` still returns false in that case.

### Other

Vendored agent8-skills synced to 46642e6 (`verse8-auth-impl`, #22). README
explains Verse8 credits and the one-time welcome credit (#21).

## [0.8.0] — 2026-10-12

### Changed — vendored skills follow the project's dependencies (#12)

`verse8_attach` (and the last step of `verse8_new_project_confirm`) now
installs agent8-skills plugins the way the Agent8 container does, instead
of every vendored skill in every project:

- A plugin whose `plugin.json` declares `requiresPackage` is active only
  when the project's `package.json` lists one of those packages under
  `dependencies` or `devDependencies`. No `requiresPackage` (or `[]`) →
  always active. A malformed `requiresPackage`, a missing or broken
  `plugin.json`, or a non-empty `tags` → inactive, never "everyone".
  No `package.json` → only ungated plugins. Top-level skills are always
  installed. An Incanto project no longer gets the R3F / vibe-starter-3d
  skills, and vice versa.
- Only active skills go to `.claude/skills/` and the AGENTS.md / CLAUDE.md
  catalog. Active plugins' `instructions/AGENTS.md` (e.g. the GameServer
  SDK 1.x / 2.x selection rules) are composed after the catalog.
- **Behavior change:** an inactive plugin's skill that verse8-mcp
  installed earlier and the user has not edited is removed on re-attach
  (`installed.skills.deactivated`), regardless of `pruneOrphanedSkills`.
  User-written or edited copies stay, and so does any other file in the
  skill folder: only our `SKILL.md` is deleted, the folder only if empty.
  `pruneOrphanedSkills` now follows the same rule (it used to delete the
  whole folder).
- A failed attach rolls back only what that run changed: replaced or
  removed `SKILL.md` files get their exact previous bytes and file mode
  back (including a user's edit overwritten by `overwriteAllSkills`), and
  a skill folder is removed only if that run created it. Previously the
  rollback deleted every "created" skill folder recursively. The rollback
  is registered before the first skill is written, so a write that throws
  partway through still undoes the earlier ones, and each `SKILL.md` is
  written to a temp file and renamed into place so a failed write never
  leaves a half-written file.
- `installed.skillPlugins` reports where the dependency set came from and
  each plugin's verdict (`active[]` with `matched`, `inactive[]` with the
  reason). Re-run `verse8_attach` after adding a dependency.
- The vendor sync now also copies each public plugin's `plugin.json` and
  `instructions/AGENTS.md`, and refuses a malformed `requiresPackage`.
  `skills-vendor/` is re-vendored from planetarium/agent8-skills@11a5c97:
  plugin skills move under `plugins/<p>/skills/` and several were renamed
  upstream (`gameserver-sdk-v2` is gone — 2.x is now `gameserver-sdk`,
  1.x `gameserver-sdk-v1`; `how-to-use-3d-tree` → `r3f-tree`, `input-system-guide` →
  `r3f-input-system`, …). Old copies in already-attached projects are
  orphans; `pruneOrphanedSkills: true` removes the unedited ones.
- The MCP `resources/list` still exposes every bundled skill.

### Added — Incanto is the default 3D engine (#12)

The package gate only covers projects that already depend on a 3D stack.
The server instructions and the AGENTS.md / CLAUDE.md template now say
what to do when none is there: a 3D game in a project that depends on
none of `vibe-starter-3d`, `vibe-starter-3d-environment`,
`@react-three/fiber`, `incanto` (or `three`) uses Incanto — read
`incanto-on-agent8` and `incanto-your-first-game` through
`resources/read`, `bun add incanto three`, then re-run `verse8_attach`
with `overwriteAgentsDoc: true` so the Incanto plugin activates. A
project already on one of those stacks keeps it; 2D games stay on Phaser.
Existing projects get the rule on their next `overwriteAgentsDoc` attach.
The server instructions carry only the condition and point at AGENTS.md
for the steps, so they stay within Claude Code's 2,048-char limit (now
asserted by `serverInstructions.test.mjs`).

### Added — Claude Code mod: gatekeeper + preview reminder (plugin only, #19)

`plugins/verse8/hooks/verse8.mjs` is loaded by Claude Code 2.1.287+ next to
the MCP server (`hooks/hooks.json` `modules`). Inside a Verse8 project it
refuses, before they run, Bash calls that bypass the workflow (`git commit`,
`--no-verify`, `bun run dev`, a `vite` that starts a server — not `vite
build` / `optimize` / `--help`) and names the tool to use instead. It reads
the call as shell words, so text inside quotes or a heredoc body is never
taken for a command. At the end of each turn it asks git what differs from
the last preview (HEAD at that preview, or at session start) and draws a line
above the prompt with the count — Edit, Bash edits, subagents, checkpoint
commits and rebases all count the same way. A failed `verse8_preview` and a
plugin reload leave that baseline where it was; the git calls take no
optional locks and time out after 5 s. State contract in
`plugins/verse8/types/index.d.ts`;
tests in `plugins/verse8/tests` (`npm run test:mod`). Hooks fail open; the
git hooks remain the hard layer. No change to the npm package.

### Fixed — "push to deploy" no longer leaks in from the vendored skills

The vendored `gameserver-sdk` skill says a push builds `server/src/` and
deploys it. That holds in the Agent8 web editor, which deploys a preview
after each turn, but nothing deploys on push through this MCP. The
AGENTS.md / CLAUDE.md template (deploy section, rule 7) and the server
instructions (rule 7) now say so and that this overrides any skill text:
`verse8_preview` builds and deploys the game server for testing,
`verse8_deploy` publishes. agent8-skills itself is unchanged — the web
editor container uses it too. Existing projects get the rule on their next
`overwriteAgentsDoc` attach. Rule 7 of the server instructions is shorter
(no longer names `@agent8/deploy --prod`) to stay within 2,048 chars.

### Security — dependency updates (`npm audit` clean)

`@modelcontextprotocol/sdk` 1.29.0 → 1.32.1, and the dependency range is
now `^1.32.1` so `npx` installs (which ignore our lockfile) get the fixed
SDK too. This clears the high / critical advisories in the SDK and its
transitive deps (`hono` 4.13.13, `@hono/node-server` 2.1.4 — inside the
SDK's own `^1.19.9 || ^2.0.5` range, unused by our stdio transport —
`fast-uri` 3.1.8, `ip-address` 10.7.4, `proxy-addr` 2.0.8, `qs` 6.16.0,
`express-rate-limit` 8.7.1, `body-parser` 2.3.0). Dev only: `tsx` 4.21.0 →
4.23.15 (esbuild 0.28.2). `npm audit` reports 0 vulnerabilities.

## [0.7.0] — 2026-10-01

### Added — `verse8_deploy`: publish from the MCP (#7, #8)

First deploy or update of the project's verse without the browser,
replicating the web editor's Launch flow: `GET /v1/verse/:id` (404 → first)
→ V8 checkpoint → cover / video upload → `bun run build --base ./` (+
`@agent8/gameserver-node build` for game-server projects) →
`@agent8/deploy --prod` → `POST /v1/verse/create` | `/v1/verse/update/:id`.

- Required fields follow the web publish dialog: first deploy = `title`
  (4–50) · `tags` (1–5) · cover (`thumbnailPath` / `imageUrl`) · release
  note; every deploy = `releaseNoteTitle` + `releaseNoteTypes` (1–3) +
  `releaseNoteDescription`. Validated in `dryRun`, before anything is
  built — a partial release note used to fail with HTTP 500 after upload.
- `dryRun` returns `missing` plus `suggestedReleaseNote`: the V8
  checkpoint summaries since the sha pinned in the live verse's `playUrl`
  (whole history on first deploy), types by keyword; commits without a V8
  summary (template / bypass commits) are skipped.
- Agent guidance (AGENTS.md template, tool description): draft every
  missing value from the project, cover via `image_asset_generate`;
  first deploy shows the one dryRun result and publishes after approval,
  updates publish directly and report `playUrl` + release note.
- MSU projects get `__MSU` + `__review_required` tags (container
  detection ported); `verse-from-<id>` git tag → `parentVerseId`.
- The verse id is never re-minted; `verse_owned_by_other` /
  `verse_id_unavailable` stop with a hint.
- `plugin_shim_missing`: a build that references `DebugPanel` without the
  publish-time shim the web editor injects stops before upload.
- `installCommand` rejects shell metacharacters.

### Added — `verse8_upload_thumbnail`

Cover image (png/jpg/gif/webp ≤4 MB) or preview video (mp4 ≤10 MiB) upload
to `contents.verse8.io` through `verse8.io`'s own upload routes, the same
storage the web publish dialog uses. `verse8_deploy` calls it for
`thumbnailPath` / `videoPath`.

### Changed — `verse8_checkpoint`

- `.deployed` / `.secret` are never committed (container
  `NEVER_COMMIT_FILES` parity); staging is scoped to the project
  directory and `nothing_to_commit` is judged by the index.
- `push_failed` hint says `git push origin HEAD`.

### Added — Claude Code plugin + self-hosted marketplace (#9, #10)

`.claude-plugin/marketplace.json` at the repo root and `plugins/verse8/`
(`plugin.json`, `.mcp.json` launching `npx -y @verse8/mcp@0.7.0`, README
disclosing what the plugin runs / sends / stores, LICENSE):

```
/plugin marketplace add planetarium/verse8-mcp
/plugin install verse8@verse8
```

`package.json`, the `.mcp.json` pin and `plugin.json` must carry the same
version — checked by `tests/unit/pluginManifest.test.mjs`, which
`prepublishOnly` now runs. `@agent8/gameserver-node` / `@agent8/deploy`
stay on latest, like the web editor.

### Removed

- The first-deploy captcha caveat: `v8-meme-api` no longer guards
  `POST /v1/verse/create` for authenticated callers (g2-sync #844/#845).

## [0.6.1] — 2026-09-08

### Changed — vendored `agent8-skills` synced to upstream `f4eca9b`

`skills-vendor/agent8-skills/` now mirrors
[planetarium/agent8-skills](https://github.com/planetarium/agent8-skills) `main`
at `f4eca9b` (previous sync: `f0cab41`, 2026-07-29). All bundled skills are
re-materialized into attached projects on the next `verse8_attach`.

- New skills: `ads-impl`, `local-cache-impl`, `verse8-auth-impl`.
- `vx-shop-impl` restored to its intended markdown structure.
- `instructions/AGENTS.md`, `prompts/add/model/*`, `README.md` caught up with
  upstream (changes since April that the July sync had skipped).
- Scope is unchanged: only `README.md`, `instructions/`, `prompts/`, `skills/`
  are vendored. Upstream's `plugins/`, `scripts/`, `.github/`, `.githooks/`
  are Agent8-container delivery mechanics and repo tooling; this package
  reads `skills/*.md` only, so they are deliberately excluded.
- `verse8.skillsVendor.sha` re-pinned. The pin is computed over an LF
  checkout (Linux/WSL); a Windows `core.autocrlf=true` working tree yields
  a different digest, so run `check:subtree-sha` in an LF environment.

## [0.6.0] — 2026-04-24

### Added — `verse8_upload_asset` tool

Upload a single local file (image / audio / video / 3D / font / small text)
to the Verse8 CDN via `POST /api/upload-attachment` on `agent8-backend`.

- Input: `filePath` (absolute or relative to `projectDir`) + `cdnPath`
  (relative subpath, e.g. `assets/images`, `assets/3d/animations/mixamorig`).
  The tool does NOT impose a canonical subpath layout — the V8 asset
  convention uses `src/assets.json` as the source of truth and CDN paths
  vary per-template. Callers should read the project's existing manifest
  to pick a matching subpath, and register the returned URL back into
  `src/assets.json` after upload so the runtime can consume it.
- Returns `{ url, filename, cdnPath, verse, sizeBytes, contentType }` with
  `url` pointing at `https://agent8-games.verse8.io/<verse>/<cdnPath>/<server-assigned>`.
- Extension allowlist mirrors upstream `ATTACHMENT_EXTS`: png, jpg, jpeg,
  gif, svg, webp, glb, gltf, vrm, mp3, wav, ogg, m4a, mp4, webm, mov, ttf,
  otf, woff, woff2, txt, md, json, csv, xml.
- Gated on token + attached project; reuses `VITE_AGENT8_VERSE` from `.env`.
- Meme-api's `/v1/activity/upload-asset` counter endpoint is intentionally
  NOT called — bookkeeping only, not required for asset visibility.

### Added
- `src/tools/uploadAsset.ts` — zod schema + `runUploadAsset`.
- `src/api/agent8Backend.ts` — `uploadAttachment()` multipart client with
  discriminated failure envelope (`unauthorized` / `insufficient_credits` /
  `forbidden` / `bad_request` / `upload_failed` / `upload_response_malformed`).
- `src/format/assetShortcuts.ts` — category → CDN path map + cdnPath
  sanitizer (rejects `..`, NUL, leading `/`).
- `src/format/attachmentExts.ts` — local copy of ATTACHMENT_EXTS + MIME
  detection.
- `src/context/envFile.ts` — `readEnvVerse` helper.
- Smoke subset: `tests/smoke/upload-asset.sh`.

### Added — Proxy request timeout enforcement

- Upstream MCP proxy calls (`postRpc`) now enforce per-service HTTP timeouts
  via `AbortSignal.timeout()`. Previously the timeouts were defined in
  `VERSE8_MCP_SERVICES` (60s–180s) but never wired into the fetch layer.
  (`src/proxy/forward.ts`)
- New env var `VERSE8_PROXY_REQUEST_TIMEOUT_MS` sets a global minimum
  timeout floor (in milliseconds) across all upstream proxy calls. When
  set (e.g. `120000`), services with lower per-service timeouts are
  raised to this value. (`src/proxy/registry.ts`)
- Documentation: [manual-install.md](./docs/manual-install.md) now includes
  per-platform MCP client timeout configuration for Claude Code, Codex,
  OpenCode, and Cursor. (`docs/manual-install.md`)
- README.md now links to timeout configuration guide. (`README.md`)
- `environment.md` documents the new `VERSE8_PROXY_REQUEST_TIMEOUT_MS`
  variable. (`docs/environment.md`)

### Invariants (added to `.omc/INVARIANTS.md`)
- **MCP-UP-1** — upload traffic is restricted to the agent8-backend
  host allow-list.
- **MCP-UP-2** — `cdnPath` traversal / leading-slash / NUL bytes are
  rejected before any network call.
- **MCP-UP-3** — extensions outside `ATTACHMENT_EXTS` are rejected before
  any network call.

## [0.5.6] — 2026-04-22

### Fixed — `verse8_attach` gate mismatched `verse8_bootstrap` routing

User report: `verse8_attach` refused a freshly-cloned gitlab.verse8.io
project with `not_a_verse_project`, even though `verse8_bootstrap` had
correctly classified the same workspace as `unattached_clone` and
routed there. Agents got stuck in an impossible loop — bootstrap
pointed at attach, attach bounced back.

Root cause: `attach.ts` used `detectVerseProject` + `hasMarker` as
parallel "OR" conditions, but `detectVerseProject` internally
short-circuits to `isVerse: false` when the marker is missing. Both
sides of the OR therefore collapsed to the same marker check, so
origin-only (fresh-clone) projects were silently AND-gated on the
marker and rejected.

### Changed
- `src/tools/attach.ts`
  - Replaced `detectVerseProject` + `hasMarker` gate with
    `detectWorkspace` (the single source of truth used by
    `verse8_bootstrap` and `verse8_status`). Attach now succeeds when
    `workspaceMode` is `attached` or `unattached_clone` — i.e. when
    origin is `gitlab.verse8.io` OR a `.verse8/project.json` marker
    exists.
  - Rejection `hint` now includes the actual `originHost`,
    `hasMarker`, and `workspaceMode` observed, so debugging a
    misrouted attach is a one-line read instead of a guessing game.
  - `projectId` now sourced from `workspace.projectId` (marker parse),
    matching the data the bootstrap/status path already returns.

### Tests
- `tests/unit/attachFreshClone.test.mjs` (4 cases):
  - HTTPS clone of gitlab.verse8.io with NO marker → attach succeeds;
  - SSH clone (`git@gitlab.verse8.io:...`) with NO marker → attach succeeds;
  - `github.com` origin without marker → rejected with
    `not_a_verse_project` + diagnostic hint citing originHost;
  - marker-only workspace (legacy path, no origin) → still attaches.

## [0.5.5] — 2026-04-22

### Added — `.claude/.gitignore` excludes the vendored skill bundle from commits

`verse8_attach` materializes ~25 bundled skill files (~288KB) under
`.claude/skills/<name>/SKILL.md` so Claude Code's skill auto-trigger
heuristic (and AGENTS.md catalog) can find them. Prior versions added
these files to every `git add -A` / `verse8_checkpoint`, which polluted
PR diffs with vendored content that is identical on every attached
project.

Fix: attach now writes `.claude/.gitignore` containing `skills/` (nested
gitignore — scoped to `.claude/`, leaves the project-root `.gitignore`
untouched). The skill tree still exists on disk for the host LLM to
read, but git stops tracking it.

### Changed
- `src/context/gitIgnore.ts`
  - Extracted `ensureManagedGitIgnore({targetDir, entries})` shared
    helper; `ensureVerse8GitIgnore` keeps its `.verse8/.gitignore`
    behavior, new `ensureClaudeGitIgnore` manages `.claude/.gitignore`
    with a single `skills/` entry.
  - Idempotent: preserves any user-written entries in the same file;
    only appends the verse8-mcp block when `skills/` is absent.
- `src/tools/attach.ts`
  - `applyAttachmentArtifacts` gains Step 7 writing
    `.claude/.gitignore` with journal-recorded reverse op (keeps
    AC-ATOMICITY intact).
  - `AttachFailStep` union gains `"claudeGitIgnore"`; result type
    surfaces `claudeGitIgnore: EnsureGitIgnoreResult`.

### Tests
- `tests/unit/claudeGitIgnore.test.mjs` (4 cases):
  - creates `.claude/.gitignore` with `skills/` entry on empty project;
  - idempotent re-run returns `already-present`;
  - user-authored entries in `.claude/.gitignore` are preserved when
    verse8 block is appended;
  - end-to-end: `applyAttachmentArtifacts` materializes
    `.claude/skills/` AND `git check-ignore` confirms the tree is
    actually ignored.

### Why this is non-breaking

- Existing attached projects keep working — `ensureClaudeGitIgnore`
  only writes `.claude/.gitignore` if missing, never rewrites a user
  file. Already-committed skill trees stay committed until the user
  manually removes them (deliberate: don't rewrite history on upgrade).
- Recommended post-upgrade cleanup:
  `git rm -r --cached .claude/skills && verse8_checkpoint` to stop
  tracking existing copies.

## [0.5.4] — 2026-04-21

### Fixed — tool-list refresh after attach / login / new-project

User report: fresh session → `/verse8:attach` succeeded → device-flow
login succeeded → `verse8_bootstrap` returned `nextAction: "ready"` →
but `verse8_checkpoint` / `verse8_preview` / image-proxy tools were
**still not surfaced** in the client's tool catalog. The agent
(correctly) diagnosed this as a "MCP server registered tools based on
pre-attach / pre-login state" problem and asked the user to restart the
session. No session restart should have been necessary.

Root cause: `ListToolsRequestSchema` is dynamic (re-evaluated on every
call), but MCP hosts cache the tool list from session start and only
re-fetch when the server pushes a `notifications/tools/list_changed`
event. Our server declared `capabilities.tools = {}` — no
`listChanged: true` — and never called
`server.sendToolListChanged()`, so clients had no way to learn that
the token-gated tools had become available.

### Changed
- `src/server.ts`
  - `capabilities.tools` → `{ listChanged: true }` to advertise that
    the server emits list-change notifications.
  - `notifyToolListChanged()` helper fires `sendToolListChanged()`
    (best-effort) after the three state-flipping dispatches:
    - `verse8_login_complete` (token appears → checkpoint/preview/image
      tools become callable)
    - `verse8_attach` (attachment state flips; bootstrap routing
      changes)
    - `verse8_new_project_confirm` (project is created + cloned +
      attached + token is minted — maximum state change)
  - All three callsites gate the notification on `result.ok` so a
    failed attach/login/confirm does not spuriously re-enumerate.

### Compatibility
- Clients that ignore `notifications/tools/list_changed` fall back to
  the cached tool list, unchanged from 0.5.3 behavior. The notification
  is additive.
- No API / output shape change. Existing tests (352) still pass.
- The bug only manifested mid-session (login / attach / new-project
  flow). Attached projects started from a fresh session never hit it,
  because token + attach state was already correct at `tools/list`
  time.

## [0.5.3] — 2026-04-21

### Fixed — enforce verse8 flow at MCP session level, not just per-tool

0.5.2 strengthened the `verse8_bootstrap` tool description but a user
report confirmed agents (Claude Code) STILL skipped bootstrap and used
raw Bash `git` + edited files directly in an attached verse8 project.
Tool descriptions are one of many hints the LLM sees; **`InitializeResult.instructions`**
is a stronger signal — MCP hosts include it in the LLM's system prompt
at session start.

### Changed
- `src/server.ts` — Server is constructed with an `instructions` field
  containing the full "call bootstrap at the start of every turn + never
  use raw git commit / bun run dev / --no-verify + use verse8 asset
  tools" policy. Claude Code / Cursor / opencode surface this at session
  start, above tool-description level.
- `src/tools/bootstrap.ts` — the `ready` state's `workflow.instructions`
  now inlines the mandatory rules (checkpoint / preview / --no-verify /
  preview-delta / image tool) so even agents that read only the
  bootstrap response (without auto-loaded AGENTS.md) see the rules.
- `src/server.ts` — `verse8_checkpoint` and `verse8_preview` tool
  descriptions rewritten to lead with "MANDATORY … NEVER use raw git /
  bun run dev via Bash".

### Why 0.5.2 was not enough
- Tool descriptions are advisory. Claude Code's routing heuristic can
  and does deprioritize them when the user's prompt does not mention
  the tool by name.
- When `workspaceMode === "attached"` bootstrap returned only a brief
  "proceed directly, use verse8_checkpoint…" instruction — the agent's
  context did not carry the full mandatory rules unless the project
  had a committed `AGENTS.md` / `CLAUDE.md` (which web-editor-created
  projects may lack).
- `InitializeResult.instructions` moves the enforcement from per-tool
  to per-session, so a fresh clone with no AGENTS.md still sees the
  rules on MCP connect.

### Added — manual slash-command prompts
- `/verse8:bootstrap` — manually run `verse8_bootstrap` to classify the
  workspace and see the recommended `nextTool`.
- `/verse8:attach` — manually run `verse8_attach` and (per the prompt
  body) commit the resulting `AGENTS.md` / `CLAUDE.md` /
  `.claude/skills/` to git so future clones inherit the guidance.
- `/verse8:status` — manually run `verse8_status` and get a concise
  report (login state, attachment, workflow.nextTool, expiry warnings).
- `/verse8:new-project` — **renamed** from
  `/verse8:verse8-new-project-bootstrap` (the prompt id was shortened to
  `new-project` so the slash menu reads cleanly without the duplicated
  `verse8` prefix).

These prompts let the user **escape the auto-routing layer** when the
agent has not called bootstrap on its own — common during the early
turns of a freshly cloned project that does not yet have committed
AGENTS.md / CLAUDE.md.

### Compatibility
- No API / output shape change. 352/352 unit tests pass (was 347 → +5
  from new `serverInstructions.test.mjs`).
- Hosts that ignore `InitializeResult.instructions` (none known among
  Claude Code / Cursor / opencode / Continue) still benefit from the
  stronger per-tool descriptions and the inlined bootstrap-ready
  instructions.

## [0.5.2] — 2026-04-21

### Fixed — bootstrap must be called for any task, not just verse8-keyword requests

User report: Cloned a verse8 project from the web to local, asked the
agent "콤보 효과가 너무 쎕니다" (please tune the combo effect). The agent
skipped `verse8_bootstrap` entirely and edited 5 files + ran build
directly via native tools — never recognizing the workspace as a verse8
project. Root cause was two-fold:

1. **Tool description was too narrow.** The old description said
   "CALL THIS FIRST whenever the user mentions verse8 / ... / gitlab.verse8.io"
   so the agent skipped it for ordinary bug-fix language. Now the
   description says to call bootstrap at the start of **ANY**
   file-modifying / code-generating task (bug fix, feature add,
   performance tuning, …) **BEFORE any Edit/Write/Bash command** — it's
   a cheap (~10ms, no network) classifier that returns `nextTool: null`
   when the cwd is NOT a Verse8 project, so it's safe to always call.

2. **`non_verse_dir` + `empty` cases incorrectly forced
   `verse8_new_project_start`.** This meant a user asking for a ppt in
   an empty folder, or editing a GitHub repo unrelated to verse8, would
   get routed into the new-project flow. Now those cases return
   `nextAction: "not_verse_project"` with `nextTool: null` and
   instructions telling the agent to proceed with its usual tools.
   Verse8 new-project is OPT-IN — only engaged when the user explicitly
   mentions verse8 / Verse8 / 버스8.

### User-facing decision table

| Cwd state | Token? | `nextAction` | `nextTool` |
|-----------|--------|--------------|------------|
| Empty / non-verse git repo | — | `not_verse_project` | `null` (agent proceeds normally) |
| `gitlab.verse8.io` clone, not attached | missing | `login` | `verse8_login_start` |
| `gitlab.verse8.io` clone, not attached | present | `attach` | `verse8_attach` |
| Attached verse8 project | missing | `login` | `verse8_login_start` |
| Attached verse8 project | present | `ready` | `null` (proceed with verse8_checkpoint / preview) |

### Changed
- `src/tools/bootstrap.ts` — new `BootstrapNextAction` value
  `"not_verse_project"` and reshaped decision table per above.
- `src/server.ts` — `verse8_bootstrap` description rewritten to be
  imperative, aggressive-first-call, but with explicit "safe to call
  in non-verse workspaces" reassurance so agents don't hesitate.
- `src/prompts/agentsMdTemplate.ts` — "First action rule" rewritten
  around the four nextAction outcomes (ready / attach / login /
  not_verse_project).
- Tests updated: `tests/unit/bootstrap.test.mjs`,
  `tests/unit/statusWorkflow.test.mjs`, `tests/unit/bootstrapRouting.test.mjs`.
  346 → 347 unit tests (one new case).

### Compatibility
- `BootstrapResult` / `StatusResult` types gain a new union member on
  `workflow.nextAction`. JSON consumers that enumerate actions must
  handle `"not_verse_project"`.
- `workflow.nextTool === null` is now meaningful for two distinct
  actions (`"ready"` and `"not_verse_project"`) — agents must read
  `nextAction` to disambiguate.

## [0.5.1] — 2026-04-21

### Docs / template
- AGENTS.md template: new "🚨 Deploy is web-only" section. When the user
  asks to deploy / publish / ship / 배포 / 출시, the agent directs them
  to **https://create.verse8.io/** (web UI) instead of inventing a Bash
  command or invoking a non-existent MCP tool. The intent table also
  gains a Deploy row pointing at the same URL.
- README: new "Deploy to production" section above "MCP server
  restarted mid-flow", explaining web-only deployment and the role
  separation (`verse8_checkpoint` / `verse8_preview` push to
  gitlab.verse8.io but do NOT trigger production deploy).
- Newly attached / re-attached projects pick up the new AGENTS.md
  guidance via `verse8_attach({overwriteAgentsDoc: true})`. Existing
  projects continue to work — no breaking change.

## [0.5.0] — 2026-04-21

### Added — bootstrap state machine (Codex UX gap closure)

- **New tool `verse8_bootstrap`** — the single always-first entry-point
  for any Verse8 user request. Returns
  `{workspaceMode, workflow:{nextAction, nextTool, reason, instructions},
  diagnostics}` so MCP hosts (Claude Code, **Codex**, Cursor, …) can
  deterministically route "verse8으로 게임 만들어줘" to the right tool
  without inferring workflow state from prose. Decision table covers
  `empty`, `unattached_clone`, `attached`, `non_verse_dir` modes crossed
  with token presence.
- `src/context/workspace.ts` — new `detectWorkspace()` returning
  `{hasGit, originHost, hasProjectMarker, projectId, attached,
  workspaceMode}`. Replaces the fragile "needs BOTH marker AND matching
  origin" predicate that mis-classified fresh `gitlab.verse8.io` clones.
- **`verse8_status` response gains `workflow`** — same shape as
  `verse8_bootstrap.workflow`. An agent that called `status` first still
  gets `nextAction` / `nextTool` routing on every branch
  (`ok:true` / `not_logged_in` / `token_invalid`). Zero additional HTTP
  calls — routing runs against the existing `verifyToken` response.
- **Tool descriptions rewritten to imperative** in `src/server.ts`:
  - `verse8_bootstrap` starts with "CALL THIS FIRST".
  - `verse8_login_start` / `verse8_new_project_start` / `verse8_attach`
    lead with "Call this when `workflow.nextTool` from verse8_bootstrap
    is …" so LLMs follow the state machine by tool contract.
- **AGENTS.md template** (`src/prompts/agentsMdTemplate.ts`) prepends a
  new "First action rule" section so even after attach, agents default
  back to `verse8_bootstrap` when the workflow state is ambiguous.

### Root cause addressed

Codex (unlike Claude Code) does **not** auto-load project-root
`AGENTS.md` / `CLAUDE.md` into its system prompt, and the MCP prompt
`verse8-new-project-bootstrap` is opt-in only. Previously this meant a
fresh Codex session with an empty directory had **zero** verse-specific
guidance: the agent would see the BASE_TOOLS list with declarative
descriptions and generate a game arbitrarily instead of routing to
`verse8_new_project_start`. The 0.5.0 bootstrap tool makes routing a
tool contract rather than prose.

### Tests

- `tests/unit/workspaceDetect.test.mjs` — 9 cases covering all
  `(hasGit × originHost × hasProjectMarker × attached)` combinations.
- `tests/unit/bootstrap.test.mjs` — 10 cases for `computeBootstrapWorkflow`
  + `runBootstrap` (empty, non-verse, unattached clone, attached, userRequest
  redaction).
- `tests/unit/statusWorkflow.test.mjs` — 4 cases asserting `verse8_status`
  carries the same `workflow` object across all modes.
- `tests/unit/bootstrapRouting.test.mjs` — grep-level guards on tool
  descriptions so a future weakening of the imperative phrasing fails the
  build.
- `tests/unit/dispatchAudit.test.mjs` — `verse8_bootstrap` emits exactly
  one audit line (AC-OBSERVABILITY-1 parity with other tools).

Total: 318 → 346 unit tests.

### Non-breaking

- All existing `verse8_*` tool signatures unchanged.
- `StatusResult` gains a required `workflow` field. This is a type-level
  addition — JSON consumers that ignore unknown fields keep working.
  Existing tests (statusExpiresSoon, dispatch, …) are unaffected.
- `detectVerseProject` + `verseProject.ts` kept as-is for back-compat.

## [0.4.1] — 2026-04-21

### Docs
- README: add a dedicated **Quick install** section at the top with one-liners
  for Claude Code (`claude mcp add verse8 -- npx -y @verse8/mcp`) and Codex
  (`codex mcp add verse8 -- npx -y @verse8/mcp`), plus version-pin, project
  scope, and remove variants.
- The per-host config table now surfaces CLI-helper availability and adds a
  **Verify the install** section (`claude mcp list` / `codex mcp list`).
- No code change — only the published README on the npm page is updated.

## [0.4.0] — 2026-04-21

### Changed — BREAKING
- **Package renamed** `@verse8/verse8-mcp` → `@verse8/mcp`. Update your MCP
  host config: `"args": ["-y", "@verse8/mcp"]` (or `@verse8/mcp@0.4.0` for
  a pinned setup). The bin stays `verse8-mcp` so installed git hooks keep
  working; only the npm package name changed.
- **`verse8_new_project` shim removed.** The one-release deprecation shim
  introduced in 0.2.0 is gone. Agents must call
  `verse8_new_project_start` + `verse8_new_project_confirm`. A call to the
  old name now falls through to the dispatch-level `unknown_tool` /
  `not_logged_in` path, not the `tool_renamed` error.

### Added — hardening milestones M0 → M4
- **M0 (trust-boundary)** — `util/redact.ts` central redactor covering
  `glpat-*`, `Bearer <t>`, `oauth2:<s>@…`, `access_token / refresh_token /
  id_token / device_code` JSON fields. Every MCP response envelope (tool,
  resource, prompt) routes through `safeErrorHint` / `safeHint`. Zod
  refinements reject `..` / NUL / symlink-parent `projectDir` /
  `targetDir` at the dispatch boundary.
- **M1a (deletion-first dedup)** — `util/atomicWrite.ts` collapses two
  near-identical write-tmp-then-rename impls. `util/hostAllowlist.ts` is a
  low-level URL parser only — each caller keeps its own explicit policy
  predicate. `.omc/INVARIANTS.md` maps 11 production invariants to
  regression tests; `scripts/verify-invariants.sh` greps every referenced
  test name and fails the build on drift.
- **M2 (security hardening)** — `util/childEnv.ts` preview spawn env
  sanitizer. `.verse8/.gitignore` stanza for audit log / preview log /
  atomic-write tmp leftovers. `skills-vendor/agent8-skills` subtree SHA
  pinned in `package.json :: verse8.skillsVendor.sha` + verified by
  `scripts/check-subtree-sha.sh`. Best-effort rate-limit on
  `verse8_new_project_start` (documented as process-local).
- **M1b (structural extraction)** — `attach.ts` split 720 → 331 LOC.
  `prompts/agentsMdTemplate.ts`, `context/hooks.ts` (dedup with
  `context/attachment.ts`), `resources/skillCatalog.ts`,
  `format/fileChangeSynthesis.ts`. `proxy/imageMcp.ts` renamed to
  `proxy/forward.ts` with a back-compat shim (removed in 0.5.0).
- **M3 (observability + types + atomicity)**
  - `util/auditLog.ts` — rotating JSONL audit log at
    `${XDG_STATE_HOME:-~/.local/state}/verse8/mcp.log` (or the
    `VERSE8_AUDIT_LOG_PATH` override). 1 MB rotation, mode 0600, writer
    never throws.
  - `util/errors.ts` — `ErrorCode` string-literal union + `ERROR_CODES`
    single source of truth. TypeScript Compiler API AST test
    (`tests/unit/errorCodeCoverage.test.mjs`) asserts every `error: "…"`
    literal in `src/` is a union member.
  - `util/toolDispatch.ts` — correlation-id + duration + audit sink
    wrapper around the `CallToolRequestSchema` handler. Exactly one
    JSONL line per reached tool runner; zero for schema-parse failures
    and `unknown_tool` fallthroughs.
  - `util/rollback.ts` — `RollbackJournal` for multi-step installers.
    `applyAttachmentArtifacts` records a reverse per successful step and
    replays them LIFO on any mid-sequence failure. Pre-existing
    user-authored `AGENTS.md` is preserved.
  - New unit test coverage: `attachment.test.mjs` (11 cases),
    `v8CallLog.test.mjs` (9 cases), `login.test.mjs` (7 cases via local
    HTTP mock), `auditLog.test.mjs` (7), `dispatchAudit.test.mjs` (5),
    `jsonSchema.test.mjs` (31-case round-trip; decision: pin the
    hand-rolled adapter rather than adopting `zod-to-json-schema`),
    `attachRollback.test.mjs` (6), `errorCodeCoverage.test.mjs` (3).
- **M4 (operational)**
  - `tests/smoke/` split — `login.sh`, `attach.sh`, `new-project.sh`,
    `preview.sh`, `skills.sh`, plus a shared `_runner.sh`. `tests/smoke.sh`
    stays a working entrypoint via the new `VERSE8_SMOKE_ONLY` filter.
  - `util/gameserverPin.ts` — preview preflight now resolves
    `@agent8/gameserver-node` + `@agent8/deploy` versions from
    `package.json :: verse8.gameserverPin` with
    `VERSE8_GAMESERVER_BUILD_PIN` env override.
  - `scripts/prepublish-guard.sh` + `prepublishOnly` script — every
    `npm publish` scans the tarball for `glpat-*`, `Bearer <t>`,
    `"access_token":"…"`, `VITE_AGENT8_ACCOUNT=0x<hex>`, `*.map`.
    Publish fails on any hit (AC-SECURITY-2). `package.json :: files`
    narrowed to `dist/**/*.js` + `dist/**/*.d.ts` to exclude sourcemaps
    from the public tarball.
  - `verse8_status` — emits `warnings: ["token_expires_soon"]` and
    `tokenExpiresAt` when the token's `exp` claim is within 7 days.
    Zero additional HTTP calls (reuses the existing `verifyToken`
    response).
  - `npm run audit` — `npm audit --audit-level=high` gate.
- Test suite grew 117 → **318** unit tests across the five milestones.
  `tsc` clean. `scripts/verify-invariants.sh` resolves 31 references;
  `scripts/check-subtree-sha.sh` OK; `scripts/prepublish-guard.sh` OK.

## [0.3.0] — 2026-04-20

### Added
- Vendored [agent8-skills](https://github.com/planetarium/agent8-skills) as
  a git subtree under `skills-vendor/agent8-skills/`. Currently ships 23
  game-building skills (gameserver SDK, vibe-starter-3d family, crossramp,
  leaderboard, etc.) alongside the two existing core skills.
- `src/resources/skills.ts` now discovers skills from three sources —
  `skills/` (core), `skills-vendor/agent8-skills/skills/` (vendored, flat
  upstream layout), and `~/.cache/verse8/skills/` (user cache) — and
  supports both the directory-per-skill (`<name>/SKILL.md`) and flat
  (`skills/<name>.md`) layouts so the upstream layout isn't forced to
  reshape.
- `verse8_attach` now materializes every bundled skill to
  `<projectDir>/.claude/skills/<name>/SKILL.md` so Claude Code auto-loads
  them. A trailing `<!-- verse8-skill-hash: <sha256> -->` marker
  distinguishes "verse8-mcp wrote this" from user edits; re-attach
  preserves user-edited copies verbatim.
- New `attachInputSchema` flags: `overwriteAllSkills` (force-overwrite even
  user-edited skills) and `pruneOrphanedSkills` (remove `.claude/skills/`
  dirs whose skill is no longer bundled AND still carry our marker —
  user-authored skill directories without a marker are never pruned).
- AGENTS.md / CLAUDE.md templates now carry a dynamic `## Available Verse8
  skills` catalog populated from the discovered skill set at attach time.
  Replaces the previous hard-coded "Reference skills" block.
- Attach result envelope gains `installed.skills: { created, updated,
  skippedUserEdited, existingUnchanged, pruned }` so callers can surface
  exactly what happened per skill.
- 10 new unit tests in `tests/unit/skillWriter.test.mjs` covering hash
  determinism, CRLF normalization, idempotent re-run, user-edit
  preservation, overwriteAll bypass, no-touch invariant, and orphan prune.
- 3 new smoke tests covering post-attach skill materialization, the
  no-touch invariant, and no-cascade-delete on upstream removal.

### Changed — BREAKING
- **Skill merge precedence reversed.** Prior releases inserted
  `~/.cache/verse8/skills/` AFTER `skills/` in the merge map, so cache
  entries won on collision. Starting with 0.3.0 the order is
  `core > vendor > cache`, matching the spec. If you relied on a cache
  override of a bundled skill, fork the package or rename the skill.
- `applyAttachmentArtifacts` opts now accepts optional `overwriteAllSkills`
  and `pruneOrphanedSkills`. The existing `{overwrite, projectId}` call
  sites (verse8_new_project_confirm) continue to work — the new fields are
  all optional and default to false.
- `AttachResult.installed` grew a mandatory `skills: SkillWriteResult`
  sub-object. Any external consumer destructuring `installed` will need to
  handle the new field.

### Fixed
- `resolveRepoRoot()` now recognizes the repo when either `skills/` OR
  `skills-vendor/` exists — a consumer with an older install that shipped
  only `skills/` still resolves correctly.

## [0.2.1] — 2026-04-20 (unreleased in this tree)

- Internal bugfix iteration on the Case-2 flow (not published as a
  discrete npm version). Folded into 0.3.0.

## [0.2.0] — 2026-04-20

### Added
- `verse8_new_project_start` + `verse8_new_project_confirm` — 2-tool
  split of the Case-2 flow (agent8-backend startcall + select-template +
  project-access-token + clone + attach). Replaces the stubbed
  `verse8_new_project` which is kept one release as a `tool_renamed`
  deprecation shim.
- Flag-scanning `parseCloneCommand` + argv-array `git clone` keeps the
  GitLab PAT off any shell.
- `VERSE8_AGENT8_BACKEND_URL` env override, host-validated against
  `.verse8/localhost` allow-list.
- Preview `webEditor.url` hint — `https://create.verse8.io/creator/editor`
  — so the host LLM surfaces both local preview and web editor.
- `readinessTimeoutMs` on `verse8_preview` + dev-server port probe so the
  tool no longer lies about a running preview when `bun run dev` exits.
- V8 commit format now carries `## Problem` / `## Work` narrative (and
  the same values inside V8AgentMessage JSON) so future agents reading
  `git log` can reconstruct context without replaying tool payloads.
- MCP proxy now auto-recovers from upstream session expiry (reinit + retry
  once on "No valid session ID" responses).

## [0.1.0]

Initial verse8-mcp release — device-flow login, attach, checkpoint,
preview, status, stub new-project, image/audio/… MCP proxies.
