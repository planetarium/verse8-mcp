# @verse8/mcp

MCP server that lets any AI agent (Claude Code, Codex, Cursor, opencode, …) build Verse8 games from a single natural-language prompt.

---

## Quick start

**1. Install once:**

Claude Code, as a plugin (pins the server version and updates with the plugin):

```
/plugin marketplace add planetarium/verse8-mcp
/plugin install verse8@verse8-plugins
```

Codex 0.141.0 or later, as a plugin (pins the same server version and sets the tool timeout to 300 seconds):

```bash
codex plugin marketplace add planetarium/verse8-mcp
codex plugin add verse8@verse8-plugins
```

Or add the MCP server directly:

```bash
claude mcp add verse8 -- npx -y @verse8/mcp   # Claude Code
codex  mcp add verse8 -- npx -y @verse8/mcp   # Codex
```

Use one of the two on each host, not both — each registers a server named `verse8`. In Codex a `verse8` server added with `codex mcp add` takes the place of the plugin's, so run `codex mcp remove verse8` before installing the plugin. That also deletes the entry's own settings (`env`, `disabled_tools`, tool approvals), and the plugin cannot carry `env` (such as `VERSE8_ACCESS_TOKEN`) — if you need those, keep the hand-added server instead. What the plugin runs, sends and stores is listed in [plugins/verse8/README.md](./plugins/verse8/README.md).

