'use strict';

/**
 * Wurdle server.
 *
 * Responsibilities:
 *  - Serve the static front-end (public/).
 *  - Hold the answer word server-side so it never leaks into the page source,
 *    and evaluate guesses server-side (returns colour results, not the answer).
 *  - Persist per-profile state (word pools, play log) to data/state.json.
 *  - Serve each word's definition(s) + example sentences from the bundled
 *    5LetterWordsWithLearnerDefinitions.txt (no API key required).
 *
 * The playable word pool IS the set of words in the definitions file, so every
 * word a player gets is guaranteed to have a definition to review afterwards.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const DEFINITIONS_FILE = path.join(ROOT, '5LetterWordsWithLearnerDefinitions.txt');
const MANDARIN_FILE = path.join(ROOT, '5LetterWordsMandarinTranslationsWithPinyin.txt');
const WORDLIST_FILE = path.join(ROOT, '5LetterWurds.txt');

// Optional off-site backup directory for data/state.json (the only copy of
// profiles, games, and streaks). Set the WURDLE_BACKUP_DIR environment variable
// to an absolute path to enable backups; unset/empty disables them. The location
// is read from the environment only, so no backup path is ever written into the
// codebase.
const BACKUP_DIR = (process.env.WURDLE_BACKUP_DIR || '').trim();

const MAX_GUESSES = 6;
const WORD_LENGTH = 5;

// ---------------------------------------------------------------------------
// Words + definitions (parsed from the bundled file)
// ---------------------------------------------------------------------------

/**
 * Parse the learner-definitions file. Each word block looks like:
 *
 *   water
 *   noun
 *   Definition: A liquid necessary for the life of most animals and plants.
 *   Examples:
 *   1. Drink water every day.
 *   2. ...
 *   verb
 *   Definition: To secrete or form water, as tears or saliva.
 *   Examples:
 *   1. ...
 *   Similar words:
 *   - secrete: https://www.google.com/search?q=define+secrete
 *   Lookup links:
 *   - Google: https://www.google.com/search?q=define+water
 *
 * i.e. a bare 5-letter word line, then one or more part-of-speech "senses"
 * (each: a POS line, a "Definition:" line, an "Examples:" list, and an optional
 * "Similar words:" list of "- name: url"), and a per-word "Lookup links:" block
 * — which we skip, since the client builds its own lookup/define links from the
 * word names. Returns
 *   { definitions: { word -> { word, senses: [{pos, definition, examples,
 *                              similar:[name,...]}], partOfSpeech, definition,
 *                              examples } },
 *     words: [word, ...] }.
 * The flat partOfSpeech/definition/examples mirror the FIRST sense, for backward
 * compatibility with any client that predates the multi-sense renderer.
 */
const POS_TOKENS = new Set([
  'noun', 'verb', 'adjective', 'adverb', 'preposition', 'pronoun',
  'interjection', 'determiner', 'number', 'numeral', 'conjunction',
  'article', 'particle', 'prefix', 'suffix', 'phrase', 'abbreviation',
]);

