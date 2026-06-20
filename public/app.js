'use strict';

/* Wurdle front-end. Talks to the server for everything stateful; the answer
   word is never sent to the client until the game is over. */

/* Base URL for the server API.
   - Empty string => same-origin (normal browser / LAN use): requests are relative.
   - The packaged Android app loads its pages from a bundled localhost origin, so
     it injects an absolute "http://<PC-IP>:3000" via config.js (window.WURDLE_API_BASE)
     before this script runs, letting it reach the server on the home network. */
const API_BASE = (typeof window !== 'undefined' && window.WURDLE_API_BASE) || '';

/* Bump this on any front-end change to confirm a live update reached the device
   (shown small at the bottom of the Streak view). */
const APP_VERSION = 'v8';

const KEYBOARD_ROWS = [
  'qwertyuiop'.split(''),
  'asdfghjkl'.split(''),
  ['enter', ...'zxcvbnm'.split(''), 'back'],
];
const STATUS_RANK = { absent: 1, present: 2, correct: 3 };

const els = {
  playerName: document.getElementById('player-name'),
  btnTheme: document.getElementById('btn-theme'),
  btnMenu: document.getElementById('btn-menu'),
  navGame: document.getElementById('nav-game'),
  navStreak: document.getElementById('nav-streak'),
  navReview: document.getElementById('nav-review'),
  navLog: document.getElementById('nav-log'),

  viewSetup: document.getElementById('view-setup'),
  viewGame: document.getElementById('view-game'),
  viewStreak: document.getElementById('view-streak'),
  viewReview: document.getElementById('view-review'),
  viewLog: document.getElementById('view-log'),

  streakContent: document.getElementById('streak-content'),

  profileList: document.getElementById('profile-list'),
  newProfileForm: document.getElementById('new-profile-form'),
  newProfileName: document.getElementById('new-profile-name'),

  board: document.getElementById('board'),
  turnStatus: document.getElementById('turn-status'),
  keyboard: document.getElementById('keyboard'),
  resultBanner: document.getElementById('result-banner'),
  resultText: document.getElementById('result-text'),
  resultDefinition: document.getElementById('result-definition'),
  btnNewGame: document.getElementById('btn-new-game'),

  reviewList: document.getElementById('review-list'),
  logList: document.getElementById('log-list'),
  toast: document.getElementById('toast'),
};

const app = {
  profileId: localStorage.getItem('wurdleProfileId') || null,
  profileName: localStorage.getItem('wurdleProfileName') || null,
  board: null,
  current: '',
  busy: false,
  animateRow: -1,
};

// --------------------------------------------------------------------------
// API helpers
// --------------------------------------------------------------------------

async function api(path, options = {}) {
  const res = await fetch(API_BASE + path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// --------------------------------------------------------------------------
// Toast
// --------------------------------------------------------------------------

let toastTimer = null;
function toast(message, ms = 1600) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
}

// --------------------------------------------------------------------------
// View switching
// --------------------------------------------------------------------------

function showView(name) {
  if (name !== 'game') stopPolling(); // only live-sync the board on the game screen
  els.viewSetup.classList.toggle('hidden', name !== 'setup');
  els.viewGame.classList.toggle('hidden', name !== 'game');
  els.viewStreak.classList.toggle('hidden', name !== 'streak');
  els.viewReview.classList.toggle('hidden', name !== 'review');
  els.viewLog.classList.toggle('hidden', name !== 'log');
}

// --------------------------------------------------------------------------
// Profiles
// --------------------------------------------------------------------------

async function openSetup() {
  const data = await api('/api/profiles');
  els.profileList.innerHTML = '';

  if (!data.profiles.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'No players yet — add one to start.';
    els.profileList.appendChild(p);
  }

  for (const profile of data.profiles) {
    const btn = document.createElement('button');
    btn.className = 'profile-btn';
    btn.innerHTML = `<span>${escapeHtml(profile.name)}</span><span class="meta">play</span>`;
    btn.addEventListener('click', () => selectProfile(profile.id, profile.name));
    els.profileList.appendChild(btn);
  }

  showView('setup');
}

function selectProfile(id, name) {
  app.profileId = id;
  app.profileName = name;
  localStorage.setItem('wurdleProfileId', id);
  localStorage.setItem('wurdleProfileName', name);
  els.playerName.textContent = name;
  startGameView();
}

els.newProfileForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = els.newProfileName.value.trim();
  if (!name) return;
  try {
    const profile = await api('/api/profiles', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
    els.newProfileName.value = '';
    selectProfile(profile.id, profile.name);
  } catch (err) {
    toast(err.message);
  }
});

