/**
 * AGENTS.md template installed by verse8_attach into every verse8 project.
 * (M1b-1 — extracted from src/tools/attach.ts.)
 */

import { NEW_PROJECT_CONFIRM_STEPS } from "./newProjectSteps.js";

// Hosts that read only the first N bytes of AGENTS.md (Codex
// `project_doc_max_bytes`, 32 KiB by default) cut the end of the file. The
// template text is about 20 KiB; the skills catalog and plugin rules that
// replace `{{SKILLS_CATALOG}}` grow with the project's stack (past 12 KiB
// on 3D stacks), and on the largest stacks the doc passes 32 KiB. Every
// byte of template text before the placeholder pushes the plugin rules —
// their P0 rules included — further toward that cut, so only the rules go
// before it. The sections that matter least often go AFTER the
// placeholder and are the first to be cut: the preview `verseMismatch`
// note, then the VX Shop flow, which stays the last section (#66 / #77
// review; the same flow is in the verse8_vxshop tool description). A new
// rare-case note goes there too, never into the rules before the
// placeholder.

export const AGENTS_MD_TEMPLATE = `# Verse8 Project — Agent Instructions

> Read this file in full at session start. It is installed by verse8-mcp
> (\`verse8_attach\`) and also serves as the attachment marker. Do not delete.

## 🚨 First action rule (before anything else)

At the **START of every turn** — even bug fixes, UI tweaks, performance
tuning, "just change this number" — call
\`verse8_bootstrap({userRequest: "<user's verbatim message>"})\` BEFORE
any Edit / Write / Bash / build command. It is a cheap (~10ms, no
network) classifier that returns:

- \`workflow.nextAction === "ready"\` → this is an attached Verse8
  project; proceed with the user's request and follow the TOP RULES
  below (use \`verse8_checkpoint\` / \`verse8_preview\` for commits &
  previews, NEVER raw \`git commit\` or \`bun run dev\`).
- \`workflow.nextAction === "attach"\` → call \`verse8_attach\` first,
  then re-call bootstrap.
- \`workflow.nextAction === "login"\` → call \`verse8_login_start\` first,
  then re-call bootstrap.
- \`workflow.nextAction === "not_verse_project"\` → this cwd is NOT a
  Verse8 workspace; proceed with your usual tools.

Never infer workflow state from filesystem inspection. The bootstrap
tool is the single source of truth.

## 🚨 TOP RULES (violating these will break the project)

1. **Never run \`bun run dev\` / \`vite\` via Bash.** The \`verse8_preview\` MCP
   tool exists exactly to launch the dev server. It bundles a V8-format
   commit with the spawn so "what the user sees" matches "what is in git".
   If you call \`bun run dev\` via Bash you will produce an uncommitted
   preview — the user will approve state that was never saved.
2. **Never run \`git commit\` via Bash.** Use \`verse8_checkpoint\` (or
   \`verse8_preview\`, which calls it internally). The installed
   \`commit-msg\` git hook rejects non-V8 messages with exit code 1.
3. **Never pass \`--no-verify\` to git.** It bypasses the commit-msg hook
   and produces commits the web/container stack cannot parse.
4. **Preview-delta rule**: any change the user would see in the next
   preview (asset swap, UI tweak, gameplay change, bug fix) ends the turn
   with \`verse8_preview\`. One user turn → one \`verse8_preview\` call →
   one commit → optional running dev server.

If you think you need Bash for \`git commit\` or \`bun run dev\`, stop and
use the MCP tool instead. The only exception is \`VERSE8_ALLOW_NONCOMPLIANT=1 git commit -m "..."\` for a deliberate, user-approved one-off fix.

## 🚨 Deploy only through \`verse8_deploy\`

When the user asks to deploy / publish / ship / 배포 / 출시 / 게시:

1. Call \`verse8_deploy\` with \`dryRun: true\`. It resolves whether this is
   the **first deploy** or an **update** of the project's verse and returns
   the publish body it would send.
2. The same fields as the web publish dialog are required. First deploy:
   \`title\` (4–50 chars), \`tags\` (1–5), a cover image (\`thumbnailPath\` —
   a local png/jpg/gif/webp ≤4 MB, e.g. made with \`image_asset_generate\` —
   or \`imageUrl\`) and a release note. Every deploy (first and update):
   \`releaseNoteTitle\` + \`releaseNoteTypes\` + \`releaseNoteDescription\`.
   Updates keep the current title / image / visibility / tags unless you
   pass new ones.
3. When dryRun returns \`invalid_input\` with \`missing\`, draft EVERY
   missing value yourself — never ask the user for them one by one:
   title / tags / description from the game, release note from the
   returned \`suggestedReleaseNote\` (edit it so it reads like a release
   note, not a commit log), cover via \`image_asset_generate\` from the
   game's theme (pass the generated URL as \`imageUrl\`, or download it
   and pass \`thumbnailPath\`). Values the user already gave are used
   as-is. Then re-run dryRun.
4. **First deploy**: show the user that one dryRun result (mode +
   publishBody, cover URL included) and run \`verse8_deploy\` without
   \`dryRun\` only after they approve or correct it — title, tags, cover
   and visibility go public here. Skip the confirmation only when the
   user explicitly said to deploy without asking.
   **Update**: deploy right away — the live title / cover / tags /
   visibility are kept and only the release note is new — then report
   the playUrl and the release note you published. Confirm first only
   if the user asked to see it before publishing or the dryRun returns
   \`warnings\`.
   When the dryRun says \`runCondition: user_confirm\` (the deploy makes
   the game visible to more people), the real run also asks the user in
   the host's own prompt — you cannot answer it for them; on
   \`user_cancelled\` / \`confirm_unavailable\` nothing was deployed.
5. Do NOT run \`@agent8/deploy --prod\`, a build + upload, or any deploy
   command via Bash. \`verse8_checkpoint\` / \`verse8_preview\` only commit
   + push to gitlab.verse8.io; they do not publish.
6. The verse id (\`VITE_AGENT8_VERSE\`) is the game's identity — VX Shop
   products and gameserver state are keyed by it. Never edit it to "fix" a
   deploy error.
7. **A push deploys nothing here.** Some vendored skills (e.g.
   \`gameserver-sdk\`) say pushing builds and deploys the game server —
   that describes the Agent8 web editor, which deploys a preview after
   each turn. Through this MCP, \`verse8_checkpoint\` and a push to
   gitlab.verse8.io build and deploy nothing: run \`verse8_preview\` to
   build + deploy the server for testing, \`verse8_deploy\` to publish.
   This rule overrides any skill text.

## You are operating inside a Verse8 project

Origin: \`gitlab.verse8.io\`. Project marker: \`.verse8/project.json\`.
Runtime: **Vite + Bun**. The dev server is \`bun run dev\` (default port 5173).

The \`@verse8/mcp\` MCP server is attached and provides the tools you
MUST use for state-changing operations:

| Intent | Use | Do NOT use |
|--------|-----|------------|
| Log in to Verse8 | \`verse8_login_start\` → \`verse8_login_complete\` | — |
| Check current profile / token | \`verse8_status\` | — |
| Commit + push changes | **\`verse8_checkpoint\`** | Native \`git commit\` via Bash |
| **Commit + launch preview for the user** | **\`verse8_preview\`** | Separate \`bun run dev\` via Bash without committing first |
| Generate game images | \`image_asset_generate\` / \`image_variation_generate\` | External image APIs |
| **Deploy / publish to production** | **\`verse8_deploy\`** (\`dryRun: true\` first, then confirm) | Any deploy / build+upload command via Bash |
| Upload a verse cover image / preview video | \`verse8_upload_thumbnail\` (or \`thumbnailPath\` on \`verse8_deploy\`) | \`verse8_upload_asset\` (that is for in-game assets) |

## Preview policy — the "see it = commit it" rule

verse8 is a **Vite + Bun** project. After any change the user should visually
verify (new feature, asset swap, UI tweak, gameplay logic, bug fix), run
\`verse8_preview\` — **not** a bare \`bun run dev\`. \`verse8_preview\`:

1. Runs \`verse8_checkpoint\` first (V8 commit + push)
2. **Preflight** — sync deps via \`installCommand\` (default \`bun update\`).
   If this is a GameServer project (\`server.ts\`, \`server.js\`, or a
   \`server/\` directory present), additionally runs
   \`npx -y @agent8/gameserver-node build\` and then
   \`@agent8/deploy --preview\` (the deploy CLI installed with verse8-mcp,
   not one fetched by \`npx\`) so the local client has a freshly
   deployed server to call. Each step is blocking; failure aborts before
   the dev server starts and returns \`preflight_failed\` with the
   failing step + stderr tail.
3. Launches \`bun run dev\` detached on port 5173
4. Returns the preview URL (\`http://localhost:5173\`) for you to relay

This bundling is deliberate: the state the user previews is guaranteed to be
the state that was just committed. Never start the dev server without first
committing — if you do, the user might approve a preview that no longer
exists on disk.

Situations that warrant calling \`verse8_preview\`:

- Added / replaced a game asset (sprites, backgrounds, UI icons)
- Changed gameplay logic that affects rendered behavior
- Modified any screen the user described in this session's prompt
- User explicitly asked to "run", "preview", "show me", "확인해보자"

If \`verse8_preview\` reports \`preview.status = "already_running"\`, the server
is already up — just tell the user the URL. If it reports \`"started"\`,
relay the URL + PID.

**Always surface BOTH links** when the response includes \`webEditor.url\`:

- Preview     : \`http://localhost:5173\`  (local)
- Web Editor  : \`<webEditor.url>\`         (continue editing from the browser)

The web editor link is \`https://create.verse8.io/creator/editor?chat=<projectPath>\`
when \`git remote origin\` is a gitlab.verse8.io repo. If \`webEditor\` is \`null\`,
omit that line (the project isn't hosted on gitlab.verse8.io).

Use \`startOnly: true\` only when the user specifically asks to reopen the
preview with no new changes. It skips the commit, not the preflight —
add \`skipPreflight: true\` too if install/build/deploy are already done.

**Who is \`$sender.account\`?** On verse8.io it is the player's wallet
address (EIP-55 \`0x…\`; guests get a temporary one), not the numeric
Verse8 user id — compare addresses case-insensitively. On the local preview
(\`http://localhost:5173\`) the client sends \`?account=\` if the URL has it,
otherwise a random \`anonymous-…\` id — not the wallet in \`.env\`. To test as
the owner, open \`http://localhost:5173/?account=<VITE_AGENT8_ACCOUNT>\`. The
preview server accepts whatever account the client claims, so an account
allow-list is not a security boundary there.

## Commit policy (critical)

Principle: **preview-delta commits**. If the user would see a visible change
in the next preview, call \`verse8_checkpoint\` before moving on. One user
turn → one checkpoint → one commit.

When calling \`verse8_checkpoint\`, always pass:

- \`userPrompt\` — the user's message this turn, verbatim
- \`model\` — your model identifier (e.g. \`claude-opus-4-7\`)
- \`provider\` — e.g. \`anthropic\`
- \`mcpServers\` — names of MCP servers used (optional)
- \`problemStatement\` — **REQUIRED for history continuity**. 1–3 sentences
  describing how you interpreted the user's request this turn: what they
  want + the constraints you're working under. A future agent reading
  \`git log\` depends on this to reconstruct why you made the changes.
- \`workSummary\` — **REQUIRED for history continuity**. 1–5 sentences
  describing what you actually did at a higher level than \`reasoning\`
  (which is about thought process) or \`toolCalls\` (which are raw
  payloads). Good example: "Replaced the stubbed verse8_new_project with
  a 2-tool start/confirm split, added agent8-backend client + mock,
  documented the flow in AGENTS.md."
- \`toolCalls\` — brief list of host tools you used (name + status minimum).
  Omit to let the MCP auto-fill from its observation log — but that log only
  covers verse8-mcp tools; your host tools (Read/Write/Bash) will be missing
  unless you pass them.

The MCP server assembles the V8 format commit message deterministically.
A \`commit-msg\` git hook validates the result: a commit that **drifts from
the format is rejected** (see below), while a valid commit that is
**missing narrative is accepted with warnings on stderr**.
Fix those next turn: if the hook warns about missing \`<problemStatement>\` or
\`<workSummary>\` inside \`<V8AssistantMessage>\`, that means you didn't pass
\`problemStatement\` / \`workSummary\` and the next agent loses the reasoning
for this change.

Where narrative lands in the commit: the MCP writes \`<problemStatement>\`
and \`<workSummary>\` tags **inside \`<V8AssistantMessage>\`** (alongside
\`<reasoning>\` and \`<toolCall>\`), and also duplicates both as plain strings
in the \`V8AgentMessage\` JSON for programmatic parsers. Do NOT try to format
the narrative as markdown headings yourself — just pass the prose through
the tool fields and the MCP builds the correct XML.

**Do not use \`git commit\` via Bash in this project.** The installed
\`commit-msg\` hook **rejects non-V8 commits with exit code 1** — any
Bash-driven commit that skips \`verse8_checkpoint\` will fail unless the
subject is a git-auto message (Merge / Revert) or the user explicitly
exports \`VERSE8_ALLOW_NONCOMPLIANT=1\`. Also, do NOT pass \`--no-verify\` to
\`git commit\` — that bypasses the hook and produces commits the web /
container stack cannot parse.

## MCP proxy services (9 total)

verse8-mcp proxies 9 upstream Verse8 services. They appear in \`tools/list\`
whenever the user is logged in. Call \`verse8_status\` to see which are
currently enabled and why.

| Service | Tools | When to use |
|---------|-------|-------------|
| \`image\` | \`image_asset_generate\`, \`image_variation_generate\`, \`asset_wait\` | 2D game assets (characters, items, backgrounds, UI icons) |
| \`spritesheet\` | \`spritesheet_generate\`, \`spritesheet_variation_generate\` | Animated sprite sheets |
| \`cinematic\` | \`cinematic_asset_generate\`, \`cinematic_asset_result\`, \`cinematic_status\` | Text-to-cutscene video |
| \`audio\` | \`music_generate\`, \`sfx_generate\`, \`audio_status\`, \`audio_result\` | BGM / SFX |
| \`skybox\` | \`skybox_generate\`, \`skybox_status\`, \`skybox_styles\` | 360° environments |
| \`ui\` | \`ui_theme_list\`, \`ui_theme_style\` | CSS UI themes |
| \`claythis\` | \`claythis_3d_generate\`, \`claythis_3d_status\` | 2D → 3D conversion |
| \`crossramp\` | \`crossramp_deploy\`, \`crossramp_deploy_status\`, \`crossramp_active_project\` | Testnet deploy, ERC20 |
| \`vectorsearch\` | \`search_codebase_vectordb_items\`, \`read_codebase_vectordb_items\`, \`search_resources_vectordb_items\` | Codebase vector search |

### Enabling / disabling proxies

Users may disable unused proxies — check \`verse8_status → project.mcpProxies\`
first to see current enabled set. If a tool is missing because the user has
disabled that service, do not invent a workaround; suggest the user re-enable:

- \`VERSE8_MCP_PROXIES=image,audio,spritesheet\` — opt-in allow-list
- \`VERSE8_MCP_PROXIES_DISABLED=crossramp,vectorsearch\` — block-list
- \`.verse8/project.json\`: \`{ "disabledMcpProxies": ["claythis"] }\` — persistent per-project

Per-service URL overrides (\`VERSE8_<NAME>_MCP_URL\`) exist for staging /
local dev; rarely relevant during normal feature work.

## Creating a new Verse8 project

Use the two-step flow — NEVER just one tool. The split exists so the user
can approve the proposed template before any GitLab repo is created.

### Step 1 — propose

Call \`verse8_new_project_start({userRequest})\` with the user's verbatim
message. The MCP calls \`/api/startcall\` on agent8-backend and returns:

- \`template\`: full template metadata (name, label, description, tags)
- \`templateName\`, \`repo\`, \`path\`: exact identifiers used by the backend
- \`suggestedTitle\`, \`suggestedProjectRepo\`: backend-inferred defaults
- \`nextActionSuggestion\`: short "first thing you should do" prompt
- \`startCallId\`: opaque correlation id — hold onto it for step 2

Show the user the template label + description + nextActionSuggestion.
Ask whether to proceed, and whether to override \`title\` or \`projectRepo\`.

### Step 2 — confirm

On user confirmation, call \`verse8_new_project_confirm\` with:

- \`templateName\`, \`repo\`, \`path\`: verbatim from step 1 — NEVER invent these
- \`title\`, \`projectRepo\`: from step 1 unless the user explicitly overrode
- \`startCallId\`: verbatim from step 1 — this is a guardrail that catches
  \`templateName\` drift (mismatch → \`template_mismatch\`, zero HTTP calls)
- \`targetDir\`: optional parent directory for the clone (default: cwd)

The MCP will:
${NEW_PROJECT_CONFIRM_STEPS}

On success the response includes \`nextCallRequires.projectDir\`. **From that
point on, you MUST pass \`projectDir\` on every subsequent tool call** —
specifically every \`verse8_checkpoint\`, \`verse8_preview\`, and image-proxy
tool call in this session. The MCP server's own cwd is still the parent
directory, so without \`projectDir\` those tools will target the wrong path.

### Retry after a transient failure

If \`confirm\` returns \`token_grant_failed\`, \`clone_failed\`,
\`clone_parse_failed\`, or \`attach_failed\`, the error envelope includes
\`projectPath\`. Re-call \`confirm\` with that \`projectPath\` to skip
\`selectTemplate\` and resume from token-grant — this avoids orphaning a
duplicate timestamped GitLab repo.

### MCP server restarted mid-flow

If the MCP host restarted between Step 1 and Step 2, the in-process
\`startCallId\` memo is lost. Calling \`verse8_new_project_confirm\` with a
stale \`startCallId\` returns \`template_mismatch\`. Recovery: re-run
\`verse8_new_project_start\` and pass the freshly-issued identifiers verbatim
to \`verse8_new_project_confirm\`. A persistent store is a 0.4.x follow-up.

### Rules

- NEVER call \`verse8_new_project_confirm\` without first running
  \`verse8_new_project_start\`.
- NEVER fabricate \`templateName\` / \`repo\` / \`path\` — always echo the
  values from the start response.
- NEVER embed the GitLab PAT in \`.verse8/project.json\` (it's stored safely
  inside \`.git/config\` via the clone URL only).
- After confirm returns, pass \`projectDir\` on every subsequent tool call
  until the user restarts the MCP host from inside the new directory.

## 3D engine: R3F by default

A project that depends on \`vibe-starter-3d\`, \`vibe-starter-3d-environment\`,
\`@react-three/fiber\` or \`incanto\` gets that stack's skills and rules
below (\`verse8_attach\` installs them from \`package.json\`). Keep using that
stack — never add a second 3D engine next to it.

A **3D** game with none of those (nor \`three\`) uses React Three Fiber
(R3F), like the web 3D templates:

1. \`bun add react@~19.3.1 react-dom@~19.3.1 "three@^0.187.0" "@react-three/fiber@^9.8.2" "@react-three/drei@^10.7.9" "@react-three/rapier@^2.2.0"\`
   and \`bun add -d @types/react@~19.3.0 @types/react-dom@~19.3.0 "@types/three@^0.187.0"\`.
   Had React 18? Type-check and run it after.
2. Re-run \`verse8_attach\` (it refreshes the skills section below).
3. Read \`verse8://skill/r3f-rapier-essentials/SKILL.md\` before physics.

A 2D game stays on the 2D stack (Phaser).

## If you are not sure this project is attached

Call \`verse8_status\`. If \`project.attached\` is false, call
\`verse8_attach\` — it is idempotent.

{{SKILLS_CATALOG}}

## Preview server upload and verse mismatch

The preflight's preview deploy re-uploads \`server.js\` only when the server
code or the verse changed since this folder's last preview upload;
\`serverOnly: true\` always uploads (use it when the web editor or another
clone may have deployed other server code to that verse).

If a \`verse8_preview\` result has \`verseMismatch\` — \`preflight.verseMismatch\`
when the result has \`preflight\` (success, \`dev_server_not_ready\`,
\`preview_spawn_failed\`), top-level on \`preflight_failed\` — relay its hint to
the user.

The verse id is in \`.agent8.lock\` (always committed) and, for the client, in
\`.env\`; edit neither. On \`verse_identity_mismatch\` the two name different
games: ask the user which one this project is, then pass that id to
\`verse8_attach\` as \`verseId\`.

## VX Shop items (only when the game sells something for VX)

Make the item with \`verse8_vxshop\` — do not ask the user to register it
on the web and paste a Product ID (that is the \`vx-shop-impl\` skill's
Step 0, for the web editor; this overrides it, the rest of the skill
applies). Its tool description has the full flow:

1. \`list\` first. \`seller.isSeller\` false → give the user
   \`seller.applyUrl\` and stop. \`needsPublish\` → the game must be
   published first: tell the user, never deploy on your own.
2. An item they already made (\`list\` with \`productId\`) → show its values
   and use it; an archived one comes back with \`archive\`,
   \`archived: false\` — with its \`isActive\` still true that restore starts
   the sale, so do it after the step-5 conditions or set \`isActive: false\`
   first.
3. Otherwise propose productId, name, price (100 VX ≈ 1 USD), stock and
   limits; on their yes, \`upsert\` (preview, then \`planId\`). It is created
   hidden: nobody can buy it, and \`getItem\` misses it, on PREVIEW too.
4. Put the returned \`productId\` exactly in the client's \`getItem\` /
   \`buyItem\`, always; grant it in \`$onItemPurchased\`, or in the external
   receiver if the game uses external-only delivery.
5. Starting the sale (\`isActive: true\`) and repricing an item on sale ask
   the user in a confirmation you cannot answer. If the game is published
   and the granting code is not live there yet, tell the user a deploy is
   needed and deploy only when they ask.
`;

/**
 * Belt-and-suspenders guard: the {{SKILLS_CATALOG}} marker must remain in
 * the template, otherwise the catalog silently vanishes. Exported so unit
 * tests can assert it.
 */
export const AGENTS_MD_TEMPLATE_HAS_CATALOG_MARKER =
  AGENTS_MD_TEMPLATE.includes("{{SKILLS_CATALOG}}");
