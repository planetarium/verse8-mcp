# IP asset access

`verse8_ip_assets` uses the existing Verse8 login to invoke authorized A2A pools.

## Endpoint configuration

Set two HTTPS URLs in the MCP server environment and restart the server.
Allowed hosts are `verse8.io`, its subdomains, loopback, and exactly
`vicoop-router.fly.dev`. Both URLs must pass validation before token exchange.
Both URLs may include a path. Credentials, queries and fragments are rejected.

- `VERSE8_TOKEN_EXCHANGE_URL` is the full RFC 8693 token endpoint. Configure
  a service trusted to receive the original Verse8 token.
- `VERSE8_A2A_BASE_URL` is the base URL for the pools. The client appends
  the pool name and uses that exact URL as the exchange request's `resource`.
  Only the exchanged bearer token is sent to the pool.

The endpoints may use different hosts. The pool must accept tokens from the
configured authorization server. For the vicoop-router deployment, set the
token endpoint to `https://<host>/api/verse8/token` and the pool base to
`https://<host>/api/a2a` (planetarium/vicoop-router#174 and
planetarium/vicoop-bridge#607).

### Download origins for files delivered by URL

An A2A server can deliver a file as a URL (A2A v0.3 `file.uri`) instead of
inline bytes, typically a short-lived signed link to object storage. The
client downloads such a file only when the URL's origin is listed in
`VERSE8_IP_ASSET_DOWNLOAD_ORIGINS`:

```bash
VERSE8_IP_ASSET_DOWNLOAD_ORIGINS=https://storage.example,https://storage-2.example
```

- Comma-separated, exact origins (`https://host` or `https://host:port`),
  written as the URL origin itself, without a default port (an
  internationalised host name in its `xn--` form). HTTPS only, for
  loopback too. An entry with credentials, a path, a query or a fragment
  is malformed, and one malformed entry disables the whole list.
- The match is on the origin, not on a bucket or path prefix. The check is
  there to keep the client from requesting internal or arbitrary hosts; a
  pool that can attach files can already choose which bytes it sends.
- The package ships no default. Unset or empty, URL delivery stays off: a file
  URL is rejected with `artifact_invalid` and only inline files are saved.
- The value depends on the storage the A2A server's operator uses, so it is
  published where the two endpoint URLs are. The list takes several values so
  that a storage move can add the new origin first and drop the old one later.

The client does not rely on the A2A server here. It assumes only the standard
file URL field, not that the server checked the URL, and it uses no
server-specific download endpoint or part metadata.

The client requests the scope for the selected operation and requires the
response to confirm it. It accepts bearer tokens with a lifetime of up to
five minutes. The in-memory cache is keyed by token endpoint, resource,
scope and source credential hash. Entries are renewed within five seconds
of expiry. An A2A authentication failure clears the cache.

## Operations

After `verse8_login_start` and `verse8_login_complete`, invoke:

```json
{
  "pool": "maple-assets",
  "method": "message/stream",
  "text": "Prepare the requested character sprite as a file artifact.",
  "projectDir": "/absolute/path/to/project"
}
```

`message/send` accepts `text` and requests early acknowledgement with
`configuration.blocking: false`. A working task can return with an empty file
list. Use `tasks/get` with the same login, pool and public task ID to retrieve
the completed files. Preserve the returned `messageId`, `taskId`
and `contextId`. To send a follow-up, supply the existing `taskId`/`contextId`
with new text. A new message gets a new message ID unless one was explicitly
supplied. For `tasks/get`, `tasks/cancel` or `tasks/resubscribe`, supply `pool`
and `taskId`; omit message-specific fields.

Streaming is consumed within the MCP call (up to 120 seconds), not relayed as
MCP notifications. On interruption, the result preserves any observed task ID
and the original message ID. Query or resubscribe to that task. **Never resend
an ambiguous message automatically**: it may already have executed. If no task
ID was received, keep the pool and message ID for operator dispatch lookup.
If the router reports a duplicate submission, the tool returns
`a2a_message_already_submitted` with the recorded `outcome` and any known
public task ID. An unknown outcome can lack a task ID.

## Files

Inline A2A file bytes are always accepted. A file URL is accepted only on a
[configured download origin](#download-origins-for-files-delivered-by-url);
any other file URL fails the call and nothing is fetched. Complete files are saved privately under
`<projectDir>/.verse8/ip-assets/<task-digest>/`, with sanitized, content-addressed names and
exclusive writes. Repeated task snapshots reuse identical verified files rather
than writing duplicate copies. The response contains file paths and sizes, task state and
text messages, not base64 file bodies. Incomplete streamed artifacts are listed
but not written; use task retrieval/resubscription to obtain complete output.
Symlinked `.verse8` or `ip-assets` directories are rejected. Before saving files, the client ensures
`.verse8/ip-assets/.gitignore` excludes all downloads from checkpoint staging.
Attach also excludes the directory in `.verse8/.gitignore`.

### Files delivered by URL

- The request to storage is a plain `GET` with no `Authorization` header, no
  cookie and neither the Verse8 token nor the exchanged token. Redirects are
  an error.
- The response must be `200` with a numeric `Content-Length` of at most
  64 MiB per file (the storage service's own per-file maximum; the 32 MiB
  A2A response limit covers the JSON-RPC response, which now carries a link
  instead of the bytes). The body is cut off if it runs past the declared
  length, and the received length must equal it.
- The body is streamed to a temporary file in the task directory and hashed
  on the way, then moved to its content-addressed name without replacing an
  existing file. It is never held in memory whole.
- All downloads of one call share a 5-minute budget and run one after another.
  A URL that occurs more than once in a result is downloaded once.
- Every download of a call finishes before any file gets its final name. If
  one fails, the call fails and leaves no file, partial or complete, and
  removes none that another call saved.
- A call that fails while naming its files (an existing file differs, or a
  local write error) removes the files it created itself, as for inline
  files. An overlapping call on the same task that was given one of those
  files in that instant has to read the task again.
- For streaming methods the downloads start when the stream has ended. A link
  issued early in a long stream can have expired by then; `tasks/get` returns
  a fresh one.
- Parts of incomplete streamed artifacts are not downloaded.
- The URL never leaves the client: results carry the local path, name, size
  and MIME type, and errors carry a fixed code and hint, without the URL, the
  host or the storage response.

| Error | Meaning | What to do |
|---|---|---|
| `artifact_download_failed` | Storage did not return the whole file: expired link, redirect, non-200 status, missing or wrong `Content-Length`, network error or time budget. | Signed links are short-lived (about 5 minutes). Call `tasks/get` with the same `taskId` to get a fresh link. Do not resend the message. |
| `artifact_too_large` | The declared size is over 64 MiB. | Retrying does not help. |
| `artifact_download_not_allowed` | Download origins are configured, but the URL is not HTTPS on one of them, carries credentials, or the setting is malformed. An attachment the server no longer signs can also appear this way. | Check `VERSE8_IP_ASSET_DOWNLOAD_ORIGINS`. |
| `artifact_invalid` | As before: malformed file part, a file URL while no download origin is configured, or an existing local file that differs. | Check the artifact and the output directory. |

Every `tasks/get` of a completed task downloads its URL-delivered files again,
because the content-addressed name is known only after the bytes are read.
An identical existing file is then kept as is.

Text parts are returned in `messages` as received. A URL that a pool writes
into its text is not removed.

Exchange responses are limited to 64 KiB; A2A responses/streams to 32 MiB.
Redirects are disabled for every hop. Transport, exchange and JSON-RPC errors
return fixed error codes instead of raw server bodies or credentials. No shared
provider credential fallback exists.

## Validation

`tests/unit/ipAssets.test.mjs` tests independent endpoint configuration, source-token
separation, scopes/resources, cache identity and renewal, actual file bytes,
symlink/URI rejection, malformed responses and interrupted/chunked SSE. For
files delivered by URL it tests the origin allowlist (unset, malformed, other
origin, non-HTTPS), the credential-free request, redirects, `Content-Length`
checks, the size cap, interrupted transfers leaving no file, and that the URL
appears in no result, error or audit line. These
use mocked HTTP responses; they do not claim live Verse8 acceptance or actual
production deployment validation.