// --------------------------------------------------------------------------
// Game
// --------------------------------------------------------------------------

async function startGameView() {
  showView('game');
  els.playerName.textContent = app.profileName || 'Player';
  app.current = '';
  app.animateRow = -1;
  try {
    const data = await api(`/api/active?profileId=${encodeURIComponent(app.profileId)}`);
    if (data.board) {
      app.board = data.board;
    } else {
      const created = await api('/api/new-game', {
        method: 'POST',
        body: JSON.stringify({ profileId: app.profileId }),
      });
      app.board = created.board;
    }
    renderBoard();
    renderKeyboard();
    updateResultBanner();
    updateTurnStatus();
    if (app.board && app.board.status === 'playing') startPolling();
    else stopPolling();
  } catch (err) {
    // Stored profile no longer exists on this server — go back to setup.
    toast(err.message);
    openSetup();
  }
}

async function newGame() {
  if (app.busy) return;
  app.busy = true;
  try {
    const created = await api('/api/new-game', {
      method: 'POST',
      body: JSON.stringify({ profileId: app.profileId }),
    });
    app.board = created.board;
    app.current = '';
    app.animateRow = -1;
    renderBoard();
    renderKeyboard();
    updateResultBanner();
    updateTurnStatus();
    startPolling();
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
}

function isPlaying() {
  return app.board && app.board.status === 'playing';
}

function renderBoard() {
  const { maxGuesses, wordLength, guesses } = app.board;
  els.board.innerHTML = '';

  for (let r = 0; r < maxGuesses; r++) {
    const row = document.createElement('div');
    row.className = 'row';

    const submitted = guesses[r];
    const isCurrentRow = !submitted && r === guesses.length && isPlaying();

    for (let c = 0; c < wordLength; c++) {
      const tile = document.createElement('div');
      tile.className = 'tile';

      if (submitted) {
        tile.textContent = submitted.guess[c];
        tile.classList.add('filled', submitted.result[c]);
      } else if (isCurrentRow && c < app.current.length) {
        tile.textContent = app.current[c];
        tile.classList.add('filled');
      }
      row.appendChild(tile);
    }

    if (submitted && r === app.animateRow) row.classList.add('reveal');
    els.board.appendChild(row);
  }
  app.animateRow = -1;
}

function keyStates() {
  const states = {};
  for (const { guess, result } of app.board.guesses) {
    for (let i = 0; i < guess.length; i++) {
      const letter = guess[i];
      const status = result[i];
      if (!states[letter] || STATUS_RANK[status] > STATUS_RANK[states[letter]]) {
        states[letter] = status;
      }
    }
  }
  return states;
}

function renderKeyboard() {
  const states = keyStates();
  els.keyboard.innerHTML = '';

  for (const rowKeys of KEYBOARD_ROWS) {
    const row = document.createElement('div');
    row.className = 'kb-row';

    for (const key of rowKeys) {
      const btn = document.createElement('button');
      btn.className = 'key';
      if (key === 'enter' || key === 'back') {
        btn.classList.add('wide');
        btn.textContent = key === 'enter' ? 'Enter' : '⌫';
      } else {
        btn.textContent = key;
        if (states[key]) btn.classList.add(states[key]);
      }
      btn.addEventListener('click', () => handleKey(key));
      row.appendChild(btn);
    }
    els.keyboard.appendChild(row);
  }
}

function handleKey(key) {
  if (!isPlaying() || app.busy) return;

  if (key === 'enter') return submitGuess();
  if (key === 'back') {
    app.current = app.current.slice(0, -1);
    return renderBoard();
  }
  if (/^[a-z]$/.test(key) && app.current.length < app.board.wordLength) {
    app.current += key;
    renderBoard();
  }
}

function shakeCurrentRow() {
  const row = els.board.children[app.board.guesses.length];
  if (!row) return;
  row.classList.add('shake');
  setTimeout(() => row.classList.remove('shake'), 450);
}

async function submitGuess() {
  if (app.busy || !isPlaying()) return;
  if (app.current.length < app.board.wordLength) {
    shakeCurrentRow();
    toast('Not enough letters');
    return;
  }

  app.busy = true;
  const guess = app.current;
  try {
    const data = await api('/api/guess', {
      method: 'POST',
      body: JSON.stringify({ profileId: app.profileId, guess }),
    });
    app.animateRow = data.board.guesses.length - 1;
    app.board = data.board;
    app.current = '';
    renderBoard();

    // Colour the keyboard only after the flip animation finishes. Keep `busy`
    // set until then so live-sync polling can't redraw the board mid-animation.
    setTimeout(() => {
      renderKeyboard();
      updateResultBanner();
      updateTurnStatus();
      if (app.board.status !== 'playing') stopPolling();
      app.busy = false;
    }, app.board.wordLength * 180 + 360);
  } catch (err) {
    shakeCurrentRow();
    if (err.status === 422) {
      // Not a real word — reject it: shake the row, then clear it to try again.
      toast('Not in the word list');
      setTimeout(() => {
        app.current = '';
        renderBoard();
        app.busy = false;
      }, 450);
    } else {
      toast(err.message);
      app.busy = false;
    }
  }
}

function updateResultBanner() {
  const playing = isPlaying();
  // Once the game is over, hide the on-screen keyboard so the result text and the
  // "New game" button sit together with nothing below them to reach past.
  els.keyboard.classList.toggle('hidden', !playing);

  if (playing) {
    els.resultBanner.classList.add('hidden');
    return;
  }

  const won = app.board.status === 'won';
  const n = app.board.guesses.length;
  const streak = app.board.streak;
  els.resultText.textContent = won
    ? `Solved in ${n} ${n === 1 ? 'guess' : 'guesses'}! 🎉${streak ? `  ·  🔥 ${streak}` : ''}`
    : `Out of guesses — the word was ${app.board.answer.toUpperCase()}. Streak reset.`;

  els.resultBanner.classList.remove('hidden');

  if (app.board.definition) {
    renderDefinition(els.resultDefinition, app.board.definition);
  } else {
    loadDefinitionInto(els.resultDefinition, app.board.answer);
  }
}

// --------------------------------------------------------------------------
// Definitions
// --------------------------------------------------------------------------

function renderDefinition(container, def) {
  const word = def.word || '';
  // Tapping the word opens a Google Images search for it (external browser).
  const imagesUrl = 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(word);
  // Each "similar" word links to a "define <word>" search.
  const defineUrl = (w) =>
    'https://www.google.com/search?q=' + encodeURIComponent('define ' + w);

  const m = def.mandarin;
  const hasZh = !!(m && (m.zh || m.pinyin));

  // New multi-sense shape; fall back to the legacy flat fields if absent.
  const senses =
    def.senses && def.senses.length
      ? def.senses
      : [{ pos: def.partOfSpeech, definition: def.definition, examples: def.examples || [], similar: [] }];

  const wordEl = word
    ? `<a class="def-word" href="${imagesUrl}" target="_blank" rel="noopener noreferrer" title="See images of “${escapeHtml(word)}”">${escapeHtml(word)}</a>`
    : '';
  // Toggle button lives on the same line as the word, far right.
  const toggleEl = hasZh
    ? `<button type="button" class="def-toggle" data-lang="en">中文</button>`
    : '';
  const head =
    '<div class="def-head">' +
    `<span class="def-head-main">${wordEl}</span>` +
    toggleEl +
    '</div>';

  // One block per part-of-speech sense: (pos) + definition + examples + similar.
  const senseHtml = senses
    .map((s) => {
      const pos = s.pos ? `<span class="def-pos">${escapeHtml(s.pos)}</span>` : '';
      const examples = (s.examples || [])
        .slice(0, 3)
        .map((x) => `<li>${escapeHtml(x)}</li>`)
        .join('');
      const similar =
        s.similar && s.similar.length
          ? '<div class="def-similar"><span class="def-similar-label">Similar:</span> ' +
            s.similar
              .map(
                (w) =>
                  `<a href="${defineUrl(w)}" target="_blank" rel="noopener noreferrer">${escapeHtml(w)}</a>`,
              )
              .join(', ') +
            '</div>'
          : '';
      return (
        '<div class="def-sense">' +
        pos +
        `<div class="definition">${escapeHtml(s.definition || '')}</div>` +
        (examples ? `<ul>${examples}</ul>` : '') +
        similar +
        '</div>'
      );
    })
    .join('');

  const enBody = '<div class="def-en">' + senseHtml + '</div>';

  const zhBody = hasZh
    ? '<div class="def-zh hidden">' +
      (m.zh ? `<div class="zh-text">${escapeHtml(m.zh)}</div>` : '') +
      (m.pinyin ? `<div class="zh-pinyin">${escapeHtml(m.pinyin)}</div>` : '') +
      '</div>'
    : '';

  container.innerHTML = head + enBody + zhBody;

  if (hasZh) {
    const btn = container.querySelector('.def-toggle');
    const en = container.querySelector('.def-en');
    const zh = container.querySelector('.def-zh');
    btn.addEventListener('click', () => {
      const showingEn = btn.dataset.lang === 'en';
      en.classList.toggle('hidden', showingEn);
      zh.classList.toggle('hidden', !showingEn);
      btn.dataset.lang = showingEn ? 'zh' : 'en';
      btn.textContent = showingEn ? 'EN' : '中文';
    });
  }
}

async function loadDefinitionInto(container, word) {
  container.innerHTML = '<span class="spinner">Looking up the definition…</span>';
  try {
    const data = await api(`/api/define?word=${encodeURIComponent(word)}`);
    renderDefinition(container, data.definition);
  } catch (err) {
    container.innerHTML = `<span class="spinner">${escapeHtml(err.message)}</span>`;
  }
}

// --------------------------------------------------------------------------
// Review
// --------------------------------------------------------------------------

async function openReview() {
  showView('review');
  els.reviewList.innerHTML = '<p class="spinner">Loading…</p>';
  try {
    const data = await api(`/api/review?profileId=${encodeURIComponent(app.profileId)}`);
    if (!data.words.length) {
      els.reviewList.innerHTML =
        '<p class="empty">No words yet. Finish a game and they\'ll show up here.</p>';
      return;
    }
    els.reviewList.innerHTML = '';
    for (const w of data.words) els.reviewList.appendChild(reviewCard(w));
  } catch (err) {
    els.reviewList.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
  }
}

function reviewCard(w) {
  const card = document.createElement('div');
  card.className = 'card';

  const badge = w.learned
    ? '<span class="badge learned">learned ✓</span>'
    : '<span class="badge missed">not yet</span>';

  card.innerHTML =
    `<div class="card-head">` +
    `<span class="card-word">${escapeHtml(w.word)}</span>${badge}</div>`;

  const defBox = document.createElement('div');
  defBox.className = 'def-box';
  card.appendChild(defBox);

  if (w.definition) {
    renderDefinition(defBox, w.definition);
  } else {
    defBox.innerHTML = '<span class="spinner">No definition available for this word.</span>';
  }

  if (w.lastPlayedAt) {
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `Last played ${formatDate(w.lastPlayedAt)}`;
    card.appendChild(meta);
  }
  return card;
}

// --------------------------------------------------------------------------
// Live sync (co-op): poll the shared board so a partner's guess appears
// automatically — no need to leave and re-enter the screen.
// --------------------------------------------------------------------------

let polling = false;
let pollTimer = null;

function startPolling() {
  if (polling) return;
  polling = true;
  scheduleNextPoll(0); // poll right away, then on an interval
}

function stopPolling() {
  polling = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

// Self-rescheduling (not setInterval): the next poll is queued only after the
// current one settles, so a slow request on cellular can't stack up overlapping
// polls and let an older response clobber a newer board.
function scheduleNextPoll(delay) {
  if (!polling) return;
  pollTimer = setTimeout(runPoll, delay);
}

async function runPoll() {
  if (!polling) return;

  if (app.board && app.board.status !== 'playing') {
    stopPolling(); // game's over — nothing left to sync
    return;
  }

  const onGameScreen = !els.viewGame.classList.contains('hidden');
  const ready = app.profileId && app.board && app.board.status === 'playing';
  if (onGameScreen && ready && !document.hidden && !app.busy) {
    try {
      await pollOnce();
    } catch (_) {
      /* transient drop (Tailscale/DERP/cellular) — ignore; keep looping */
    }
  }
  scheduleNextPoll(2000);
}

async function pollOnce() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000); // don't let a hung request wedge the loop
  let data;
  try {
    data = await api(`/api/active?profileId=${encodeURIComponent(app.profileId)}`, {
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  const b = data && data.board;
  if (!b || app.busy) return; // a local guess started mid-poll — let it win

  const prev = app.board ? app.board.guesses.length : 0;
  const grew = b.guesses.length > prev;
  const statusChanged = !app.board || b.status !== app.board.status;
  if (!grew && !statusChanged) return; // nothing new since last look

  app.animateRow = grew ? b.guesses.length - 1 : -1;
  app.board = b;
  renderBoard();
  renderKeyboard();
  updateResultBanner();
  updateTurnStatus();

  if (b.status === 'won') {
    toast('Solved it together! 🎉', 3000);
    stopPolling();
  } else if (b.status === 'lost') {
    toast(`Out of guesses — it was ${b.answer.toUpperCase()}`, 3000);
    stopPolling();
  } else if (grew) {
    const last = b.guesses[b.guesses.length - 1].guess.toUpperCase();
    toast(`Partner played "${last}" — your turn!`, 2600);
  }
}

function updateTurnStatus() {
  if (!els.turnStatus) return;
  if (app.board && app.board.status === 'playing') {
    els.turnStatus.textContent =
      "🟢 Live — take turns; the other player's guesses appear here automatically";
    els.turnStatus.classList.remove('hidden');
  } else {
    els.turnStatus.classList.add('hidden');
  }
}

// --------------------------------------------------------------------------
// Streak
// --------------------------------------------------------------------------

async function openStreak() {
  showView('streak');
  els.streakContent.innerHTML = '<p class="spinner">Loading…</p>';
  try {
    const data = await api(`/api/stats?profileId=${encodeURIComponent(app.profileId)}`);
    renderStreak(data.stats);
  } catch (err) {
    els.streakContent.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
  }
}

function versionTag() {
  return `<div class="streak-version">Wurdle · live · ${escapeHtml(APP_VERSION)}</div>`;
}

function startOfDay(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

// Group items into ordered buckets by a key, preserving first-seen order.
function groupByOrdered(items, keyFn) {
  const map = new Map();
  for (const it of items) {
    const k = keyFn(it);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(it);
  }
  return map;
}

// "Today" / "Yesterday" for the two most recent days, otherwise a full date.
function dayHeading(date) {
  const d = startOfDay(date);
  const diff = Math.round((startOfDay(new Date()) - d) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

// One finished game: word + outcome badge on the left, time on the right.
function streakGameRow(g) {
  const badge =
    g.result === 'won'
      ? '<span class="badge won">solved</span>'
      : '<span class="badge lost">missed</span>';
  let time = '';
  try {
    time = new Date(g.playedAt).toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch (_) {}
  return (
    `<div class="streak-game">` +
    `<div class="sg-left"><span class="sg-word">${escapeHtml(g.word)}</span>${badge}</div>` +
    `<span class="sg-meta">${escapeHtml(time)}</span>` +
    `</div>`
  );
}

// A run of games (newest first) split into per-day groups, each with a heading.
function dayGroupsHtml(games) {
  const byDay = groupByOrdered(games, (g) => startOfDay(new Date(g.playedAt)).getTime());
  let html = '';
  for (const [, dayGames] of byDay) {
    html +=
      `<div class="day-group">` +
      `<div class="day-label">${escapeHtml(dayHeading(new Date(dayGames[0].playedAt)))}</div>` +
      dayGames.map(streakGameRow).join('') +
      `</div>`;
  }
  return html;
}

function gameCount(n) {
  return `<span class="acc-count">${n} ${n === 1 ? 'game' : 'games'}</span>`;
}

// Older games (newest first) nested as year ▸ month ▸ day. The newest year and
// its newest month start expanded; everything else is collapsed.
function olderAccordionsHtml(games) {
  const byYear = groupByOrdered(games, (g) => new Date(g.playedAt).getFullYear());
  let html = '';
  let firstYear = true;
  for (const [year, yearGames] of byYear) {
    html +=
      `<details class="acc"${firstYear ? ' open' : ''}>` +
      `<summary><span class="acc-title">${year}</span>${gameCount(yearGames.length)}</summary>` +
      `<div class="acc-body">`;

    const byMonth = groupByOrdered(yearGames, (g) => new Date(g.playedAt).getMonth());
    let firstMonth = true;
    for (const [, monthGames] of byMonth) {
      const monthLabel = new Date(monthGames[0].playedAt).toLocaleDateString(undefined, {
        month: 'long',
      });
      html +=
        `<details class="acc"${firstYear && firstMonth ? ' open' : ''}>` +
        `<summary><span class="acc-title">${escapeHtml(monthLabel)}</span>${gameCount(
          monthGames.length
        )}</summary>` +
        `<div class="acc-body">${dayGroupsHtml(monthGames)}</div>` +
        `</details>`;
      firstMonth = false;
    }

    html += `</div></details>`;
    firstYear = false;
  }
  return html;
}

function renderStreak(stats) {
  const { current, best, totalPlayed, totalWon, history } = stats;

  if (!totalPlayed) {
    els.streakContent.innerHTML =
      '<p class="empty">No games yet. Solve a word to start your streak. 🔥</p>' + versionTag();
    return;
  }

  const winRate = Math.round((totalWon / totalPlayed) * 100);
  const flame = current > 0 ? '🔥' : '💤';
  const hero =
    `<div class="streak-hero">` +
    `<div class="streak-flame">${flame}</div>` +
    `<div class="streak-count">${current}</div>` +
    `<div class="streak-label">${current === 1 ? 'win in a row' : 'wins in a row'}</div>` +
    `<div class="streak-stats">Best: ${best} · Solved ${totalWon}/${totalPlayed} (${winRate}%)</div>` +
    `</div>`;

  // Newest first.
  const games = history
    .slice()
    .sort((a, b) => new Date(b.playedAt) - new Date(a.playedAt));

  // Recent = the last 3 calendar days (today, yesterday, the day before);
  // anything older is tucked into the accordions.
  const cutoff = startOfDay(new Date());
  cutoff.setDate(cutoff.getDate() - 2);
  const recent = [];
  const older = [];
  for (const g of games) {
    if (startOfDay(new Date(g.playedAt)) >= cutoff) recent.push(g);
    else older.push(g);
  }

  let html = hero;

  html +=
    `<div class="streak-section">` +
    `<h3 class="streak-h">Recent</h3>` +
    (recent.length
      ? dayGroupsHtml(recent)
      : '<p class="empty-sm">Nothing in the last 3 days.</p>') +
    `</div>`;

  if (older.length) {
    html +=
      `<div class="streak-section">` +
      `<h3 class="streak-h">Earlier</h3>` +
      olderAccordionsHtml(older) +
      `</div>`;
  }

  html += versionTag();
  els.streakContent.innerHTML = html;
}

// --------------------------------------------------------------------------
// Log
// --------------------------------------------------------------------------

async function openLog() {
  showView('log');
  els.logList.innerHTML = '<p class="spinner">Loading…</p>';
  try {
    const data = await api(`/api/log?profileId=${encodeURIComponent(app.profileId)}`);
    if (!data.entries.length) {
      els.logList.innerHTML = '<p class="empty">No games played yet.</p>';
      return;
    }
    els.logList.innerHTML = '';
    for (const entry of data.entries) els.logList.appendChild(logCard(entry));
  } catch (err) {
    els.logList.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
  }
}

function logCard(entry) {
  const card = document.createElement('div');
  card.className = 'card';
  const won = entry.result === 'won';
  const badge = won
    ? `<span class="badge won">solved in ${entry.guessCount}</span>`
    : '<span class="badge lost">missed</span>';
  card.innerHTML =
    `<div class="card-head">` +
    `<span class="card-word">${escapeHtml(entry.word)}</span>${badge}</div>` +
    `<div class="meta">${formatDate(entry.playedAt)} · guesses: ${entry.guesses
      .map((g) => escapeHtml(g))
      .join(', ')}</div>`;
  return card;
}

// --------------------------------------------------------------------------
// Utilities
// --------------------------------------------------------------------------

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);
}

function formatDate(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch (_) {
    return iso;
  }
}

// --------------------------------------------------------------------------
// Theme (light / dark)
// --------------------------------------------------------------------------

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
  try {
    localStorage.setItem('wurdleTheme', t);
  } catch (_) {}
  // Button shows the theme you'd switch TO.
  if (els.btnTheme) els.btnTheme.textContent = t === 'dark' ? '☀️' : '🌙';
  // Keep the native status-bar colour in step with the theme.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'light' ? '#ffffff' : '#121213');
}

function toggleTheme() {
  applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}

// --------------------------------------------------------------------------
// Wiring
// --------------------------------------------------------------------------

// Reflect the theme the no-flash head script already applied, then let the
// button toggle it.
applyTheme(currentTheme());
els.btnTheme.addEventListener('click', toggleTheme);

els.btnMenu.addEventListener('click', openSetup);
els.navGame.addEventListener('click', () => {
  if (app.profileId) startGameView();
  else openSetup();
});
els.navStreak.addEventListener('click', () => {
  if (app.profileId) openStreak();
  else openSetup();
});
els.navReview.addEventListener('click', () => {
  if (app.profileId) openReview();
  else openSetup();
});
els.navLog.addEventListener('click', () => {
  if (app.profileId) openLog();
  else openSetup();
});
els.btnNewGame.addEventListener('click', newGame);

document.addEventListener('keydown', (e) => {
  if (els.viewGame.classList.contains('hidden')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Enter') handleKey('enter');
  else if (e.key === 'Backspace') handleKey('back');
  else if (/^[a-zA-Z]$/.test(e.key)) handleKey(e.key.toLowerCase());
});

// Pause syncing while the app is backgrounded; on return, resume and refresh
// immediately (this replaces the old "navigate away and back" trick, and will
// announce any guess the partner made while you were away).
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopPolling();
  } else if (!els.viewGame.classList.contains('hidden') && app.board && app.board.status === 'playing') {
    startPolling();
  }
});

// --------------------------------------------------------------------------
// Boot
// --------------------------------------------------------------------------

(async function init() {
  let data = null;
  try {
    data = await api('/api/profiles');
  } catch (_) {
    /* server unreachable — fall through to setup, which will surface it */
  }

  const known = data && data.profiles.some((p) => p.id === app.profileId);
  if (app.profileId && known) {
    els.playerName.textContent = app.profileName || 'Player';
    startGameView();
  } else {
    openSetup();
  }
})();
