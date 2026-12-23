# 환경 변수

| 변수 | 기본값 | 용도 |
|------|--------|------|
| `VERSE8_API_URL` | `https://v8-meme-api.verse8.io` | Auth / verify API base. `*.verse8.io` + loopback에 host-validated. |
| `VERSE8_AGENT8_BACKEND_URL` | `https://agent8-backend.verse8.io` | 프로젝트 생성 base (startcall / select-template / project-access-token). |
| `VERSE8_IMAGE_MCP_URL` | `https://mcp-image-svc.verse8.io/mcp` | 이미지 생성 MCP 엔드포인트. |
| `VERSE8_CREATE_URL` | `https://create.verse8.io` | preview 응답 `webEditor.url`의 웹 에디터 base. `verse8_open_project` also accepts editor URLs only on this host (another host → `environment_mismatch`). |
| `VERSE8_TOKEN_EXCHANGE_URL` | — | Full HTTPS endpoint that receives the Verse8 token for IP asset access. |
| `VERSE8_A2A_BASE_URL` | — | HTTPS base for IP asset pools. Receives the exchanged bearer token. |
| `VERSE8_A2A_VERSION` | `0.3` | Use `0.3` for the router or `1.0` for the [IP asset library](ip-assets.md). The library requires both URLs to share an origin. |
| `VERSE8_ACCESS_TOKEN` | _(미설정)_ | 설정 시 토큰 파일 대신 사용. It wins over both token files, so `verse8_login_complete` and `verse8_logout` cannot replace or clear it — remove it from the MCP server's env settings and restart the server. |
| `VERSE8_WEB_URL` | `https://verse8.io` | `verse8_upload_thumbnail` / `verse8_deploy`가 커버 이미지·영상을 올리는 verse8.io 웹 앱 base (`/api/upload`). Credit links (`/settings`) in `insufficient_credits` hints, `verse8_status` `creditRechargeUrl` and `verse8_credits` use the same base. `verse8_deploy` and `verse8_verse` `update` read the listing's theme colors from `/api/analyze-image` there (no token is sent) when the cover changes with no video, or a video is added (or, in `verse8_verse` `update`, removed with `clearVideo`). They use the new cover, or else the current cover. A hosted cover is downloaded only from the content CDN `https://contents.verse8.net` (a `contents.verse8.io` URL, its legacy name that redirects there, is rewritten to it first) or the generated-asset host `https://agent8-games.verse8.io` (where `image_asset_generate` and `verse8_upload_asset` results live); no redirect is followed; a cover anywhere else gets no new theme colors, with a warning. `.verse8.io`·loopback만 허용. |
| `VERSE8_GAMESERVER_URL` | `https://gs-gateway.verse8.io` | `verse8_gameserver`가 읽는 게임 서버 게이트웨이 base (`/v1/verses/:verse/*`). 토큰이 가므로 https `*.verse8.io`·loopback만 허용. |
| `VERSE8_GAMESERVER_BUILD_PIN` | _(미설정)_ | `verse8_preview` preflight와 `verse8_deploy`가 `npx`로 실행하는 `@agent8/gameserver-node`의 버전 오버라이드 (`pkg=ver,pkg=ver` 포맷, 예: `gameserver-node=1.2.3`). `package.json :: verse8.gameserverPin`보다 우선. `deploy=…` 항목은 무시됨: 로그인 토큰을 받는 `@agent8/deploy`는 verse8-mcp의 의존성으로 정확한 버전 하나에 고정되어 verse8-mcp 설치 위치에서 실행됨 (INV-20). |
| `VERSE8_CHECKPOINT_REQUIRE_FILES` | _(미설정)_ | `1`이면 `verse8_checkpoint` / `verse8_preview` / `verse8_deploy`가 `files` 없이 불렸을 때 `git add -A`를 하지 않고 `files_required`와 바뀐 파일 목록(`changedFiles`)을 돌려줍니다. 여러 세션이 한 폴더에서 일할 때 다른 세션의 작업이 섞여 커밋되지 않게 합니다. 호출의 `stageAll`이 이 값보다 우선합니다. |
| `VERSE8_AUDIT_LOG_PATH` | `${XDG_STATE_HOME:-~/.local/state}/verse8/mcp.log` | JSONL 감사 로그 위치. 1 MB에서 회전 (`.1` 하나만 보관). 모드 `0600`. |
| `VERSE8_PROXY_REQUEST_TIMEOUT_MS` | `120000` (120초) | 업스트림 MCP 프록시 요청의 최소 타임아웃 (ms). 모든 서비스의 타임아웃이 이 값 이하로 내려가지 않도록 보장합니다. |
| `XDG_CONFIG_HOME` | `~/.config` | 토큰 파일 부모 디렉터리 (`verse8/token`, 모드 `0600`). Also holds the upload record of `verse8_upload_project` (`verse8/uploads.json`, mode `0600`, with its lock file `uploads.json.lock`); an upload stops with nothing sent when the record cannot be read or written. |
| `XDG_STATE_HOME` | `~/.local/state` | 감사 로그 부모 디렉터리 (`VERSE8_AUDIT_LOG_PATH` 참조). |