> **Timeout**: the server waits up to 180 seconds for some upstream services (asset
> generation), but a host that gives up on a tool call sooner never gets the answer.
> Codex (300 seconds by default from 0.141.0 on; the plugin sets the same) and Claude Code
> (about 28 hours by default) need no change unless you lowered their timeout — if you did,
> raise it back to at least 300 seconds. OpenCode 1.x needs `"timeout": 300000`; OpenCode
> 2.x (12 hours by default) needs no `timeout`, since a number there also caps the run — see the
> [manual install guide](./docs/manual-install.md#기본-타임아웃-120초). A shorter timeout can cut
> off asset generation and large uploads.

**2. Use it:**

### New project

Open any empty directory and say:

```
Make a 2D shooter with Verse8
```

The agent handles login, proposes a template, and (after you approve the template once) creates the GitLab project, clones it, and attaches — all automatic.

Installing is free; creating a project and some asset tools require Verse8 credits. A new account gets no credits at sign-up — verify a phone number and claim the one-time welcome credit first (see [Troubleshooting](#insufficient_credits)).

### Existing project (not on this machine yet)

Open the folder you want the game in and say, with the project path or the web editor URL:

```
Open my Verse8 game owner/my-platformer-1abc
Open https://create.verse8.io/creator/editor?chat=owner/my-platformer-1abc
```

`verse8_open_project` grants a project token, clones the game into `<folder>/<game-slug>`, and attaches it. If that folder already exists it is left untouched and the tool says so. When the project already holds the most tokens it may, the tool says so; `verse8_git_tokens` lists them so you can revoke one you no longer use. The URL must come from the same Verse8 environment the server is configured for ([docs/environment.md](docs/environment.md)).

### Existing project (cloned from gitlab.verse8.io)

```
Attach this to Verse8
```

Then continue normally:

```
Add a background image
Add an enemy that chases the player
Add background music to the main scene
```

### Deploy

```
Deploy this game
```

The agent calls `verse8_deploy`. The same fields as the web publish dialog are required: a first deploy needs a title, tags, a cover image and a release note; every deploy needs a release note (title, types, description). The agent drafts all of them from the project — the release note from the checkpoints since the last deploy, the cover with `image_asset_generate` — and on a **first deploy** shows you the result once before publishing (swap the cover or title there). **Updates** publish right away and report the play URL and release note; say "show me first" if you want to confirm.

---

## Manual install

For hosts without a CLI helper (Claude Desktop, Cursor, opencode, Continue) or direct JSON config → [docs/manual-install.md](./docs/manual-install.md).

---

## Tools

| Tool | Purpose | Exposed |
|---|---|---|
| `verse8_bootstrap` | Always called first — returns `workflow.nextTool`. | Always |
| `verse8_login_start` / `_complete` | RFC 8628 device-flow login. | Always |
| `verse8_logout` | Delete the local login token (also the first step of switching accounts). The token is not revoked on the server. | Always |
| `verse8_status` | Token / token source / project / expiry check + routing. | Always |
| `verse8_new_project_start` → `_confirm` | Create new Verse8 project (2-step: propose → approve → clone + attach). | Always |
| `verse8_open_project` | Bring an existing Verse8 game that is not cloned here yet (project path or web editor URL) onto this machine: project token → clone → attach. Never overwrites a folder. | Always |
| `verse8_upload_project` | Upload a local game folder as a new Verse8 project, like the web editor's project import (`agent8-backend /api/upload-project-stream`, 95 MB request limit). The preview lists the files and their size, and what is left out with its reason. What the folder's own `.gitignore` files leave out stays here, matched with git's pattern rules (read as files; git itself is not run, and the preview says when the folder has no `.gitignore`). Two differences from a `git add`: a file git already tracks is left out too when a pattern matches it, and `.gitignore` files in folders above the uploaded one (a parent repository's) are not read. On top of that these are always left out, even when a `.gitignore` re-includes them — files with known secret names (every name starting with `.env`, keys, `.verse8/`; `.npmrc` / `.yarnrc(.yml)` and their copies only when they hold a login (also one inside a URL, `https://user:password@host`), client key or client certificate line — a `ca=` CA certificate alone goes up — and the preview says so), dependencies, build output (`dist`, `.next` and the like at the top or next to a `package.json`; `build` only next to a `package.json`), `.secret` / `.deployed` files and folders, the original game's `.agent8.lock` / `.crossramp` (a new project gets its own verse), bare git repositories, `.git`, caches and links inside the folder (never followed); a folder that is or sits inside `.git`, `.verse8`, `.ssh` and the like, your home folder or a root is refused. The name rules are a short list of certain names, not a scan of file contents; anything else a project keeps out of git belongs in its `.gitignore`. The import spends no credit (the backend only checks that the account has some). It runs with the preview's `planId` and your answer in the host's prompt ([below](#actions-you-confirm-yourself)), then points to `verse8_open_project` to clone the new project. One preview creates at most one project. The local folder is not changed. | Always (needs login) |
| `verse8_git_tokens` | The project's Git access tokens, as in the web editor's Git Clone menu. `verse8_open_project` and `verse8_new_project_confirm` take one per call and a project holds only a few at once (30 days each): list them (id, name, created, expires — never the token value), revoke one you pick (preview → `planId`), or revoke all (also asks you in the host's own prompt, [below](#actions-you-confirm-yourself)). | Logged in, project owner |
| `verse8_attach` | Install hooks + AGENTS.md + skills into an already-cloned `gitlab.verse8.io` project, and write the game id to `.agent8.lock` and `.env` (an existing id is kept). `verseId`: the answer when the two files name different games. Idempotent. | Always |
| `verse8_checkpoint` | `git add -A` → V8-format commit → push. Always includes `.agent8.lock`, the game id, even when `.gitignore` excludes it, so the web editor opens the same game. While there is no lock id and the last commit names another game than `.env`, a commit that would change that id stops with `verse_identity_mismatch`. | Logged in |
| `verse8_preview` | Checkpoint → preflight → `bun run dev` spawn. `serverOnly: true`: gameserver build + `@agent8/deploy --preview` only (server.js always re-uploaded). A full preview uploads server.js only when its code, the target verse or the upload endpoint (`.env` `VITE_AGENT8_REMOTE_URL`) changed since that folder's last preview upload (decided right before the deploy step; recorded in the git dir; `preflight.serverUpload`). That endpoint must be a bare HTTPS address on `verse8.io` / its subdomains (no path; loopback is refused), and `.env`, `.agent8.lock` and `.deployed` must be regular files (not links): otherwise the preview stops as `preflight_failed` with `error: "invalid_input"` before the checkpoint, or right before the deploy step when install or build changed the files (`verse8_deploy` stops with `invalid_input` the same way). The preview deploy is given the verse and account the game client reads (`.env`, overridden by `.env.local` / `.env.development` / `.env.development.local` in Vite's order); when `.agent8.lock` disagrees, `verseMismatch` (also on a failed preflight) reports which file each value came from. | Logged in |
| `verse8_upload_asset` | Upload a local file (image / audio / video / 3D / font / small text) to the Verse8 CDN via `agent8-backend /api/upload-attachment`. Pass `filePath` + `cdnPath`; the host is expected to mirror the project's `src/assets.json` URL patterns and to register the returned URL back into that manifest. | Logged in |
| `verse8_assets` | The web editor's asset panel: `search` the Verse8 asset library (`GET /api/resources`, by category + keyword), `add` found items to `src/assets.json`, `upload` several files to `assets/<categoryPath>`, register them in `src/assets.json` and record the upload activity. Writes the web editor's entry shape and keeps existing entries. | Logged in |
| `verse8_upload_thumbnail` | Upload a verse cover image (png/jpg/gif/webp ≤4 MB) or preview video (mp4 ≤10 MiB) to `contents.verse8.io` via verse8.io `/api/upload`. | Logged in |
| `verse8_gameserver` | Read-only view of the game server, prod or preview: status (v1/v2, players, rooms), `$collection` data (paged, equality search), user / asset / global state, recent errors and live logs (v2). Uses the gateway's developer API (`/v1/verses/:verse/*`, owner only). | Logged in, verse owner |
| `verse8_deploy_status` | Read-only: the published commit and time (from the live playUrl), title / visibility / review status, latest release note, how local HEAD relates to the published commit, prod / preview game server state. | Logged in |
| `verse8_verse` | Creator-page operations without a rebuild: read the listing / your games / release notes / analytics (DAU, MAU, sessions, charts); edit title, texts, tags, cover, preview video, remix / mobile / orientation, visibility, and existing release notes; list, pin and delete comments. Changes preview first and run only with the preview's `planId`, refused if the arguments or the live values changed since; the current visibility is kept unless you change it, and widening it, like deleting a comment, also asks you in the host's own prompt ([below](#actions-you-confirm-yourself)). | Logged in, verse owner |
| `verse8_vxshop` | VX Shop items: seller status (with where to request seller access when not approved; still returned, with "publish it first", for a game that was never published) and item list (with purchase limits and each item's `saleState`: `on sale`, `scheduled`, `sale window closed`, `hidden`, `archived`, or `unknown` when a purchase date cannot be read; one item by `productId`, case-insensitive like the server), sales and revenue; create (hidden by default), edit, archive / restore an item, answer disputes — preview first, then the preview's `planId` to apply (refused if the item changed since); starting a sale or repricing an item on sale also asks you in the host's own prompt ([below](#actions-you-confirm-yourself)); edits keep the current purchase limits. Item images upload to the `vx-shop` category. | Logged in, verse owner, approved seller |
| `verse8_credits` | Read-only: credit balance (USD) and recent tool-usage charges with the amount actually billed (`GET /v1/credit/user`, `/v1/credit/user/events?eventType=toolUsage`), plus the web settings link where credits are bought. Proxied asset tools (the `image_*` / `*_generate` row below) that fail for lack of credits get the balance and that link appended; `verse8_assets` / `verse8_upload_asset` uploads do not. | Logged in |
| `verse8_deploy` | Publish: checkpoint → media upload → `bun run build --base ./` (+ gameserver build) → `@agent8/deploy --prod` → `POST /v1/verse/create` (first) or `/v1/verse/update/:id` (update). `dryRun: true` previews the mode + publish body. Publishes the game `.agent8.lock` names, else `.env`; when the two name different games it stops with `verse_identity_mismatch` until you say which one. A deploy that widens who can see the game (a first deploy unless Private, an update towards Public) also asks you in the host's own prompt ([below](#actions-you-confirm-yourself)). | Logged in |
| `image_*`, `music_generate`, `sfx_generate`, `spritesheet_*`, `skybox_*`, `claythis_3d_*`, `cinematic_*`, `crossramp_*`, `ui_theme_*` | Upstream asset-generation proxies. In a MapleStory Universe / Nine Chronicles jam project, each `*_generate` call first asks the jam's credit top-up (`POST /v1/msu/credit/topup` / `/v1/nine-chronicles/credit/topup`, as the web editor does per prompt); the server adds credit only at or below $5 and only for eligible accounts, and the result says so when it did. Every proxied tool also takes a local `projectDir` (same check as the other tools, not sent upstream — unless the upstream tool's own schema defines `projectDir`, in which case the value is the upstream's: it is forwarded as is and picks neither the call's token nor a jam check nor the call-log project; if the server's cwd token is refused while listing the tools, one more listing is sent with that folder's token to read the schema, and for an upstream-owned value its result is dropped without changing the shared tool cache) that picks the project for that check and for the account token (`VERSE8_ACCESS_TOKEN`, else that folder's `.verse8/token`, else the login token — the same rule as `verse8_credits`, so the balance shown is the account charged); without it the MCP server's cwd is used, so on a host whose server cwd is not the game folder (Claude Desktop, Cursor) a call without `projectDir` gets no jam top-up. | Logged in |

Resources: `verse8://skill/<name>/SKILL.md`.

### Actions you confirm yourself

On the web a person presses the button and reads the warning. Here an agent calls the tool, so what an action needs before it runs depends on what it does:

| Run condition | Actions | What it takes |
|---|---|---|
| Immediate | Reads, and changes to local files only | Nothing |
| Preview | Changes that can be undone and cost nothing | The `planId` of the action's own preview — it does not run without a preview, or if anything changed since |
| User confirmation | Changes that cost money, change what is public, affect other people, or are hard to undo | The `planId`, then your own answer in a prompt the host shows in the terminal |

Today the user-confirmation actions are:

- `verse8_vxshop` — starting a sale: a change that puts the item on sale. Whether an item is on sale is read from what you set — the on-sale flag, the archive flag and the purchase dates — so that is creating an item with the on-sale flag, turning the flag on, restoring it from the archive, removing or passing a future start date, and extending or removing an end date that has passed. A start date still ahead counts too, and the prompt then says `from <date>` instead of `from now on`. Stock is not part of it: the server lowers it on every purchase and brings it back on a refund or an expired reservation, so an item on sale with stock 0 is still on sale and asks like any other — and filling such an item from stock 0 is itself a sale start. Also: changing the price of an item that is on sale or scheduled. Purchase dates are accepted in one form only, `YYYY-MM-DD[THH:MM[:SS[.sss]]][Z or ±HH:MM]` (a space instead of `T` is fine); anything else — `2026-12 20:00`, `+2026-12-01 20:00`, `12/01/2026` — is refused as `invalid_input`, because the server could read it as another moment than this tool does. Written without a time zone (`2026-12-01T20:00:00`) they are UTC, as the server reads them — not your local time; the prompt marks such a date `UTC`, and a date that names its zone (`…+09:00`, `…Z`) is shown as written. An item that already holds a date in another form (set elsewhere) has an unknown sale state: any change that leaves it switched on asks, and the prompt says the date could not be read. A start date after the end date is a window that never opens, so such an item is not on sale and not scheduled. The per-user and per-period count limits are not part of this — changing them stays at preview unless the same edit also does one of the above — but when such an edit changes them, the prompt lists every limit that changes, in full. Every VX Shop prompt names the item, its price and all of its purchase limits — a limit that changes as `current → new`, one it keeps with its value — or says it has none.
- `verse8_verse` — an `update` that widens who can see the game: Private → Unlisted, Private → Public, Unlisted → Public. The prompt shows the game's title and `Visibility: current → new`. Narrowing the visibility stays at preview.
- `verse8_verse` — `comment_delete`: a deleted comment cannot be restored and counts against the commenter. The prompt shows the commenter and the comment's text.
- `verse8_deploy` — a deploy that widens who can see the game, by the same rule as the update above: a first deploy unless you pass `visibility: "Private"` (a first deploy is Public by default), and an update whose `visibility` moves towards Public. It has no `planId`: the `dryRun` says `runCondition: user_confirm` and shows the text, and the real run asks you before it commits, builds or uploads anything. An update that keeps the visibility is not asked.
- `verse8_git_tokens` — `revoke_all`: revokes every Git access token of the project at once, so every folder cloned with them, on any machine, stops being able to push or pull, and a revoked token cannot be restored. Any CI job or automation that uses one of these tokens stops too — and since the backend revokes every active token with repository read and write, that includes a token you made by hand. The prompt names the project and each token (name, created, expires). To keep working afterwards, clone the project again with `verse8_open_project` into another folder and carry over anything not pushed (`verse8_attach` on the old folder does not replace the revoked token in its origin URL).
- `verse8_upload_project` — uploading a local folder as a new project: the agent picks the folder, its files leave this machine, and the project cannot be removed from here. The prompt names the folder, the title, the number of files and their size, earlier uploads of the same folder and title, and whether the folder already is (or is inside) a Verse8 project. Right before the request goes out the run is claimed in `${XDG_CONFIG_HOME:-~/.config}/verse8/uploads.json`, so the same `planId` never creates a second project: a repeat returns the project it made, a call made while it is still sending gets `upload_in_flight`, and when the outcome is unknown (the connection dropped, the server failed after creating the project) it is refused, and a fresh preview says so and needs your confirmation again. After logging in again, preview again: a `planId` belongs to one login (earlier uploads of the folder are still shown). Sending a large folder can take minutes, longer than a short host tool timeout; keep it at 300 seconds or more (Claude Code's default is about 28 hours — only if you lowered `MCP_TOOL_TIMEOUT`, raise it to 300000 or more; Codex: 300 seconds by default from 0.141.0 on, or `tool_timeout_sec = 300` in the server's section; OpenCode 1.x: `timeout` 300000; OpenCode 2.x: leave `timeout` out), or call again with the same `planId` when the call times out. Without elicitation, use the web editor's project import (ZIP).

Left at preview on purpose: answering a buyer's dispute (`verse8_vxshop` `dispute`) sends the buyer a message — it moves no money and changes nothing public — pinning a comment (`comment_pin`) is undone by unpinning, and revoking one Git access token (`verse8_git_tokens` `revoke`) cuts off only the folders cloned with the token you picked from the list — and any CI job or automation that uses that token.

The prompt is an MCP elicitation. It is one line with the target, the price or the values that change, and whether it can be undone; the choices are `Cancel` (first) and `Run`. Your answer goes from the host straight to the MCP server, not through the agent. Only `Run` runs the action — declining, pressing Esc or anything else returns `user_cancelled` and changes nothing.

What you saw is what runs. After your `Run` the server reads the target again; if anything the prompt was written from has changed while it was open — a price edited on the web, purchase limits, the game's title or visibility, the comment's text — it stops with `plan_mismatch` and changes nothing. Time passing is judged by one rule: a run is held to the confirmation it actually got. Once you have chosen `Run`, a sale date that passes meanwhile (a start that arrives, an end that goes by) does not stop it — you were asked, and the values you were shown are unchanged. A change that ran without asking because it was preview-level is checked again after its upload: if a sale date passed and the same write would now start a sale, it stops and asks for a new preview. Values the server changes by itself are not held against you: a unit sold between the preview and the run does not stop a stop-selling, an archive or a repricing (the stock is compared only when your request changes the stock). If that second read fails for its own reason — the login was rejected, the API is down — the answer says so, not "preview again". When a request changes more than fits on the line, the target, the main values and the undo note stay and the prompt says how many other changes it leaves out (they are all in the preview). Control and invisible formatting characters in titles, item names and comments are removed from the prompt.

The same holds across the waits inside a run. A deploy builds and uploads for minutes; right before it publishes, an update reads the game again and publishes from that reading, so a title or visibility you changed on the web meanwhile is kept. If publishing would then make the game visible to more people in a way you did not confirm — you set it to Private during the build and the deploy was asked for Public — it stops without publishing and says so: the game files are uploaded by then, the game's record is untouched, and deploying again asks you properly. An edit that uploads a cover, video or item image reads the target once more after the upload for the same reason.

- **Hosts without elicitation.** A host that does not declare form elicitation when it connects cannot show the prompt: the action returns `confirm_unavailable`, changes nothing, and says where to do the same on the web: the game's own creator page, `https://create.verse8.io/creations/<verseId>` — the "VX Shop" tab for shop items, the "Visibility" select on the "General" tab for visibility (for a deploy: deploy without widening it, then widen it there). On the "VX Shop" tab a new item is made with "Add New Item", and an existing one is changed in its edit dialog — not with the on/off switch: the switch sends no purchase limits, and the server then removes the item's limits. An archived item has only Restore there (switch on "Include Archived"); Restore removes the limits the same way, so the restored item sells **without limits** until you set them again in its edit dialog. The edit dialog also saves the stock it read when it was opened, so units sold while it is open come back. If the limits or the stock must hold exactly, do it from a host that can show the confirmation prompt instead of on the web. A comment is deleted on the game's own page (`https://verse8.io/<verseId>`): open the comments and press the trash button next to the comment. Non-interactive runs (`claude -p`, the Agent SDK) cancel the prompt by themselves and get `user_cancelled`.
- **Hooks that answer for you.** If you configure your host to answer elicitations automatically — for example a Claude Code `Elicitation` hook that returns `accept` — the server receives the same answer as if you had chosen `Run` and cannot tell the two apart. Do not auto-accept prompts from this server unless you mean every such action to run unasked.
- **Timeouts.** The tool call waits for your answer for up to 10 minutes. If the host cancels the tool call first (a host whose tool timer keeps running while the prompt is open, with a timeout shorter than the time you take to answer), the prompt is withdrawn and an answer given afterwards is not used: nothing runs. Raise the host's tool timeout for this server if you need longer. Codex pauses its tool timer while the prompt is open (seen on 0.175.0), so with Codex — plugin or not — you have the server's full 10 minutes. A host that gives up on a call without sending the MCP cancellation cannot be detected.

---

## Troubleshooting

### `insufficient_credits`

`verse8_new_project_start` / `_confirm`, `verse8_upload_asset` or `verse8_assets` `upload` returns `insufficient_credits` (usually HTTP 402; for `verse8_assets` in `failed` for the file that hit it when other files uploaded — the batch stops there and lists the rest in `notAttempted`) when the signed-in account has no Verse8 credits left. Sign-in still works, so this is typically the first thing a new account hits.

- **New account** — credits are not granted at sign-up. Verify a phone number (SMS) on Verse8, then claim the one-time welcome credit.
- **Existing account** — recharge at <https://verse8.io/settings> (the web settings page of `VERSE8_WEB_URL` when that is set). `verse8_status` also returns this link as `creditRechargeUrl`, and `verse8_credits` shows the balance and what recent tool calls cost.

Then:

- From `verse8_new_project_start` or `verse8_upload_asset` — retry the same tool call. From `verse8_assets` `upload` — retry only the files in `failed` and `notAttempted` (each uploaded file is registered as soon as it is uploaded). Files in `uploaded` are on the CDN but not registered: add them to `src/assets.json` by their URL. A file reported `upload_status_unknown` may already be on the CDN, and sending it again can leave a second copy. If the call returned nothing (timed out), read `src/assets.json` first and look at the entries added by that call (their key `<name>_<ms>_<n>` carries the upload time) — an older entry with the same file name does not mean the new version was uploaded.
- From `verse8_new_project_confirm` — the GitLab project may already have been created before the error, and the error does not say which one. Any retry (calling `_confirm` again or starting over from `verse8_new_project_start`) creates another project, so an empty project may be left behind.

### MCP server restarted mid-flow

`verse8_new_project_confirm` returns `template_mismatch` when the MCP server restarted between `_start` and `_confirm` (config change, crash, reload). Re-run `verse8_new_project_start` to get a fresh `startCallId`, then call `_confirm` again. Rate-limit windows also reset across restarts.

---

## Working on this repo

### Install from source

Node 18.17 or later (CI uses Node 22):

```bash
git clone https://github.com/planetarium/verse8-mcp.git && cd verse8-mcp
npm ci
npm run build
npm run test:unit                   # npm test also runs the smoke suite, which needs GNU timeout
```

Point a host at your build with `node /path/to/verse8-mcp/dist/index.js` in place of `npx -y @verse8/mcp`. Local checks are listed in [AGENTS.md](./AGENTS.md#checks). CI ([ci.yml](./.github/workflows/ci.yml)) runs the build, `npm run test:unit` and the two gates. It does not run the smoke suite.

### Environment variables

Building, testing and releasing need none. The server reads its settings from the environment its host starts it with ([docs/environment.md](./docs/environment.md)); it does not load a `.env` file. `.env.example` lists the two optional IP-asset endpoints (see "IP asset pools" below).

The maintainer secret `AGENT8_SKILLS_SYNC_TOKEN` (used by the "Sync agent8-skills" workflow) is kept in 1Password, Verse8 vault, item `verse8-mcp/.env`. Members of that vault fetch it with `op inject -i .env.1password -o .env`. `.env` is git-ignored; never commit or paste the value.

### Releasing

A release publishes a new `@verse8/mcp` version to npm. There is no staging. In short:

1. Open a release PR from a `release/x.y.z` branch. It bumps the version everywhere it is pinned and adds a `CHANGELOG.md` entry.
2. Run the **Release to npm** workflow on that branch, first with `dry_run` as a rehearsal. The real run needs no approval click: the GitHub `npm` environment only limits it to `release/*`, and the confirmation is the one question the agent asks first. It publishes through npm Trusted Publishing, without a personal npm login, and only from `release/<version>`. Until the one-time setup is done, an npm owner publishes by hand.
3. Merge the release PR only once npm serves the new version, because the plugins on `main` pin it. Then run the **MCP Registry** workflow.
4. Start the published version in an empty folder and check that it reports the new version.

Publishing cannot be undone, and merging alone never publishes. The full procedure, which an agent follows when asked to "deploy" this repo, is in [AGENTS.md › Deploying](./AGENTS.md#deploying-배포-시키기). The details are in [docs/development.md › Releasing](./docs/development.md#releasing).

---

## More

- Environment variables → [docs/environment.md](./docs/environment.md)
- Skills system → [docs/skills.md](./docs/skills.md)
- Agent workflow discovery + architecture → [docs/architecture.md](./docs/architecture.md)
- Observability (audit log) → [docs/observability.md](./docs/observability.md)
- Security → [docs/security.md](./docs/security.md)
- Development / build / test / invariants → [docs/development.md](./docs/development.md)

---

## License

MIT

### IP asset pools

The `verse8_ip_assets` tool uses your Verse8 login to request pool-scoped
A2A access and saves inline files locally. Configure the token endpoint with
`VERSE8_TOKEN_EXCHANGE_URL` and the pool base URL with `VERSE8_A2A_BASE_URL`.
Set `VERSE8_A2A_VERSION=1.0` for the IP asset library. The default is `0.3` for existing routers.
See [IP asset integration](docs/ip-assets.md) for configuration and task continuation.
