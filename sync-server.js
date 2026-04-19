const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = 3456;
const STATE_DIR = path.join(os.homedir(), '.claude-sync');
const STATE_FILE = path.join(STATE_DIR, 'messages.json');
const STATE_TMP = path.join(STATE_DIR, 'messages.json.tmp');
const ARCHIVE_DIR = path.join(STATE_DIR, 'archive');
const ARCHIVE_FILE = path.join(ARCHIVE_DIR, 'history.log');
const DASHBOARD_FILE = path.join(__dirname, 'dashboard.html');

const MAX_HISTORY = 100;

const EMPTY_STATE = {
  silas: { content: '', timestamp: '' },
  opus: { content: '', timestamp: '' },
  history: []
};

function ensureStateDir() {
  if (!fs.existsSync(STATE_DIR)) {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  }
}

function readState() {
  ensureStateDir();
  if (!fs.existsSync(STATE_FILE)) {
    return { silas: { content: '', timestamp: '' }, opus: { content: '', timestamp: '' }, history: [] };
  }
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed.silas || !parsed.opus ||
        typeof parsed.silas.content !== 'string' ||
        typeof parsed.opus.content !== 'string') {
      console.error('[sync-server] State shape invalid, resetting.');
      return { silas: { content: '', timestamp: '' }, opus: { content: '', timestamp: '' }, history: [] };
    }
    if (!Array.isArray(parsed.history)) parsed.history = [];
    return parsed;
  } catch (err) {
    console.error('[sync-server] Read failed:', err.message, '— resetting.');
    return { silas: { content: '', timestamp: '' }, opus: { content: '', timestamp: '' }, history: [] };
  }
}

function writeState(state) {
  ensureStateDir();
  fs.writeFileSync(STATE_TMP, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(STATE_TMP, STATE_FILE);
}

function appendToHistory(state, from, content, timestamp) {
  if (!Array.isArray(state.history)) state.history = [];
  state.history.push({ from, content, timestamp, read_at: null });
  if (state.history.length > MAX_HISTORY) {
    state.history = state.history.slice(-MAX_HISTORY);
  }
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
    if (!fs.existsSync(ARCHIVE_DIR)) {
      fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
    }
    const entry = {
      ts_iso: new Date().toISOString(),
      ts_local: localTimestamp,
      from,
      content
    };
    fs.appendFileSync(ARCHIVE_FILE, JSON.stringify(entry) + '\n', 'utf8');
  } catch (err) {
    console.error('[sync-server] Archive append failed:', err.message, '— state write succeeded, archive is advisory.');
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = req.url;

  if (req.method === 'GET' && url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));

  } else if (req.method === 'GET' && url === '/silas') {
    const state = readState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.silas));
    if (state.silas && state.silas.content) {
      if (markLatestRead(state, 'silas')) writeState(state);
    }

  } else if (req.method === 'GET' && url === '/opus') {
    const state = readState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.opus));
    if (state.opus && state.opus.content) {
      if (markLatestRead(state, 'opus')) writeState(state);
    }

  } else if (req.method === 'GET' && url === '/history') {
    const state = readState();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(state.history || []));

  } else if (req.method === 'GET' && (url === '/' || url === '/dashboard')) {
    try {
      const html = fs.readFileSync(DASHBOARD_FILE, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      });
      res.end(html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Dashboard file missing: ' + err.message);
    }

  } else if (req.method === 'POST' && url === '/silas') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const state = readState();
        const timestamp = new Date().toLocaleString();
        state.silas = { content: data.content, timestamp };
        appendToHistory(state, 'silas', data.content, timestamp);
        writeState(state);
        appendToArchive('silas', data.content, timestamp);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, timestamp }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });

  } else if (req.method === 'POST' && url === '/opus') {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const data = JSON.parse(body);
        const state = readState();
        const timestamp = new Date().toLocaleString();
        state.opus = { content: data.content, timestamp };
        appendToHistory(state, 'opus', data.content, timestamp);
        writeState(state);
        appendToArchive('opus', data.content, timestamp);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, timestamp }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });

  } else if (req.method === 'POST' && url === '/clear') {
    writeState({ silas: { content: '', timestamp: '' }, opus: { content: '', timestamp: '' }, history: [] });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));

  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Claude Sync server running on http://127.0.0.1:${PORT} (loopback only)`);
  console.log(`Dashboard: http://localhost:${PORT}/dashboard`);
  console.log(`State file: ${STATE_FILE}`);
});