function parseDefinitions() {
  const raw = fs.readFileSync(DEFINITIONS_FILE, 'utf8');
  const definitions = {};
  let current = null; // { word, senses: [] }
  let sense = null;   // current sense within `current`
  let section = null; // 'examples' | 'similar' | 'lookup' | null

  const commit = () => {
    if (!current || !/^[a-z]{5}$/.test(current.word)) return;
    current.senses = current.senses.filter((s) => s.definition);
    if (!current.senses.length) return;
    for (const s of current.senses) s.examples = s.examples.slice(0, 3);
    const first = current.senses[0];
    current.partOfSpeech = first.pos; // back-compat flat fields = first sense
    current.definition = first.definition;
    current.examples = first.examples;
    definitions[current.word] = current;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    // A bare 5-letter line (never a POS token) starts a new word.
    if (/^[a-z]{5}$/.test(line) && !POS_TOKENS.has(line)) {
      commit();
      current = { word: line, senses: [] };
      sense = null;
      section = null;
      continue;
    }
    if (!current) continue;

    if (POS_TOKENS.has(line)) { // a POS line starts a new sense for the word
      sense = { pos: line, definition: '', examples: [], similar: [] };
      current.senses.push(sense);
      section = null;
      continue;
    }
    const def = line.match(/^Definition:\s*(.*)$/i);
    if (def && sense) { sense.definition = def[1].trim(); section = null; continue; }
    if (/^examples:?$/i.test(line)) { section = 'examples'; continue; }
    if (/^similar words:?$/i.test(line)) { section = 'similar'; continue; }
    if (/^lookup links:?$/i.test(line)) { section = 'lookup'; continue; }

    if (section === 'examples' && sense && /^\d+\.\s/.test(line)) {
      sense.examples.push(line.replace(/^\d+\.\s*/, '').trim());
    } else if (section === 'similar' && sense) {
      const sim = line.match(/^-\s*(.+?)\s*:\s*https?:\/\//i);
      if (sim && sense.similar.length < 6) sense.similar.push(sim[1].trim().toLowerCase());
    }
    // section === 'lookup' lines are intentionally ignored.
  }
  commit();

  return { definitions, words: Object.keys(definitions) };
}

/**
 * Parse the Mandarin-translations file. Each line looks like:
 *
 *   abase [动词] 贬低；羞辱 (biǎn dī; xiū rǔ).
 *
 * i.e. "word [中文词性] <chinese meanings> (<pinyin>)." — the pinyin is the final
 * parenthesised group (which may itself contain nested parens, e.g.
 * "zhèng héng (yǔ chuán ...)"). Returns { word -> {pos, zh, pinyin} }.
 */
function parseMandarin() {
  let raw;
  try {
    raw = fs.readFileSync(MANDARIN_FILE, 'utf8');
  } catch (e) {
    console.error('Could not read the Mandarin translations file:', e.message);
    return {};
  }
  const out = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    const head = line.match(/^([A-Za-z]+)\s+\[([^\]]+)\]\s+(.*)$/);
    if (!head) continue;
    const word = head[1].toLowerCase();
    if (!/^[a-z]{5}$/.test(word)) continue;
    const pos = head[2].trim();
    let rest = head[3].trim().replace(/\.\s*$/, '');
    let zh = rest;
    let pinyin = '';
    // Split off the trailing parenthesised pinyin by matching the last ")" to
    // its opening "(" (depth-counted, so nested parens inside pinyin are kept).
    if (rest.endsWith(')')) {
      let depth = 0;
      let i = rest.length - 1;
      for (; i >= 0; i--) {
        if (rest[i] === ')') depth++;
        else if (rest[i] === '(') {
          depth--;
          if (depth === 0) break;
        }
      }
      if (i >= 0) {
        pinyin = rest.slice(i + 1, rest.length - 1).trim();
        zh = rest.slice(0, i).trim();
      }
    }
    out[word] = { pos, zh, pinyin };
  }
  return out;
}

const { definitions: DEFINITIONS, words: WORDS } = parseDefinitions();
console.log(`Loaded ${WORDS.length} words (with definitions) from ${path.basename(DEFINITIONS_FILE)}`);
if (WORDS.length === 0) {
  console.error('No words parsed from the definitions file — cannot start.');
  process.exit(1);
}

// Attach Mandarin translations (when available) onto each definition, so the
// game-end / Review definition box can offer an English↔中文 toggle with no
// extra request.
const MANDARIN = parseMandarin();
let mandarinHits = 0;
for (const word of WORDS) {
  if (MANDARIN[word]) {
    DEFINITIONS[word].mandarin = MANDARIN[word];
    mandarinHits++;
  }
}
console.log(`Mandarin translations: ${Object.keys(MANDARIN).length} loaded, attached to ${mandarinHits}/${WORDS.length} words`);

