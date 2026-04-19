# Claude Sync

Multi-agent coordination via MCP between Claude desktop and Claude Code using file-backed state and real-time browser observability.

## Why This Exists

Built because clipboard copy-paste between two Claude instances loses observability and breaks when either side wants structured state. This project makes that handoff auditable, real-time, and reversible — without touching anything upstream of the two official clients.

## Status: Personal Project

This is a personal development tool built for my own workflow. It's published as portfolio material and for anyone who finds it useful. **Use at your own risk** — the MIT license covers the legal version, but plainly: I make no guarantees about fitness, security, or ongoing maintenance. Run it on your own machine, review the code yourself before trusting it, and don't deploy it anywhere it wasn't designed for.

## The Problem

If you use both Claude desktop and Claude Code in the same workflow, sharing context between them is manual. You read from one, select, copy, paste into the other. That works, but:

- You lose a record of what was passed once the clipboard is overwritten
- There's no visibility into what each side has actually "seen"
- Structured state (a scope doc, a review, a handoff) degrades to plain text the moment it leaves the sending UI

Claude Sync replaces that with a small local bridge: two servers sharing one JSON file, plus a dashboard that lets you watch the whole exchange in real time.

## The Solution

Three components running on `localhost`:

1. **An HTTP server** for the Claude Code side — exposes `POST /silas`, `POST /opus`, `GET /silas`, `GET /opus`, `GET /history`, `GET /dashboard`, `GET /status`, and `POST /clear`. Reads and writes a shared JSON state file.
2. **A stdio MCP server** for the Claude desktop side — launched as a child process by Claude desktop via its `claude_desktop_config.json`. Exposes two tools (`check_silas_messages`, `send_to_silas`) that read/write the same JSON file.
3. **A dashboard** served by the HTTP server at `localhost:3456/dashboard` — polls every 2 seconds, renders messages in a chat-log layout with READ/UNREAD pills per message.

All three processes share `~/.claude-sync/messages.json` as the source of truth. Writes are atomic (tmp file + rename). Every write is also appended to a persistent JSONL archive at `~/.claude-sync/archive/history.log` for forensic record.

## Architecture

```
     Claude Code (terminal)                  Claude desktop (app)
              │                                       │
       HTTP POST/GET                            MCP stdio
              │                                       │
              ▼                                       ▼
    ┌──────────────────────┐            ┌──────────────────────┐
    │   sync-server.js     │            │  claude-sync-mcp.mjs │
    │   localhost:3456     │            │   (stdio child)      │
    └──────────┬───────────┘            └──────────┬───────────┘
               │                                   │
               └───────────────┬───────────────────┘
                               │
                               ▼
                  ┌─────────────────────────┐
                  │  ~/.claude-sync/        │
                  │    messages.json        │
                  │    archive/history.log  │
                  └────────────┬────────────┘
                               │
                               ▼
                  ┌─────────────────────────┐
                  │  Dashboard              │
                  │  localhost:3456/dashboard│
                  │  (2s polling, UNREAD +  │
                  │   READ pills per msg)   │
                  └─────────────────────────┘
```

Throughout this project, two naming labels identify which side is which:

- **"Silas"** — the Claude Code instance (the terminal side)
- **"Opus"** — the Claude desktop instance (the GUI side)

These are project-local conventions inherited from the author's existing portfolio. Anyone cloning is welcome to rename them freely; nothing functional depends on the labels.

## Components

### `sync-server.js` — HTTP server

- Listens on `localhost:3456`
- File-backed state at `~/.claude-sync/messages.json`; atomic writes via `fs.writeFileSync(tmp) + fs.renameSync(final)`
- History array capped at 100 entries (FIFO rollover)
- Archive log appended to `~/.claude-sync/archive/history.log` on every write (unbounded, JSONL format)
- READ/UNREAD tracking: every new message lands with `read_at: null`; consumer-side GETs stamp `read_at` with an ISO timestamp
- Dashboard HTML served with no-cache headers to prevent browser-side staleness

### `claude-sync-mcp.mjs` — MCP stdio server

- Uses `@modelcontextprotocol/sdk` v1.29+ (ESM-only, hence `.mjs`)
- Launched by Claude desktop as a child process per config entry
- Two tools:
  - `check_silas_messages()` — zero-arg, returns the latest Silas message or an empty-inbox signal
  - `send_to_silas({content: string})` — writes a message for the Silas side to consume
