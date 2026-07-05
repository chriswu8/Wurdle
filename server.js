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
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
// Override with WURDLE_DATA_DIR to run against isolated state (e.g. tests).
const DATA_DIR = (process.env.WURDLE_DATA_DIR || path.join(ROOT, 'data')).trim();
const STATE_FILE = path.join(DATA_DIR, 'state.json');
// Brute-force lock files live here (one per locked account); the owner unlocks
// an account by setting "locked" to 0 in its file. Defaults to <project>/LockedAccounts;
// tests that set WURDLE_DATA_DIR get an isolated copy under that dir.
const LOCK_DIR = (
  process.env.WURDLE_LOCK_DIR ||
  (process.env.WURDLE_DATA_DIR ? path.join(DATA_DIR, 'LockedAccounts') : path.join(ROOT, 'LockedAccounts'))
).trim();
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

// --- Passkey (WebAuthn) auth config ---------------------------------------
// rpID is the bare host the app is served from; origin is the full https URL.
// Both come from the environment so the machine-specific tailnet hostname is
// never committed (this repo is public). Defaults target http://localhost for
// local development, which browsers treat as a WebAuthn-secure context. In
// production set WURDLE_RP_ID=<host>.<tailnet>.ts.net and
// WURDLE_ORIGIN=https://<that host> (served via `tailscale serve`).
const RP_ID = (process.env.WURDLE_RP_ID || 'localhost').trim();
const RP_ORIGIN = (process.env.WURDLE_ORIGIN || `http://localhost:${PORT}`).trim();
const RP_NAME = 'Wurdle';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CHALLENGE_TTL_MS = 5 * 60 * 1000; // 5 minutes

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

let state = { profiles: {}, sessions: {} };

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      state = parsed && typeof parsed === 'object' ? parsed : {};
      state.profiles = state.profiles || {};
      state.sessions = state.sessions || {};
    }
  } catch (e) {
    console.error('Could not read state.json, starting fresh:', e.message);
    state = { profiles: {}, sessions: {} };
  }
  pruneSessions();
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
// Always present so the owner knows where to look to unlock an account.
if (!fs.existsSync(LOCK_DIR)) fs.mkdirSync(LOCK_DIR, { recursive: true });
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
    // Store the full guess record (word + its colour pattern) so each finished
    // game can be replayed tile-for-tile later, not just listed by word.
    guesses: g.guesses.map((x) => ({ guess: x.guess, result: x.result })),
    playedAt: new Date().toISOString(),
  });
}

