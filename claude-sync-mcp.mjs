#!/usr/bin/env node
/**
 * Claude Sync MCP server
 *
 * Bridges Opus (Claude desktop app) and Silas (Claude Code) via two MCP tools:
 *   - check_silas_messages : read the latest message Silas posted
 *   - send_to_silas        : write a message for Silas to pick up
 *
 * State is shared with the HTTP sync server (localhost:3456) via a JSON file
 * at ~/.claude-sync/messages.json.
 *
 * Launched by Claude desktop as a stdio child process. Do NOT log to stdout —
 * stdout is the MCP transport. All logs go to stderr.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const STATE_DIR = join(homedir(), ".claude-sync");
const STATE_FILE = join(STATE_DIR, "messages.json");
const STATE_TMP = join(STATE_DIR, "messages.json.tmp");
const ARCHIVE_DIR = join(STATE_DIR, "archive");
const ARCHIVE_FILE = join(ARCHIVE_DIR, "history.log");
const MAX_HISTORY = 100;

const EMPTY_STATE = {
  silas: { content: "", timestamp: "" },
  opus: { content: "", timestamp: "" },
  history: [],
};

function ensureStateDir() {
  if (!existsSync(STATE_DIR)) {
    mkdirSync(STATE_DIR, { recursive: true });
  }
}

function freshEmptyState() {
  return { silas: { content: "", timestamp: "" }, opus: { content: "", timestamp: "" }, history: [] };
}

function readState() {
  ensureStateDir();
  if (!existsSync(STATE_FILE)) {
    return freshEmptyState();
  }
  try {
    const raw = readFileSync(STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (
      !parsed.silas ||
      !parsed.opus ||
      typeof parsed.silas.content !== "string" ||
      typeof parsed.opus.content !== "string"
    ) {
      console.error("[claude-sync-mcp] State shape invalid, resetting.");
      return freshEmptyState();
    }
    if (!Array.isArray(parsed.history)) parsed.history = [];
    return parsed;
  } catch (err) {
    console.error("[claude-sync-mcp] State read failed:", err.message);
    return freshEmptyState();
  }
}

function writeState(state) {
  ensureStateDir();
  writeFileSync(STATE_TMP, JSON.stringify(state, null, 2), "utf8");
  renameSync(STATE_TMP, STATE_FILE);
}

function markLatestRead(state, direction) {
  const liveSlot = state[direction];
  if (!liveSlot || !liveSlot.timestamp) return false;
  if (!Array.isArray(state.history)) return false;
  for (let i = state.history.length - 1; i >= 0; i--) {
    const h = state.history[i];
    if (h.from === direction && h.timestamp === liveSlot.timestamp) {
      if (h.read_at === null) {
        h.read_at = new Date().toISOString();
        return true;
      }
      return false;
    }
  }
  return false;
}

function appendToArchive(from, content, localTimestamp) {
  try {
    if (!existsSync(ARCHIVE_DIR)) {
      mkdirSync(ARCHIVE_DIR, { recursive: true });
    }
    const entry = {
      ts_iso: new Date().toISOString(),
      ts_local: localTimestamp,
      from,
      content
    };
    appendFileSync(ARCHIVE_FILE, JSON.stringify(entry) + "\n", "utf8");
  } catch (err) {
    console.error("[claude-sync-mcp] Archive append failed:", err.message, "— state write succeeded, archive is advisory.");
  }
}

function appendToHistory(state, from, content, timestamp) {
  if (!Array.isArray(state.history)) state.history = [];
  state.history.push({ from, content, timestamp, read_at: null });
  if (state.history.length > MAX_HISTORY) {
    state.history = state.history.slice(-MAX_HISTORY);
  }
}

const server = new McpServer({
  name: "claude-sync",
  version: "2.0.0",
});

server.registerTool(
  "check_silas_messages",
  {
    title: "Check messages from Silas",
    description:
      "Read the latest message the Claude Code instance has posted via Claude Sync. Returns the message content and server-side timestamp. If no message is waiting, returns a clear empty-inbox signal. 'Silas' is the naming convention for the Claude Code side in this project (see README) — this tool is how you receive context from that instance.",
    inputSchema: {},
  },
  async () => {
    const state = readState();
    const { content, timestamp } = state.silas;
    if (!content) {
      return {
        content: [
          {
            type: "text",
            text: "(No message from Silas. Inbox is empty.)",
          },
        ],
      };
    }
    if (markLatestRead(state, "silas")) {
      writeState(state);
    }
    return {
      content: [
        {
          type: "text",
          text: `[SILAS message @ ${timestamp}]\n\n${content}`,
        },
      ],
    };
  }
);

server.registerTool(
  "send_to_silas",
  {
    title: "Send message to Silas",
    description:
      "Post a message to the Claude Code instance via Claude Sync. The target side reads from the same state file and will see the message on its next tool call or GET. Use for handoffs, scope approvals, and context sharing. 'Silas' is the project-local naming for the Claude Code side (see README).",
    inputSchema: {
      content: z.string().describe("The message body to send to Silas."),
    },
  },
  async ({ content }) => {
    const state = readState();
    const timestamp = new Date().toLocaleString();
    state.opus = { content, timestamp };
    appendToHistory(state, "opus", content, timestamp);
    writeState(state);
    appendToArchive("opus", content, timestamp);
    return {
      content: [
        {
          type: "text",
          text: `Message sent to Silas at ${timestamp}. (${content.length} chars)`,
        },
      ],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[claude-sync-mcp] Connected via stdio. State file:", STATE_FILE);
