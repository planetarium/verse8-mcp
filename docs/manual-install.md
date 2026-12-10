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

Some services wait longer than that: asset generation (spritesheets, cinematics, audio, 3D conversion) waits up to 180 seconds, and `verse8_upload_project` sending a large folder can take minutes. The host's own per-tool-call timeout is often 60 seconds, so set it to **300 seconds**, the value the Codex plugin uses. A shorter one (120 seconds, say) can cut off asset generation and large uploads:

### Claude Code

```bash
claude mcp add verse8 -- npx -y @verse8/mcp
MCP_TOOL_TIMEOUT=300000 claude
```

Claude Code reads the per-tool-call timeout from `MCP_TOOL_TIMEOUT`, in milliseconds, when `claude` starts (`MCP_TIMEOUT` is the server *startup* timeout, not the tool-call one). Set it to 300000 (300 s), the same as the Codex plugin; a shorter one can cut off asset generation (up to 180 s) and `verse8_upload_project` sending a large folder.

### Codex

The Codex plugin (`codex plugin marketplace add planetarium/verse8-mcp`, then `codex plugin add verse8@verse8-plugins`) declares `tool_timeout_sec = 300` for its `verse8` server, so nothing needs editing: `codex mcp get verse8 --json` shows `"tool_timeout_sec": 300.0` once it is installed (checked with Codex 0.175.0). Per-plugin settings in `config.toml` (`[plugins."verse8@verse8-plugins".mcp_servers.verse8]`) can turn the server or its tools on and off but have no timeout key. For a different timeout, remove the plugin and add the server yourself as below — a `[mcp_servers.verse8]` section in `config.toml` takes the place of the plugin's server, version pin included.

Without the plugin, `~/.codex/config.toml`:

```toml
[mcp_servers.verse8]
command = "npx"
args = ["-y", "@verse8/mcp"]
tool_timeout_sec = 300
```

> `tool_timeout_sec` defaults to 300 seconds from Codex 0.160.0 on and is shorter in older
> versions (120 seconds in 0.140.0). Set it to 300 anyway, the plugin's value, so the limit
> does not depend on the Codex version; a shorter one can cut off asset generation (up to 180 s)
> and `verse8_upload_project` sending a large folder.

The tool timeout also bounds how long you have to answer a confirmation prompt (deploys, visibility changes, uploads; the server waits up to 10 minutes). With the plugin that is 300 seconds: if you don't answer within 300 seconds, Codex cancels the call, the prompt is withdrawn and nothing runs. If you need longer, remove the plugin (`codex plugin remove verse8@verse8-plugins`) and add the server to `config.toml` as above with a larger `tool_timeout_sec` — 600 covers the full 10 minutes.

### OpenCode

`opencode.json` in the project root, or `~/.config/opencode/opencode.json` for every project:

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

> `timeout` defaults to 5000 ms. Set it to 300000 (300 s), the same as the Codex plugin; a
> shorter one can cut off asset generation (up to 180 s) and `verse8_upload_project` sending a
> large folder.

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
codex  mcp remove verse8
codex  plugin remove verse8@verse8-plugins   # if installed as a Codex plugin
```