Each URL override is checked against its service’s host allowlist. The IP asset endpoints accept HTTPS on `verse8.io`, its subdomains, loopback, or exactly `vicoop-router.fly.dev`. Both must be configured. An invalid or missing value stops the request before token exchange.

One URL is not a server variable but a line in the game project's `.env`: `VITE_AGENT8_REMOTE_URL`, the upload endpoint `@agent8/deploy` uses instead of its default. `verse8_preview` and `verse8_deploy` hand that CLI the login token, so they accept the value only when it is HTTPS on `verse8.io` or its subdomains, written as the bare address (`https://host`, a port if needed; no path, query, fragment or user name); anything else stops the call with `invalid_input` before the deploy step. `.env` itself has to be a regular file, not a link (INV-21). Loopback (`localhost`, `127.0.0.1`, `::1`) is refused here, unlike for the server variables above: the preview starts the project's own dev server on a loopback port, which could then receive the token.

## 토큰 우선순위

1. env `VERSE8_ACCESS_TOKEN`
2. `<cwd>/.verse8/token` — read only when it is a regular file that git does not track. A link (the file or the `.verse8` folder) or a tracked file is skipped, and so is a file that could not be checked — git failing for any reason other than "this folder is not in a repository", git missing, or the file being unreadable ([INV-16](./security.md#invariants)).
3. `${XDG_CONFIG_HOME:-~/.config}/verse8/token` — written by `verse8_login_complete`.

`verse8_status` reports which one is in use as `tokenSource` (`env` / `project` / `config`, plus the file path), and a skipped project file as `projectTokenRefused` with a `reason` (`symlink`, `not_a_file`, `unreadable`, `git_tracked`, `git_unavailable`, `git_check_failed`). When the server rejects the token (HTTP 401 from the verify call), `verse8_status` answers `token_invalid` and the hint names the source: logging in again only rewrites the third one, so a stale `VERSE8_ACCESS_TOKEN` or project token has to be cleared first. Any other failure of the verify call is `auth_check_unavailable`: the token was not rejected and nothing should be deleted. That covers a 5xx, an unreachable API, and a 403 — the verify endpoint answers 403 for a restricted account, and a proxy in front of it may too; the hint then carries the server's message.

A project token file is kept out of git: `verse8_attach` lists `/token` in `.verse8/.gitignore` (anchored, so only `.verse8/token` itself), `verse8_checkpoint` never commits `.verse8/token`, and the pre-commit hook rejects a commit that adds it.

`verse8_logout` deletes the config-folder token file and the project token file of one project folder — `projectDir`, default the MCP server's working folder (never a skipped project file). It answers `logout_incomplete` while `VERSE8_ACCESS_TOKEN` still supplies a token, when a token file could not be deleted, when a project token file was skipped only because it could not be checked, or when another project folder whose token file this server has used still has it (call it again with that `projectDir`). Verse8 has no token revocation API: a deleted token stays valid on the server until it expires.