// Shape a finished-game log entry for the client's History view, normalizing
// its guesses to the rich [{ guess, result }] form the colour grid renders.
// Games finished before that shape was stored kept only the guessed words
// (string[]); reconstruct each one's colour pattern from the answer. The
// evaluation is deterministic, so a reconstructed grid matches what the player
// originally saw.
function logEntryView(entry) {
  const guesses = (entry.guesses || []).map((g) =>
    typeof g === 'string'
      ? { guess: g, result: evaluateGuess(g, entry.word) }
      : { guess: g.guess, result: g.result || evaluateGuess(g.guess, entry.word) },
  );
  return { ...entry, guesses };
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
  let wonGuessSum = 0;
  for (const e of log) {
    if (e.result === 'won') {
      run++;
      totalWon++;
      wonGuessSum += e.guessCount || 0;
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
    // Mean guesses to solve, over won games only (null when there are no wins).
    avgGuesses: totalWon ? wonGuessSum / totalWon : null,
    // Oldest → newest, one entry per finished game (drives the streak grid).
    history: log.map((e) => ({ result: e.result, word: e.word, playedAt: e.playedAt })),
  };
}

// Summary stats for every profile, for the cross-player leaderboard. Reuses
// buildStats so each row matches that player's own streak page. Guards the
// empty cases: no games → winRate 0; no wins → avgGuesses null.
function buildLeaderboard() {
  return Object.values(state.profiles).map((p) => {
    const s = buildStats(p);
    return {
      id: p.id,
      name: p.name,
      current: s.current,
      best: s.best,
      totalPlayed: s.totalPlayed,
      totalWon: s.totalWon,
      winRate: s.totalPlayed ? Math.round((s.totalWon / s.totalPlayed) * 100) : 0,
      avgGuesses: s.avgGuesses,
    };
  });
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

// ---------------------------------------------------------------------------
// Authentication (passkeys / WebAuthn)
//
// A profile is "claimed" by registering a passkey; once it has any credential
// it is `protected` and the play endpoints require a valid session token bound
// to that profile. Profiles with no credential stay open (opt-in security), so
// existing players keep working until they choose to lock down.
// ---------------------------------------------------------------------------

// Short-lived registration/auth challenges, keyed by profileId. In-memory: a
// challenge only needs to survive one ceremony; a restart mid-ceremony just
// means the user retries.
const challenges = new Map();

function setChallenge(profileId, type, challenge) {
  challenges.set(profileId, { type, challenge, expires: Date.now() + CHALLENGE_TTL_MS });
}
function takeChallenge(profileId, type) {
  const c = challenges.get(profileId);
  challenges.delete(profileId);
  if (!c || c.type !== type || c.expires < Date.now()) return null;
  return c.challenge;
}

function profileIsProtected(profile) {
  return !!(profile && ((profile.credentials && profile.credentials.length) || profile.pinHash));
}

// --- Game PIN (a per-profile secret, hashed with scrypt) -------------------
// This is ONLY a Wurdle-account secret: each user picks their own, it's scoped
// to one profile, and it grants nothing beyond unlocking that profile's play.
// It is unrelated to any OS/desktop passcode.
function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pin), salt, 64);
  return 'scrypt$' + salt.toString('base64url') + '$' + hash.toString('base64url');
}
function verifyPin(pin, stored) {
  if (!stored) return false;
  const [scheme, saltB, hashB] = String(stored).split('$');
  if (scheme !== 'scrypt' || !saltB || !hashB) return false;
  const expected = Buffer.from(hashB, 'base64url');
  let actual;
  try {
    actual = crypto.scryptSync(String(pin), Buffer.from(saltB, 'base64url'), expected.length);
  } catch (_) {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// --- Brute-force account lock (file-backed, owner-resettable) --------------
// After MAX_PIN_TRIES wrong PIN attempts an account is hard-locked: ALL logins
// (PIN and passkey) are refused until the owner unlocks it by setting "locked"
// to 0 (or deleting the file) in LOCK_DIR. The lock is on disk, so it survives
// server restarts — only an owner action clears it.
const MAX_PIN_TRIES = 5;

function lockFilePath(profile) {
  const safe = (String(profile.name || 'player').replace(/[^a-z0-9]+/gi, '-').slice(0, 40)) || 'player';
  return path.join(LOCK_DIR, `${safe}__${profile.id}.txt`);
}

function readLockFile(profile) {
  let raw;
  try {
    raw = fs.readFileSync(lockFilePath(profile), 'utf8');
  } catch (_) {
    return null;
  }
  const field = (k) => {
    const m = raw.match(new RegExp('^\\s*' + k + '\\s*:\\s*(.*)$', 'mi'));
    return m ? m[1].trim() : '';
  };
  return {
    failedAttempts: parseInt(field('failedAttempts'), 10) || 0,
    locked: parseInt(field('locked'), 10) || 0,
  };
}

function writeLockFile(profile, failedAttempts, locked) {
  try {
    if (!fs.existsSync(LOCK_DIR)) fs.mkdirSync(LOCK_DIR, { recursive: true });
    fs.writeFileSync(
      lockFilePath(profile),
      `account: ${profile.name}\n` +
        `id: ${profile.id}\n` +
        `failedAttempts: ${failedAttempts}\n` +
        `locked: ${locked}\n` +
        `updatedAt: ${new Date().toISOString()}\n\n` +
        `# This account is locked (no logins accepted) whenever "locked" is not 0.\n` +
        `# To unlock: set locked to 0 (or delete this file) and save. The player can then try again.\n`,
    );
  } catch (e) {
    console.error('Could not write account lock file:', e.message);
  }
}

function removeLockFile(profile) {
  try {
    fs.unlinkSync(lockFilePath(profile));
  } catch (_) {}
}

// Is the account currently hard-locked? Honors an owner manual unlock: when a
// previously-locked file is edited to locked:0, clear it for a fresh start.
// (A locked:0 file with attempts still below the limit is the normal counting
// state and must be left alone, or the failure counter would never accumulate.)
function accountLocked(profile) {
  const lock = readLockFile(profile);
  if (!lock) return false;
  if (lock.locked !== 0) return true;
  if (lock.failedAttempts >= MAX_PIN_TRIES) removeLockFile(profile); // owner reset
  return false;
}

// Record a wrong PIN; lock the account once it reaches the limit. Returns true
// if the account is now locked.
function recordPinFailure(profile) {
  const lock = readLockFile(profile);
  const fails = ((lock && lock.failedAttempts) || 0) + 1;
  const locked = fails >= MAX_PIN_TRIES ? 1 : 0;
  writeLockFile(profile, fails, locked);
  return !!locked;
}

function clearPinFailures(profile) {
  removeLockFile(profile);
}

function pruneSessions() {
  const now = Date.now();
  const s = state.sessions || (state.sessions = {});
  for (const [token, sess] of Object.entries(s)) {
    if (!sess || sess.expires < now) delete s[token];
  }
}

// Issue a session token for a profile. Many tokens may map to one profile
// (co-op partners on a shared profile, or one person across several devices).
function createSession(profileId) {
  const token = crypto.randomBytes(32).toString('base64url');
  state.sessions[token] = { profileId, expires: Date.now() + SESSION_TTL_MS };
  saveState();
  return token;
}

function sessionProfileId(token) {
  const sess = token && state.sessions && state.sessions[token];
  if (!sess) return null;
  if (sess.expires < Date.now()) {
    delete state.sessions[token];
    return null;
  }
  return sess.profileId;
}

function bearerToken(req) {
  const h = req.headers['authorization'] || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

// May the caller act as this profile? Open profiles are always allowed;
// protected ones need a valid session token bound to that profile.
function authorizedFor(req, profile) {
  if (!profileIsProtected(profile)) return true;
  return sessionProfileId(bearerToken(req)) === profile.id;
}

// Stored credential <-> library shape. The public key is a Uint8Array, which
// JSON can't hold, so it's kept base64url and rehydrated to a Buffer on use.
function storeCredential(profile, cred) {
  profile.credentials = profile.credentials || [];
  profile.credentials.push({
    id: cred.id, // base64url string
    publicKey: Buffer.from(cred.publicKey).toString('base64url'),
    counter: cred.counter || 0,
    transports: cred.transports || [],
    addedAt: new Date().toISOString(),
  });
}
function credentialForLib(stored) {
  return {
    id: stored.id,
    publicKey: Buffer.from(stored.publicKey, 'base64url'),
    counter: stored.counter || 0,
    transports: stored.transports || [],
  };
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
      profiles: Object.values(state.profiles).map((x) => ({
        id: x.id,
        name: x.name,
        protected: profileIsProtected(x),
        hasPasskey: !!(x.credentials && x.credentials.length),
        hasPin: !!x.pinHash,
        locked: accountLocked(x),
      })),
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
    if (!authorizedFor(req, profile)) return sendJSON(res, 401, { error: 'Locked — unlock this account to play' });
    return sendJSON(res, 200, { board: boardView(profile) });
  }

  if (method === 'POST' && p === '/api/new-game') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    if (!authorizedFor(req, profile)) return sendJSON(res, 401, { error: 'Locked — unlock this account to play' });
    return sendJSON(res, 200, { board: newGame(profile) });
  }

  if (method === 'POST' && p === '/api/guess') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    if (!authorizedFor(req, profile)) return sendJSON(res, 401, { error: 'Locked — unlock this account to play' });
    const result = submitGuess(profile, body.guess);
    if (result.error) return sendJSON(res, result.code || 400, { error: result.error });
    return sendJSON(res, 200, { board: result });
  }

  if (method === 'GET' && p === '/api/log') {
    const profile = getProfileOr404(res, url.searchParams.get('profileId'));
    if (!profile) return;
    if (!authorizedFor(req, profile)) return sendJSON(res, 401, { error: 'Locked — unlock this account to view its games' });
    return sendJSON(res, 200, { entries: [...profile.log].reverse().map(logEntryView) });
  }

  if (method === 'GET' && p === '/api/leaderboard') {
    return sendJSON(res, 200, { players: buildLeaderboard() });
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

  // --- Passkey: register (claim/secure a profile, or add another device) ---

  if (method === 'POST' && p === '/api/auth/register/begin') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    // Adding a passkey to an already-protected profile requires being its owner.
    if (profileIsProtected(profile) && !authorizedFor(req, profile)) {
      return sendJSON(res, 401, { error: 'Unlock this account before adding another device' });
    }
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: RP_ID,
      userName: profile.name,
      userDisplayName: profile.name,
      userID: Buffer.from(profile.id),
      attestationType: 'none',
      excludeCredentials: (profile.credentials || []).map((c) => ({ id: c.id, transports: c.transports })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    setChallenge(profile.id, 'register', options.challenge);
    return sendJSON(res, 200, options);
  }

  if (method === 'POST' && p === '/api/auth/register/finish') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    if (profileIsProtected(profile) && !authorizedFor(req, profile)) {
      return sendJSON(res, 401, { error: 'Unlock this account before adding another device' });
    }
    const expectedChallenge = takeChallenge(profile.id, 'register');
    if (!expectedChallenge) return sendJSON(res, 400, { error: 'Registration timed out — try again' });
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge,
        expectedOrigin: RP_ORIGIN,
        expectedRPID: RP_ID,
        requireUserVerification: true,
      });
    } catch (e) {
      return sendJSON(res, 400, { error: 'Could not verify passkey: ' + e.message });
    }
    if (!verification.verified || !verification.registrationInfo) {
      return sendJSON(res, 400, { error: 'Passkey registration failed verification' });
    }
    storeCredential(profile, verification.registrationInfo.credential);
    saveState();
    const token = createSession(profile.id);
    return sendJSON(res, 200, { token, profileId: profile.id, name: profile.name });
  }

  // --- Passkey: authenticate (unlock a protected profile) ---

  if (method === 'POST' && p === '/api/auth/login/begin') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    if (!profileIsProtected(profile)) return sendJSON(res, 400, { error: 'This account has no passkey yet' });
    if (accountLocked(profile)) {
      return sendJSON(res, 423, { error: 'Account locked after too many tries — ask the owner to unlock it.' });
    }
    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      allowCredentials: profile.credentials.map((c) => ({ id: c.id, transports: c.transports })),
      userVerification: 'required',
    });
    setChallenge(profile.id, 'auth', options.challenge);
    return sendJSON(res, 200, options);
  }

  if (method === 'POST' && p === '/api/auth/login/finish') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    if (!profileIsProtected(profile)) return sendJSON(res, 400, { error: 'This account has no passkey yet' });
    const expectedChallenge = takeChallenge(profile.id, 'auth');
    if (!expectedChallenge) return sendJSON(res, 400, { error: 'Login timed out — try again' });
    const stored = (profile.credentials || []).find((c) => c.id === (body.response && body.response.id));
    if (!stored) return sendJSON(res, 400, { error: 'Unrecognized passkey for this account' });
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge,
        expectedOrigin: RP_ORIGIN,
        expectedRPID: RP_ID,
        credential: credentialForLib(stored),
        requireUserVerification: true,
      });
    } catch (e) {
      return sendJSON(res, 400, { error: 'Could not verify passkey: ' + e.message });
    }
    if (!verification.verified) return sendJSON(res, 401, { error: 'Passkey did not verify' });
    stored.counter = verification.authenticationInfo.newCounter;
    saveState();
    const token = createSession(profile.id);
    return sendJSON(res, 200, { token, profileId: profile.id, name: profile.name });
  }

  // --- Session helpers ---

  if (method === 'GET' && p === '/api/auth/session') {
    return sendJSON(res, 200, { profileId: sessionProfileId(bearerToken(req)) });
  }

  if (method === 'POST' && p === '/api/auth/logout') {
    const t = bearerToken(req);
    if (t && state.sessions[t]) {
      delete state.sessions[t];
      saveState();
    }
    return sendJSON(res, 200, { ok: true });
  }

  // --- Game PIN: set/change (your own), login, remove ---

  if (method === 'POST' && p === '/api/auth/pin/set') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    // Changing/adding a PIN on a protected profile requires being unlocked first
    // (passkey or current PIN, via a valid session token). An open profile can
    // be claimed by setting a PIN, same as registering its first passkey.
    if (profileIsProtected(profile) && !authorizedFor(req, profile)) {
      return sendJSON(res, 401, { error: 'Unlock this account before changing its PIN' });
    }
    const pin = String(body.pin || '');
    if (pin.length < 4) return sendJSON(res, 400, { error: 'PIN must be at least 4 characters' });
    profile.pinHash = hashPin(pin);
    saveState();
    clearPinFailures(profile);
    const token = createSession(profile.id);
    return sendJSON(res, 200, { token, profileId: profile.id, name: profile.name });
  }

  if (method === 'POST' && p === '/api/auth/pin/login') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    if (!profile.pinHash) return sendJSON(res, 400, { error: 'This account has no PIN' });
    if (accountLocked(profile)) {
      return sendJSON(res, 423, { error: 'Account locked after too many tries — ask the owner to unlock it.' });
    }
    if (!verifyPin(String(body.pin || ''), profile.pinHash)) {
      const nowLocked = recordPinFailure(profile);
      return sendJSON(res, nowLocked ? 423 : 401, {
        error: nowLocked
          ? 'Too many wrong tries — account locked. Ask the owner to unlock it.'
          : 'Wrong PIN',
      });
    }
    clearPinFailures(profile);
    const token = createSession(profile.id);
    return sendJSON(res, 200, { token, profileId: profile.id, name: profile.name });
  }

  if (method === 'POST' && p === '/api/auth/pin/remove') {
    const body = await parseBody(req);
    const profile = getProfileOr404(res, body.profileId);
    if (!profile) return;
    if (!authorizedFor(req, profile)) return sendJSON(res, 401, { error: 'Unlock this account first' });
    delete profile.pinHash;
    saveState();
    clearPinFailures(profile); // removing the PIN clears any associated lock
    return sendJSON(res, 200, { ok: true });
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
  console.log(`Passkey auth: rpID=${RP_ID} origin=${RP_ORIGIN}`);
});
