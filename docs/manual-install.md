# 수동 설치 (Manual Install)

CLI 헬퍼가 없거나 직접 설정 파일을 편집하고 싶을 때. 모든 MCP 호환 호스트는 동일한 JSON 서버 설정 스키마를 공유합니다:

```json
{
  "mcpServers": {
    "verse8": {
      "command": "npx",
      "args": ["-y", "@verse8/mcp"]
    }
  }
}
```

환경 변수가 필요할 때만 추가:

```json
{
  "mcpServers": {
    "verse8": {
      "command": "npx",
      "args": ["-y", "@verse8/mcp"],
      "env": {
        "VERSE8_API_URL": "https://v8-meme-api.verse8.io"
      }
    }
  }
}
```

## 기본 타임아웃 (120초)

@verse8/mcp는 프록시 요청 타임아웃을 **기본 120초(120,000ms)**로 적용합니다.
필요 시 `VERSE8_PROXY_REQUEST_TIMEOUT_MS` 환경변수로 덮어쓸 수 있습니다.
대부분의 경우 추가 구성 없이 그대로 사용하면 됩니다.

Some services wait longer than that: asset generation (spritesheets, cinematics, audio, 3D conversion) waits up to 180 seconds, and `verse8_upload_project` sending a large folder can take minutes. The host's own per-tool-call timeout has to be at least **300 seconds**, the value the Codex plugin uses. Claude Code (about 28 hours), Codex (300 seconds from 0.141.0 on) and OpenCode 2.x (12 hours) already allow that by default; OpenCode 1.x needs `timeout` set (see below). A shorter one (120 seconds, say) can cut off asset generation and large uploads. If a `verse8_deploy` call times out or is cancelled on any host, the game may still be published: check with `verse8_deploy_status` before deploying again. Do not deploy again right away even if it still shows the previous commit — the cancelled call may still be running.

### Claude Code

```bash
claude mcp add verse8 -- npx -y @verse8/mcp
```

Claude Code reads the per-tool-call timeout from `MCP_TOOL_TIMEOUT`, in milliseconds, when `claude` starts (`MCP_TIMEOUT` is the server *startup* timeout, not the tool-call one). Its default is 100000000 ms, about 28 hours ([Claude Code environment variables](https://code.claude.com/docs/en/env-vars)), so leave it unset. Setting it applies to every MCP server and lowers that limit: `MCP_TOOL_TIMEOUT=300000` would cut a long `verse8_deploy` off at 5 minutes. Only if you already lowered it, raise it back to at least 300000 (300 s); a shorter one can cut off asset generation (up to 180 s) and `verse8_upload_project` sending a large folder. A `timeout` field (milliseconds) in the server's `.mcp.json` entry overrides `MCP_TOOL_TIMEOUT` for that server only ([Claude Code MCP docs](https://code.claude.com/docs/en/mcp)), so the same rule applies to it: leave it out, or make it at least 300000.

### Codex

The Codex plugin (`codex plugin marketplace add planetarium/verse8-mcp`, then `codex plugin add verse8@verse8-plugins`; Codex 0.141.0 or later) declares `tool_timeout_sec = 300` for its `verse8` server, so nothing needs editing: `codex mcp get verse8 --json` shows `"tool_timeout_sec": 300.0` once it is installed (checked with Codex 0.175.0). Per-plugin settings in `config.toml` (`[plugins."verse8@verse8-plugins".mcp_servers.verse8]`) can turn the server or its tools on and off but have no timeout key, and the plugin cannot carry `env` (such as `VERSE8_ACCESS_TOKEN`). For a different timeout or your own `env`, keep or add the server yourself as below — a `[mcp_servers.verse8]` section in `config.toml` takes the place of the plugin's server, version pin included.

Moving from a hand-added server to the plugin: run `codex mcp remove verse8` first, or the old entry keeps winning. It also deletes that entry's own settings (`env`, `disabled_tools`, tool approvals); if you rely on them, stay with the hand-added server.

Without the plugin, `~/.codex/config.toml`:

```toml
[mcp_servers.verse8]
command = "npx"
args = ["-y", "@verse8/mcp"]
tool_timeout_sec = 300
```

> `tool_timeout_sec` defaults to 300 seconds from Codex 0.141.0 on and is shorter in older
> versions (120 seconds in 0.140.0). Set it to 300 anyway, the plugin's value, so the limit
> does not depend on the Codex version; a shorter one can cut off asset generation (up to 180 s)
> and `verse8_upload_project` sending a large folder.
### OpenCode

`opencode.json` in the project root, or `~/.config/opencode/opencode.json` for every project (the example is for OpenCode 1.x; on 2.x drop the `timeout` line):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "verse8": {
      "type": "local",
      "command": ["npx", "-y", "@verse8/mcp"],
      "timeout": 300000
    }
  }
}
```

> **OpenCode 1.x:** `timeout` defaults to 5000 ms. Set it to 300000 (300 s), the same as the
> Codex plugin; a shorter one can cut off asset generation (up to 180 s) and
> `verse8_upload_project` sending a large folder.
>
> **OpenCode 2.x:** leave `timeout` out. A tool call may run for 12 hours by default, and 2.x
> turns a number `timeout` from a 1.x config into the limit for every phase, tool calls included
> ([`migrateMcpTimeout`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/v1/config/migrate.ts#L76-L90)) —
> `300000` would cut a long `verse8_deploy` off at 5 minutes.

### Cursor

`<프로젝트>/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "verse8": {
      "command": "npx",
      "args": ["-y", "@verse8/mcp"]
    }
  }
}
```

## 호스트별 설정 파일 위치

| 호스트 | CLI 헬퍼 | 설정 파일 |
|--------|---------|----------|
| Claude Code | `claude mcp add verse8 -- npx -y @verse8/mcp` | `~/.claude.json` (사용자) 또는 `.mcp.json` (프로젝트) |
| Claude Desktop | — | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) · `%APPDATA%\Claude\claude_desktop_config.json` (Windows); 편집 후 앱 재시작 |
| Codex | `codex mcp add verse8 -- npx -y @verse8/mcp` (or the plugin: `codex plugin add verse8@verse8-plugins` after `codex plugin marketplace add planetarium/verse8-mcp`) | `~/.codex/config.toml` (`[mcp_servers.verse8]` 섹션) |
| Cursor | — | `<프로젝트>/.cursor/mcp.json` 또는 `~/.cursor/mcp.json` |
| opencode | — | `opencode.json` (project root) or `~/.config/opencode/opencode.json` (global) |
| Continue (VS Code) | — | `~/.continue/config.json` → `mcpServers`; 편집 후 윈도우 새로고침 |

stdio로 MCP를 말하는 모든 호스트가 동작합니다 — `command` / `args` MCP 서버 설정을 받는 어떤 호스트든 위 스니펫이 그대로 통합니다.

## 버전 핀

프로덕션에서는 npm 페이지에서 최신 버전을 확인 후 `@verse8/mcp@<version>` 형태로 핀하세요. CI에서 갑작스러운 메이저 변경이 깨뜨리는 일을 막아줍니다.

## 프로젝트 스코프

팀과 공유 (`.mcp.json` 프로젝트 스코프):

```bash
claude mcp add verse8 --scope project -- npx -y @verse8/mcp
```

## 제거

```bash
claude mcp remove verse8
codex  mcp remove verse8                     # also deletes this entry's env, disabled_tools and tool approvals
codex  plugin remove verse8@verse8-plugins   # if installed as a Codex plugin
```