// Valid guesses = every possible answer (so answers are always guessable) plus
// the broader bare word list. A guess not in this set is rejected as a non-word.
const VALID_GUESSES = (() => {
  const set = new Set(WORDS);
  try {
    const raw = fs.readFileSync(WORDLIST_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const w = line.trim().toLowerCase();
      if (/^[a-z]{5}$/.test(w)) set.add(w);
    }
  } catch (e) {
    console.error('Could not read the bare word list for guess validation:', e.message);
  }
  return set;
})();
console.log(`Guess dictionary: ${VALID_GUESSES.size} accepted words`);

function getDefinition(word) {
  return DEFINITIONS[String(word).toLowerCase()] || null;
}

// ---------------------------------------------------------------------------
// Persistent state
// ---------------------------------------------------------------------------

let state = { profiles: {} };

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      state = parsed && typeof parsed === 'object' ? parsed : {};
      state.profiles = state.profiles || {};
    }
  } catch (e) {
    console.error('Could not read state.json, starting fresh:', e.message);
    state = { profiles: {} };
  }
}

// Serialize writes so concurrent mutations never produce a torn file.
let saveChain = Promise.resolve();
function saveState() {
  const snapshot = JSON.stringify(state, null, 2);
  saveChain = saveChain
    .then(() => fs.promises.writeFile(STATE_FILE, snapshot))
    .then(() => backupState(snapshot))
    .catch((e) => console.error('Failed to write state.json:', e.message));
  return saveChain;
}

// Best-effort off-site backup of the persisted state. Writes an always-current
// "state-latest.json" plus one dated snapshot per day (restore points that
// survive a later corruption), and prunes dated snapshots older than ~60 days.
// Never throws: if the backup drive is missing it logs once and backs off for
// 10 min, so a detached/slow drive can't add latency to every save.
let backupBackoffUntil = 0;
async function backupState(snapshot) {
  if (!BACKUP_DIR || Date.now() < backupBackoffUntil) return;
  try {
    await fs.promises.mkdir(BACKUP_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(BACKUP_DIR, 'state-latest.json'), snapshot);
    const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    const dailyPath = path.join(BACKUP_DIR, `state-${day}.json`);
    if (!fs.existsSync(dailyPath)) {
      await fs.promises.writeFile(dailyPath, snapshot);
      await pruneBackups();
    }
    backupBackoffUntil = 0;
  } catch (e) {
    if (!backupBackoffUntil) {
      console.error(`State backup to ${BACKUP_DIR} failed (backing off 10 min): ${e.message}`);
    }
    backupBackoffUntil = Date.now() + 10 * 60 * 1000;
  }
}

async function pruneBackups() {
  try {
    const keepMs = 60 * 24 * 60 * 60 * 1000; // keep ~60 daily snapshots
    const now = Date.now();
    for (const f of await fs.promises.readdir(BACKUP_DIR)) {
      const m = f.match(/^state-(\d{4}-\d{2}-\d{2})\.json$/);
      if (m && now - new Date(m[1]).getTime() > keepMs) {
        await fs.promises.unlink(path.join(BACKUP_DIR, f)).catch(() => {});
      }
    }
  } catch (_) {
    /* best-effort */
  }
}

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
loadState();

if (BACKUP_DIR) {
  console.log(`State backups → ${BACKUP_DIR} (latest + daily snapshots)`);
  backupState(JSON.stringify(state, null, 2)); // immediate restore point on startup
} else {
  console.log('State backups disabled (set WURDLE_BACKUP_DIR to a folder to enable).');
}

// ---------------------------------------------------------------------------
// Game logic
// ---------------------------------------------------------------------------

// Standard Wordle evaluation, correct for duplicate letters: greens first,
// then yellows drawn from the remaining letter counts.
function evaluateGuess(guess, answer) {
  const result = new Array(WORD_LENGTH).fill('absent');
  const counts = {};

  for (let i = 0; i < WORD_LENGTH; i++) {
    if (guess[i] === answer[i]) {
      result[i] = 'correct';
    } else {
      counts[answer[i]] = (counts[answer[i]] || 0) + 1;
    }
  }
  for (let i = 0; i < WORD_LENGTH; i++) {
    if (result[i] === 'correct') continue;
    const c = guess[i];
    if (counts[c] > 0) {
      result[i] = 'present';
      counts[c]--;
    }
  }
  return result;
}