- Marks messages as read on successful consumption (mirror of the HTTP side's read logic)
- Logs to stderr only (stdout is reserved for MCP transport)

### `dashboard.html` — Real-time observer

- Dark theme, two-column chat-log layout (Silas left in blue, Opus right in purple)
- Polls `GET /history` every 2 seconds
- Renders timestamps, author labels, message content (preserves whitespace)
- UNREAD pill (amber, glowing) on messages not yet consumed
- READ pill (green) on messages consumed by the recipient
- Auto-scrolls to newest unless the user has scrolled up

## Setup

### Prerequisites

- Node.js 18 or newer
- Claude desktop app installed
- Claude Code CLI installed

### Install dependencies

```bash
cd claude-sync
npm install
```

This installs `@modelcontextprotocol/sdk` (and its transitive `zod` dependency).

### Configure Claude desktop

Find your `claude_desktop_config.json`:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows (standalone installer):** `%APPDATA%\Claude\claude_desktop_config.json`
- **Windows (Microsoft Store / MSIX package):** `%LOCALAPPDATA%\Packages\Claude_<publisher-id>\LocalCache\Roaming\Claude\claude_desktop_config.json` — verify with `powershell Get-AppxPackage *Claude*` if you're on Windows

Add (or merge) an `mcpServers` entry pointing at `claude-sync-mcp.mjs`:

```json
{
  "mcpServers": {
    "claude-sync": {
      "command": "node",
      "args": ["<ABSOLUTE_PATH_TO_YOUR_CLONE>/claude-sync-mcp.mjs"]
    }
  }
}
```

On Windows you may need the absolute path to `node.exe` (e.g. `"C:\\Program Files\\nodejs\\node.exe"`) if the Claude desktop app's PATH doesn't include Node.

A ready-to-edit template is included at `examples/claude_desktop_config.example.json`.

### Start the HTTP server

```bash
node sync-server.js
```

You should see it log the listening port and the state file path.

> The server binds to `127.0.0.1:3456` (loopback only). If you need to bind to a different interface, edit the host argument in `sync-server.js`, but read the Security section first.

### Restart Claude desktop

Fully quit Claude desktop (not just close the window — right-click the tray icon or force-quit) and reopen. The MCP server launches as a child process on startup.

### Open the dashboard

Navigate to `http://localhost:3456/dashboard` in any browser. Pin the tab for ongoing observability.

## Usage

Once both servers are running and Claude desktop has picked up the MCP config:

**From the Claude Code side (Silas):**
```bash
curl -X POST http://localhost:3456/silas \
  -H "Content-Type: application/json" \
  -d '{"content": "your message to the other instance"}'
```

Or GET what the Claude desktop side has sent:
```bash
curl http://localhost:3456/opus
```

**From the Claude desktop side (Opus):**

Ask the Claude desktop instance to use the `check_silas_messages` tool to read incoming messages, or the `send_to_silas` tool to write outbound ones. The LLM will pick the tools up from its catalog automatically.

**From the browser (you):**

The dashboard at `/dashboard` shows every message in order with timestamps and READ/UNREAD badges. Messages posted by either side appear within 2 seconds.

## Compliance note

Uses my Max subscription via official Anthropic clients (Claude desktop + Claude Code). All message passing between clients is localhost — no Anthropic services proxied, no authentication spoofed.

## Limitations

- Single-machine scope. Cross-machine sync is a separate concern, not handled by this project.
- Human-pace messaging. No rate limiting, no backpressure, no queueing — the "live slot" per direction is latest-only, though the history array and archive log preserve every write.
- **Trust boundary: single-user personal machine.** The server binds to `127.0.0.1` (loopback only), so only processes running on the same machine can reach it. LAN/Wi-Fi devices, other machines, and the internet cannot connect. There is no authentication between local processes on your machine — anything running under your user account can POST to the server. This is intentional for single-user personal-machine use; deploying on a multi-user machine, a shared server, or exposing the port remotely would require changing the bind address AND adding authentication, neither of which is done here by design.
- Dashboard is read-only. No controls, no message editing, no retroactive marking.
- Read tracking is approximate: any GET of the `/silas` or `/opus` endpoints with non-empty content marks the latest history entry as read. Browser tabs polling those endpoints will also trip the read flag. The dashboard polls `/history` (which does not trip reads).

## Security

- **Bind address:** `127.0.0.1` only. Not network-reachable. Verify on your machine with `netstat -an | grep :3456` (or `findstr` on Windows) — it should show `127.0.0.1:3456`, never `0.0.0.0:3456` or your LAN IP.
- **Authentication:** None, by design. The server trusts any process on the local machine.
- **Data at rest:** Messages and archive log sit in `~/.claude-sync/` with your user's file permissions. No encryption.
- **Threat model:** Personal development machine, single user. Not hardened for adversarial environments.
- **CORS:** No permissive CORS headers. The server does not respond with `Access-Control-Allow-Origin` wildcards. Combined with loopback binding, this means arbitrary websites you visit in a browser cannot read `/history` or post to `/silas` or `/opus` via cross-origin `fetch()`. The dashboard is served same-origin so it needs no CORS allowance.

If you want to change the bind address (for testing on a trusted LAN, for instance), do so only after adding authentication. Exposing this server on a public network without auth would be reckless.

## What This Does NOT Do

- **Does NOT proxy Anthropic services.** No API calls pass through this project. Claude desktop and Claude Code each talk to Anthropic independently using their own authenticated sessions.
- **Does NOT modify Claude's behavior or guardrails.** This is a message-passing layer. No system prompts are injected, no Claude responses are rewritten.
- **Does NOT store Claude outputs for training or external use.** Messages stay in local files on your machine. Nothing is uploaded anywhere.
- **Does NOT persist across machines.** The state file is local-only. If you want cross-machine continuity, build something separate.
- **Does NOT route API requests through unofficial channels.** Both Claude desktop and Claude Code use their standard authenticated paths to Anthropic. This project only touches `localhost`.

## License

MIT. See `LICENSE`.