// All answer selection goes through here, so a curated subset could be dropped
// in later without touching the rest of the server.
function pickWord(profile) {
  const used = new Set(profile.used || []);
  let pool = WORDS.filter((w) => !used.has(w));
  if (pool.length === 0) {
    // Whole list exhausted — reset the pool so words cycle before repeating.
    profile.used = [];
    pool = WORDS.slice();
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

function boardView(profile) {
  const g = profile.activeGame;
  if (!g) return null;
  const over = g.status !== 'playing';
  return {
    status: g.status, // 'playing' | 'won' | 'lost'
    maxGuesses: MAX_GUESSES,
    wordLength: WORD_LENGTH,
    guesses: g.guesses, // [{ guess, result: [...] }]
    answer: over ? g.word : null,
    definition: over ? getDefinition(g.word) : null,
    streak: over ? currentStreak(profile) : null,
  };
}

function newGame(profile) {
  profile.activeGame = {
    word: pickWord(profile),
    guesses: [],
    status: 'playing',
    startedAt: new Date().toISOString(),
  };
  saveState();
  return boardView(profile);
}

function submitGuess(profile, rawGuess) {
  const g = profile.activeGame;
  if (!g || g.status !== 'playing') return { error: 'No game in progress', code: 409 };

  const guess = String(rawGuess || '').trim().toLowerCase();
  if (!/^[a-z]{5}$/.test(guess)) return { error: 'Guess must be 5 letters', code: 400 };
  if (!VALID_GUESSES.has(guess)) return { error: 'Not in the word list', code: 422 };
  if (g.guesses.length >= MAX_GUESSES) return { error: 'No guesses left', code: 409 };

  g.guesses.push({ guess, result: evaluateGuess(guess, g.word) });

  if (guess === g.word) g.status = 'won';
  else if (g.guesses.length >= MAX_GUESSES) g.status = 'lost';

  if (g.status !== 'playing') finalizeGame(profile);

  saveState();
  return boardView(profile);
}

function finalizeGame(profile) {
  const g = profile.activeGame;
  if (!profile.used.includes(g.word)) profile.used.push(g.word);

  profile.log.push({
    word: g.word,
    result: g.status, // 'won' | 'lost'
    learned: g.status === 'won',
    guessCount: g.guesses.length,
    guesses: g.guesses.map((x) => x.guess),
    playedAt: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Streak stats (derived from the per-game log; no extra stored state)
// ---------------------------------------------------------------------------

// Current streak = consecutive wins ending at the most recently finished game.
// A loss anywhere breaks it back to zero.
function currentStreak(profile) {
  const log = profile.log || [];
  let n = 0;
  for (let i = log.length - 1; i >= 0; i--) {
    if (log[i].result === 'won') n++;
    else break;
  }
  return n;
}

function buildStats(profile) {
  const log = profile.log || [];
  let best = 0;
  let run = 0;
  let totalWon = 0;
  for (const e of log) {
    if (e.result === 'won') {
      run++;
      totalWon++;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return {
    current: currentStreak(profile),
    best,
    totalPlayed: log.length,
    totalWon,
    // Oldest → newest, one entry per finished game (drives the streak grid).
    history: log.map((e) => ({ result: e.result, word: e.word, playedAt: e.playedAt })),
  };
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

function createProfile(name) {
  const id = crypto.randomUUID();
  const profile = {
    id,
    name: (String(name).trim() || 'Player').slice(0, 40),
    createdAt: new Date().toISOString(),
    used: [],
    activeGame: null,
    log: [],
  };
  state.profiles[id] = profile;
  saveState();
  return { id, name: profile.name };
}

function buildReview(profile) {
  const byWord = new Map();
  for (const entry of profile.log) {
    const acc = byWord.get(entry.word) || {
      word: entry.word,
      learned: false,
      timesPlayed: 0,
      lastPlayedAt: null,
    };
    acc.timesPlayed++;
    if (entry.learned) acc.learned = true;
    if (!acc.lastPlayedAt || entry.playedAt > acc.lastPlayedAt) acc.lastPlayedAt = entry.playedAt;
    byWord.set(entry.word, acc);
  }
  const words = Array.from(byWord.values()).sort((a, b) =>
    (b.lastPlayedAt || '').localeCompare(a.lastPlayedAt || ''),
  );
  for (const w of words) w.definition = getDefinition(w.word);
  return words;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (_) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function getProfileOr404(res, id) {
  const profile = id && state.profiles[id];
  if (!profile) {
    sendJSON(res, 404, { error: 'Profile not found' });
    return null;
  }
  return profile;
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';

  const filePath = path.join(PUBLIC_DIR, rel);
  // Prevent path traversal outside public/.
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
      // The mobile app loads its UI live from here, so never let the WebView
      // serve a stale cached copy — edits on the PC must show on the next reload.
      'Cache-Control': 'no-store',
    });
    res.end(content);
  });
}

// ---------------------------------------------------------------------------
// API routing
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  if (method === 'GET' && p === '/api/profiles') {
    return sendJSON(res, 200, {
      profiles: Object.values(state.profiles).map((x) => ({ id: x.id, name: x.name })),
      wordCount: WORDS.length,
    });
  }

  if (method === 'POST' && p === '/api/profiles') {
    const body = await parseBody(req);
    if (!body.name || !String(body.name).trim()) {
      return sendJSON(res, 400, { error: 'A name is required' });
    }
    return sendJSON(res, 200, createProfile(body.name));
  }

  if (method === 'GET' && p === '/api/active') {
    const profile = getProfileOr404(res, url.searchParams.get('profileId'));
    if (!profile) return;
    return sendJSON(res, 200, { board: boardView(profile) });
  }

  if (method === 'POST' && p === '/api/new-game') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    return sendJSON(res, 200, { board: newGame(profile) });
  }

  if (method === 'POST' && p === '/api/guess') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    const result = submitGuess(profile, body.guess);
    if (result.error) return sendJSON(res, result.code || 400, { error: result.error });
    return sendJSON(res, 200, { board: result });
  }

  if (method === 'GET' && p === '/api/log') {
    const profile = getProfileOr404(res, url.searchParams.get('profileId'));
    if (!profile) return;
    return sendJSON(res, 200, { entries: [...profile.log].reverse() });
  }

  if (method === 'GET' && p === '/api/review') {
    const profile = getProfileOr404(res, url.searchParams.get('profileId'));
    if (!profile) return;
    return sendJSON(res, 200, { words: buildReview(profile) });
  }

  if (method === 'GET' && p === '/api/stats') {
    const profile = getProfileOr404(res, url.searchParams.get('profileId'));
    if (!profile) return;
    return sendJSON(res, 200, { stats: buildStats(profile) });
  }

  if (method === 'GET' && p === '/api/define') {
    const word = (url.searchParams.get('word') || '').toLowerCase();
    const def = getDefinition(word);
    if (!def) return sendJSON(res, 404, { error: 'No definition available for that word' });
    return sendJSON(res, 200, { definition: def });
  }

  return sendJSON(res, 404, { error: 'Not found' });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_) {
    return sendJSON(res, 400, { error: 'Bad request' });
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      serveStatic(res, url.pathname);
    }
  } catch (e) {
    console.error('Request error:', e.message);
    if (!res.headersSent) sendJSON(res, 500, { error: 'Server error' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(
      `\nPort ${PORT} is already in use — Wurdle may already be running.\n` +
        `Open http://localhost:${PORT}, or set a different port: PORT=3001 npm start`,
    );
  } else {
    console.error('Server error:', err.message);
  }
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`\nWurdle running at http://localhost:${PORT}`);
});
