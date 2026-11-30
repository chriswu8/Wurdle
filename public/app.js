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
const APP_VERSION = 'v15';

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
  navLog: document.getElementById('nav-log'),

  viewSetup: document.getElementById('view-setup'),
  viewGame: document.getElementById('view-game'),
  viewStreak: document.getElementById('view-streak'),
  viewLog: document.getElementById('view-log'),

  leaderboard: document.getElementById('leaderboard'),
  streakDetail: document.getElementById('streak-detail'),
  streakFoot: document.getElementById('streak-foot'),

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

  logList: document.getElementById('log-list'),
  toast: document.getElementById('toast'),
};

const app = {
  profileId: localStorage.getItem('wurdleProfileId') || null,
  profileName: localStorage.getItem('wurdleProfileName') || null,
  board: null,
  // The row being typed, one slot per column ('' = empty). Slots can be filled
  // out of order: tapping a tile selects it (`edit`) so the next letter lands
  // there, e.g. to change one letter without retyping the ones after it.
  current: [],
  edit: null, // { row, col } of the selected tile in the current row, or null
  busy: false,
  animateRow: -1,
};

// --------------------------------------------------------------------------
// API helpers
// --------------------------------------------------------------------------

async function api(path, options = {}) {
  // `authProfile` selects whose session token to send (defaults to the current
  // player); it's stripped before reaching fetch.
  const { authProfile, ...fetchOpts } = options;
  const pid = authProfile !== undefined ? authProfile : app.profileId;
  const token = pid ? getToken(pid) : null;
  const res = await fetch(API_BASE + path, {
    ...fetchOpts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(fetchOpts.headers || {}),
    },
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
// Passkey auth (WebAuthn)
//
// A profile becomes "protected" once it has a passkey; entering or playing it
// then needs a session token obtained by a biometric ceremony. Tokens live in
// localStorage per profile. Unprotected profiles need nothing (opt-in).
// --------------------------------------------------------------------------

const WA = typeof window !== 'undefined' ? window.SimpleWebAuthnBrowser : null;

function tokenKey(id) {
  return 'wurdleToken:' + id;
}
function getToken(id) {
  try {
    return localStorage.getItem(tokenKey(id));
  } catch (_) {
    return null;
  }
}
function setToken(id, t) {
  try {
    if (t) localStorage.setItem(tokenKey(id), t);
    else localStorage.removeItem(tokenKey(id));
  } catch (_) {}
}

function passkeysSupported() {
  return !!(WA && WA.browserSupportsWebAuthn());
}

function isCancel(err) {
  return !!(
    err &&
    (err.name === 'NotAllowedError' ||
      err.code === 'ERROR_CEREMONY_ABORTED' ||
      /abort|cancel|not allowed/i.test(err.message || ''))
  );
}

// Register a passkey for a profile (claim/secure it, or add another device).
// Stores and returns the new session token; throws on failure/cancel.
async function registerPasskey(profileId) {
  const opts = await api('/api/auth/register/begin', {
    method: 'POST',
    body: JSON.stringify({ profileId }),
    authProfile: profileId,
  });
  const attResp = await WA.startRegistration({ optionsJSON: opts });
  const res = await api('/api/auth/register/finish', {
    method: 'POST',
    body: JSON.stringify({ profileId, response: attResp }),
    authProfile: profileId,
  });
  setToken(profileId, res.token);
  return res.token;
}

// Authenticate (unlock) a protected profile. Stores and returns the token.
async function loginPasskey(profileId) {
  const opts = await api('/api/auth/login/begin', {
    method: 'POST',
    body: JSON.stringify({ profileId }),
  });
  const assertion = await WA.startAuthentication({ optionsJSON: opts });
  const res = await api('/api/auth/login/finish', {
    method: 'POST',
    body: JSON.stringify({ profileId, response: assertion }),
  });
  setToken(profileId, res.token);
  return res.token;
}

// Unlock with a game PIN. Returns true on success.
async function loginPin(profileId) {
  const pin = await showPinModal({
    title: 'Enter your game PIN',
    message: 'Unlock this account to play.',
    confirm: 'Unlock',
  });
  if (pin == null) return false;
  try {
    const res = await api('/api/auth/pin/login', {
      method: 'POST',
      body: JSON.stringify({ profileId, pin }),
    });
    setToken(profileId, res.token);
    return true;
  } catch (err) {
    toast(err.message || 'Wrong PIN');
    return false;
  }
}

// api() wrapper for gated endpoints: a 401 (missing/expired token) prompts a
// re-unlock with whatever method the account uses, then retries once.
async function gatedApi(path, options = {}) {
  try {
    return await api(path, options);
  } catch (err) {
    if (err.status === 401 && app.profileId) {
      const data = await api('/api/profiles').catch(() => null);
      const profile = data && data.profiles.find((p) => p.id === app.profileId);
      if (profile && (await unlockProfile(profile))) return await api(path, options);
    }
    throw err;
  }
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
  closeWordPopover();
  if (name !== 'game') stopPolling(); // only live-sync the board on the game screen
  els.viewSetup.classList.toggle('hidden', name !== 'setup');
  els.viewGame.classList.toggle('hidden', name !== 'game');
  els.viewStreak.classList.toggle('hidden', name !== 'streak');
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
    const row = document.createElement('div');
    row.className = 'profile-row';

    const btn = document.createElement('button');
    btn.className = 'profile-btn';
    btn.innerHTML = `<span>${escapeHtml(profile.name)}</span><span class="meta">${
      profile.locked ? '🔒 locked' : profile.protected ? '🔒 unlock' : 'play'
    }</span>`;
    btn.addEventListener('click', () => enterProfile(profile));
    row.appendChild(btn);

    // Protected → security settings (⚙, incl. change PIN); open → protect (🔓).
    const sec = document.createElement('button');
    sec.className = 'secure-btn';
    sec.textContent = profile.protected ? '⚙' : '🔓';
    sec.title = profile.protected ? 'Security settings' : 'Protect this account';
    sec.setAttribute('aria-label', `${profile.protected ? 'Security settings for' : 'Protect'} ${profile.name}`);
    sec.addEventListener('click', (e) => {
      e.stopPropagation();
      profile.protected ? manageProfile(profile) : secureProfile(profile);
    });
    row.appendChild(sec);

    els.profileList.appendChild(row);
  }

  showView('setup');
}

// Enter a profile, unlocking first if it's protected.
async function enterProfile(profile) {
  if (profile.locked) {
    toast('This account is locked — ask the owner to unlock it.', 2800);
    return;
  }
  if (profile.protected && !(await unlockProfile(profile))) return;
  selectProfile(profile.id, profile.name);
}

// Unlock a protected profile by whatever method it has. Prefers the biometric
// passkey when this device supports it, falling back to the PIN.
async function unlockProfile(profile) {
  if (profile.locked) {
    toast('This account is locked — ask the owner to unlock it.', 2800);
    return false;
  }
  if (profile.hasPasskey && passkeysSupported()) {
    try {
      await loginPasskey(profile.id);
      return true;
    } catch (err) {
      if (profile.hasPin) {
        toast('Use your game PIN instead', 1400);
        return await loginPin(profile.id);
      }
      toast(isCancel(err) ? 'Unlock cancelled' : err.message || 'Could not unlock');
      return false;
    }
  }
  if (profile.hasPin) return await loginPin(profile.id);
  toast('This device can’t unlock this account');
  return false;
}

// Protect an open profile — choose a passkey (if supported) or a game PIN.
async function secureProfile(profile) {
  let method = 'pin';
  if (passkeysSupported()) {
    method = await chooseModal({
      title: `Secure “${profile.name}”`,
      message: 'How do you want to protect this account?',
      options: [
        { key: 'passkey', label: '👆 Face ID / fingerprint' },
        { key: 'pin', label: '🔢 A game PIN' },
      ],
    });
  }
  if (!method) return;
  if (method === 'passkey') {
    try {
      await registerPasskey(profile.id);
      toast(`${profile.name} secured 🔒`, 2200);
      selectProfile(profile.id, profile.name);
    } catch (err) {
      toast(isCancel(err) ? 'Setup cancelled' : err.message || 'Could not set up passkey');
    }
    return;
  }
  const pin = await showPinModal({
    title: `Set a game PIN for “${profile.name}”`,
    message: 'A new secret just for this game — not your phone or computer passcode.',
    confirm: 'Set PIN',
    requireConfirm: true,
  });
  if (pin == null) return;
  try {
    const res = await api('/api/auth/pin/set', {
      method: 'POST',
      body: JSON.stringify({ profileId: profile.id, pin }),
      authProfile: profile.id,
    });
    setToken(profile.id, res.token);
    toast(`${profile.name} secured 🔒`, 2200);
    selectProfile(profile.id, profile.name);
  } catch (err) {
    toast(err.message || 'Could not set PIN');
  }
}

// Security settings for a protected profile: change/set/remove the PIN, add a
// passkey. Requires unlocking the account first.
async function manageProfile(profile) {
  if (!getToken(profile.id) && !(await unlockProfile(profile))) return;
  const action = await chooseModal({
    title: `“${profile.name}” — security`,
    options: [
      { key: 'changepin', label: profile.hasPin ? '🔢 Change game PIN' : '🔢 Set a game PIN' },
      ...(passkeysSupported() && !profile.hasPasskey
        ? [{ key: 'addpasskey', label: '👆 Add Face ID / fingerprint' }]
        : []),
      ...(profile.hasPin ? [{ key: 'removepin', label: '🗑 Remove PIN' }] : []),
    ],
  });
  if (!action) return;
  try {
    if (action === 'changepin') {
      const pin = await showPinModal({
        title: 'Set a new game PIN',
        message: 'A secret just for this game.',
        confirm: 'Save',
        requireConfirm: true,
      });
      if (pin == null) return;
      const res = await api('/api/auth/pin/set', {
        method: 'POST',
        body: JSON.stringify({ profileId: profile.id, pin }),
        authProfile: profile.id,
      });
      setToken(profile.id, res.token);
      toast('PIN updated 🔒');
    } else if (action === 'addpasskey') {
      await registerPasskey(profile.id);
      toast('Passkey added 🔒');
    } else if (action === 'removepin') {
      await api('/api/auth/pin/remove', {
        method: 'POST',
        body: JSON.stringify({ profileId: profile.id }),
        authProfile: profile.id,
      });
      toast('PIN removed');
    }
    openSetup(); // refresh the lock indicators
  } catch (err) {
    toast(isCancel(err) ? 'Cancelled' : err.message || 'Could not update security');
  }
}

// --------------------------------------------------------------------------
// Modals (PIN entry / set, and method choice)
// --------------------------------------------------------------------------

function showPinModal({ title, message, confirm = 'OK', requireConfirm = false }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML =
      '<div class="modal">' +
      '<h3 class="modal-title"></h3>' +
      '<p class="modal-msg"></p>' +
      '<input class="modal-input pin1" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Game PIN" />' +
      (requireConfirm
        ? '<input class="modal-input pin2" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Repeat PIN" />'
        : '') +
      '<div class="modal-err"></div>' +
      '<div class="modal-actions"><button class="modal-cancel">Cancel</button><button class="modal-ok primary"></button></div>' +
      '</div>';
    overlay.querySelector('.modal-title').textContent = title;
    overlay.querySelector('.modal-msg').textContent = message || '';
    overlay.querySelector('.modal-ok').textContent = confirm;
    document.body.appendChild(overlay);

    const pin1 = overlay.querySelector('.pin1');
    const pin2 = overlay.querySelector('.pin2');
    const err = overlay.querySelector('.modal-err');
    setTimeout(() => pin1.focus(), 50);

    const close = (val) => {
      overlay.remove();
      resolve(val);
    };
    const submit = () => {
      const v = pin1.value;
      if (v.length < 4) {
        err.textContent = 'At least 4 characters.';
        return;
      }
      if (requireConfirm && v !== pin2.value) {
        err.textContent = 'The PINs don’t match.';
        return;
      }
      close(v);
    };
    overlay.querySelector('.modal-cancel').addEventListener('click', () => close(null));
    overlay.querySelector('.modal-ok').addEventListener('click', submit);
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close(null);
    });
    pin1.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') (requireConfirm ? pin2.focus() : submit());
    });
    if (pin2) pin2.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
  });
}

function chooseModal({ title, message, options }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML =
      '<div class="modal">' +
      '<h3 class="modal-title"></h3>' +
      '<p class="modal-msg"></p>' +
      '<div class="modal-choices">' +
      options
        .map((o) => `<button class="modal-choice" data-key="${escapeHtml(o.key)}">${escapeHtml(o.label)}</button>`)
        .join('') +
      '</div>' +
      '<div class="modal-actions"><button class="modal-cancel">Cancel</button></div>' +
      '</div>';
    overlay.querySelector('.modal-title').textContent = title;
    overlay.querySelector('.modal-msg').textContent = message || '';
    document.body.appendChild(overlay);

    const close = (val) => {
      overlay.remove();
      resolve(val);
    };
    overlay.querySelectorAll('.modal-choice').forEach((b) =>
      b.addEventListener('click', () => close(b.dataset.key)),
    );
    overlay.querySelector('.modal-cancel').addEventListener('click', () => close(null));
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) close(null);
    });
  });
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
  clearCurrent();
  app.animateRow = -1;
  try {
    const data = await gatedApi(`/api/active?profileId=${encodeURIComponent(app.profileId)}`);
    if (data.board) {
      app.board = data.board;
    } else {
      const created = await gatedApi('/api/new-game', {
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
    const created = await gatedApi('/api/new-game', {
      method: 'POST',
      body: JSON.stringify({ profileId: app.profileId }),
    });
    app.board = created.board;
    clearCurrent();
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

function clearCurrent() {
  app.current = [];
  app.edit = null;
}

function currentWord() {
  const len = app.board.wordLength;
  const letters = Array.from({ length: len }, (_, c) => app.current[c] || '');
  return letters.every(Boolean) ? letters.join('') : null; // null until every slot is filled
}

// Tap a tile in the row being typed to select it (tap again to deselect); the
// next letter typed replaces that tile's letter.
function selectTile(col) {
  if (!isPlaying() || app.busy) return;
  const row = app.board.guesses.length;
  app.edit = app.edit && app.edit.row === row && app.edit.col === col ? null : { row, col };
  renderBoard();
}

function renderBoard() {
  closeWordPopover(); // the board is being rebuilt — any open node popover is stale
  const { maxGuesses, wordLength, guesses } = app.board;
  els.board.innerHTML = '';
  // A selection only lives on the row being typed; drop it once that row is
  // submitted (by us, or by a partner via live sync) or the game ends.
  if (app.edit && (app.edit.row !== guesses.length || !isPlaying())) app.edit = null;

  for (let r = 0; r < maxGuesses; r++) {
    const row = document.createElement('div');
    row.className = 'row';

    const submitted = guesses[r];
    const isCurrentRow = !submitted && r === guesses.length && isPlaying();
    if (isCurrentRow) row.classList.add('current');

    for (let c = 0; c < wordLength; c++) {
      const tile = document.createElement('div');
      tile.className = 'tile';

      if (submitted) {
        tile.textContent = submitted.guess[c];
        tile.classList.add('filled', submitted.result[c]);
      } else if (isCurrentRow) {
        if (app.current[c]) {
          tile.textContent = app.current[c];
          tile.classList.add('filled');
        }
        const selected = !!app.edit && app.edit.col === c;
        tile.classList.toggle('editing', selected);
        tile.setAttribute('role', 'button');
        tile.setAttribute('aria-label', `Letter ${c + 1}${app.current[c] ? `: ${app.current[c]}` : ', empty'}`);
        tile.setAttribute('aria-pressed', String(selected));
        tile.addEventListener('click', () => selectTile(c));
      }
      row.appendChild(tile);
    }

    if (submitted) {
      // A glowing node at the end of each guessed row opens that word's meaning
      // — so every guess is reviewable, not just the answer at the end.
      const node = makeWordNode(submitted.guess);
      // On a freshly-revealed row, hold the node back until the tile flips finish.
      if (r === app.animateRow) node.classList.add('node-delayed');
      row.appendChild(node);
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

  const len = app.board.wordLength;
  if (key === 'enter') return submitGuess();
  if (key === 'escape') {
    app.edit = null;
    return renderBoard();
  }
  if (key === 'back') {
    if (app.edit) {
      // Clear the selected tile but keep it selected, ready for its new letter;
      // a second backspace on the now-empty tile deselects it.
      if (app.current[app.edit.col]) app.current[app.edit.col] = '';
      else app.edit = null;
    } else {
      for (let c = len - 1; c >= 0; c--) {
        if (app.current[c]) {
          app.current[c] = '';
          break;
        }
      }
    }
    return renderBoard();
  }
  if (/^[a-z]$/.test(key)) {
    let col;
    if (app.edit) {
      col = app.edit.col; // replace the selected tile, then go back to normal typing
      app.edit = null;
    } else {
      col = Array.from({ length: len }, (_, c) => c).find((c) => !app.current[c]);
      if (col === undefined) return; // row full
    }
    app.current[col] = key;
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
  const guess = currentWord();
  if (!guess) {
    shakeCurrentRow();
    toast('Not enough letters');
    return;
  }

  app.busy = true;
  try {
    const data = await gatedApi('/api/guess', {
      method: 'POST',
      body: JSON.stringify({ profileId: app.profileId, guess }),
    });
    app.animateRow = data.board.guesses.length - 1;
    app.board = data.board;
    clearCurrent();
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
        clearCurrent();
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
// Word node + meaning popover
//
// A small glowing node sits at the end of every guessed row (on the live board
// and in History). Tapping it opens a floating box with that word's meaning;
// tapping anywhere else, scrolling, typing, or leaving the view closes it.
// --------------------------------------------------------------------------

let popoverEl = null;
let popoverAnchor = null;
const defCache = new Map(); // word -> definition object, or null when undefined (404)

function makeWordNode(word) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'row-node';
  node.title = 'Tap for the meaning';
  node.setAttribute('aria-label', `Show the meaning of ${String(word).toUpperCase()}`);
  node.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePopover(word, node);
  });
  return node;
}

function togglePopover(word, anchor) {
  if (popoverEl && popoverAnchor === anchor) closeWordPopover();
  else openWordPopover(word, anchor);
}

function closeWordPopover() {
  if (!popoverEl) return;
  popoverEl.remove();
  popoverEl = null;
  popoverAnchor = null;
  document.removeEventListener('pointerdown', onPopoverOutside, true);
  window.removeEventListener('scroll', closeWordPopover, true);
  window.removeEventListener('resize', closeWordPopover);
}

// Tapping anywhere outside the popover (and outside the node that opened it,
// whose own click toggles it) closes it.
function onPopoverOutside(e) {
  if (!popoverEl) return;
  if (popoverEl.contains(e.target)) return;
  if (popoverAnchor && popoverAnchor.contains(e.target)) return;
  closeWordPopover();
}

async function openWordPopover(word, anchor) {
  closeWordPopover();
  const el = document.createElement('div');
  el.className = 'word-popover';
  el.innerHTML = '<div class="word-popover-inner"><span class="spinner">Looking up…</span></div>';
  document.body.appendChild(el);
  popoverEl = el;
  popoverAnchor = anchor;
  document.addEventListener('pointerdown', onPopoverOutside, true);
  window.addEventListener('scroll', closeWordPopover, true);
  window.addEventListener('resize', closeWordPopover);
  positionPopover(el, anchor);

  const inner = el.querySelector('.word-popover-inner');
  try {
    const def = await fetchDefinition(word);
    if (popoverEl !== el) return; // closed or replaced while the lookup was in flight
    if (def) {
      renderDefinition(inner, def);
    } else {
      inner.innerHTML =
        `<div class="word-popover-none"><span class="wp-word">${escapeHtml(
          String(word).toUpperCase(),
        )}</span><span class="spinner">No definition available for this word.</span></div>`;
    }
  } catch (err) {
    if (popoverEl !== el) return;
    inner.innerHTML = `<span class="spinner">${escapeHtml(err.message)}</span>`;
  }
  positionPopover(el, anchor); // content height changed — re-clamp to the viewport
}

async function fetchDefinition(word) {
  const key = String(word).toLowerCase();
  if (defCache.has(key)) return defCache.get(key);
  try {
    const data = await api(`/api/define?word=${encodeURIComponent(key)}`);
    const def = data.definition || null;
    defCache.set(key, def);
    return def;
  } catch (err) {
    if (err.status === 404) {
      defCache.set(key, null); // a guess-valid word with no definition — remember that
      return null;
    }
    throw err; // transient/network error — don't cache; let a retry try again
  }
}

// Place the floating box near its node but always fully on-screen, clearing any
// notch / rounded-corner safe-area insets.
function positionPopover(el, anchor) {
  const a = anchor.getBoundingClientRect();
  const cs = getComputedStyle(document.documentElement);
  const inset = (name) => parseFloat(cs.getPropertyValue(name)) || 0;
  const m = 8;
  const minX = m + inset('--safe-area-inset-left');
  const maxX = window.innerWidth - m - inset('--safe-area-inset-right');
  const minY = m + inset('--safe-area-inset-top');
  const maxY = window.innerHeight - m - inset('--safe-area-inset-bottom');

  // Set the width explicitly rather than measuring it — a content-driven width
  // settles a frame late, and clamping against a half-measured width pushed the
  // box partly off-screen. With a known width the horizontal clamp is exact.
  const w = Math.min(360, maxX - minX);
  el.style.width = w + 'px';
  const h = el.getBoundingClientRect().height; // height still depends on wrapping

  let left = a.left + a.width / 2 - w / 2;
  left = Math.max(minX, Math.min(left, maxX - w));

  let top = a.bottom + 8; // prefer just below the node
  if (top + h > maxY) {
    const above = a.top - 8 - h;
    top = above >= minY ? above : Math.max(minY, maxY - h);
  }
  el.style.left = Math.round(left) + 'px';
  el.style.top = Math.round(top) + 'px';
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
  } catch (err) {
    if (err && err.status === 401) {
      stopPolling(); // session expired — stop; the next interaction will re-unlock
      return;
    }
    throw err;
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
// Streak + leaderboard
//
// The Streak tab shows a leaderboard of all players (tap a metric to re-rank)
// on top, and one player's full streak page below. Tapping a player loads their
// streak — so everyone can see everyone's progress for a friendly competition.
// --------------------------------------------------------------------------

// Ranking metrics. Default is "best" (all-time best streak) — current streak
// makes a poor default since it resets to 0 on any loss.
const LB_METRICS = [
  { key: 'best', label: 'Best 🔥' },
  { key: 'current', label: 'Now 🔥' },
  { key: 'winRate', label: 'Win %' },
  { key: 'totalWon', label: 'Solved' },
];
let lbPlayers = [];
let lbSort = 'best';
let lbViewingId = null; // whose streak detail is shown below

async function openStreak() {
  showView('streak');
  els.leaderboard.innerHTML = '<p class="spinner">Loading…</p>';
  els.streakDetail.innerHTML = '';
  els.streakFoot.innerHTML = '';
  try {
    const data = await api('/api/leaderboard');
    lbPlayers = data.players || [];
    renderLeaderboard();
    // Default the detail to the current player.
    await loadPlayerStreak(app.profileId, app.profileName, true);
  } catch (err) {
    els.leaderboard.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
  }
  els.streakFoot.innerHTML = versionTag();
}

function sortedLbPlayers() {
  return lbPlayers.slice().sort((a, b) => {
    const av = a[lbSort] ?? -1;
    const bv = b[lbSort] ?? -1;
    if (bv !== av) return bv - av; // higher is better for every current metric
    // Tiebreaks: best streak, then total solved, then name.
    if (b.best !== a.best) return b.best - a.best;
    if (b.totalWon !== a.totalWon) return b.totalWon - a.totalWon;
    return a.name.localeCompare(b.name);
  });
}

function renderLeaderboard() {
  const players = sortedLbPlayers();
  const medal = (i) => (i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}`);
  const fmtAvg = (v) => (v == null ? '—' : (Math.round(v * 10) / 10).toString());

  // A small chip for each substat; the active sort metric is highlighted.
  const stat = (on, html) => `<span class="${on ? 'on' : ''}">${html}</span>`;

  const sortBar =
    '<div class="lb-sort"><span class="lb-sort-label">Rank by</span>' +
    LB_METRICS.map(
      (m) =>
        `<button type="button" data-sort="${m.key}" class="${
          lbSort === m.key ? 'active' : ''
        }">${m.label}</button>`,
    ).join('') +
    '</div>';

  const rows = players
    .map((p, i) => {
      const you = p.id === app.profileId ? '<span class="lb-you">you</span>' : '';
      const substats =
        stat(lbSort === 'current', `🔥 ${p.current}`) +
        ' · ' +
        stat(lbSort === 'best', `best ${p.best}`) +
        ' · ' +
        stat(lbSort === 'winRate', `${p.winRate}%`) +
        ' · ' +
        stat(lbSort === 'totalWon', `${p.totalWon}/${p.totalPlayed}`) +
        ' · ' +
        `avg ${fmtAvg(p.avgGuesses)}`;
      return (
        `<button type="button" class="lb-row ${p.id === lbViewingId ? 'viewing' : ''}" data-id="${escapeHtml(
          p.id,
        )}" data-name="${escapeHtml(p.name)}">` +
        `<span class="lb-rank">${medal(i)}</span>` +
        `<span class="lb-main"><span class="lb-name-line"><span class="lb-name">${escapeHtml(
          p.name,
        )}</span>${you}</span><span class="lb-substats">${substats}</span></span>` +
        `</button>`
      );
    })
    .join('');

  els.leaderboard.innerHTML = sortBar + rows;

  for (const btn of els.leaderboard.querySelectorAll('.lb-sort button')) {
    btn.addEventListener('click', () => {
      lbSort = btn.dataset.sort;
      renderLeaderboard();
    });
  }
  for (const row of els.leaderboard.querySelectorAll('.lb-row')) {
    row.addEventListener('click', () =>
      loadPlayerStreak(row.dataset.id, row.dataset.name, row.dataset.id === app.profileId),
    );
  }
}

async function loadPlayerStreak(id, name, isYou) {
  lbViewingId = id;
  renderLeaderboard(); // re-highlight the row being viewed
  els.streakDetail.innerHTML = '<p class="spinner">Loading…</p>';
  try {
    const data = await api(`/api/stats?profileId=${encodeURIComponent(id)}`);
    renderStreak(data.stats, { name, isYou });
  } catch (err) {
    els.streakDetail.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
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

function renderStreak(stats, opts = {}) {
  const { current, best, totalPlayed, totalWon, history } = stats;
  const head = opts.name
    ? `<div class="streak-detail-head">${escapeHtml(opts.name)}${
        opts.isYou ? ' (you)' : ''
      }${opts.isYou ? '' : '’s streak'}</div>`
    : '';

  if (!totalPlayed) {
    els.streakDetail.innerHTML =
      head +
      `<p class="empty">${
        opts.isYou
          ? 'No games yet. Solve a word to start your streak. 🔥'
          : 'No games played yet.'
      }</p>`;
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

  let html = head + hero;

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

  els.streakDetail.innerHTML = html;
}

// --------------------------------------------------------------------------
// Log
// --------------------------------------------------------------------------

async function openLog() {
  showView('log');
  els.logList.innerHTML = '<p class="spinner">Loading…</p>';
  try {
    const data = await gatedApi(`/api/log?profileId=${encodeURIComponent(app.profileId)}`);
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
    `<span class="card-word-wrap"><span class="card-word">${escapeHtml(entry.word)}</span></span>` +
    `${badge}</div>`;

  // On a missed game the answer never appears as a guess row, so attach a node to
  // the answer word itself — that's the word you didn't get, the one most worth
  // learning. (On a win the answer is already the last guess row, which has its
  // own node.)
  if (!won) {
    card.querySelector('.card-word-wrap').appendChild(makeWordNode(entry.word));
  }

  // Replay the game tile-for-tile; each row's node opens that word's meaning.
  // Tolerate the legacy shape (guesses as plain strings) in case the page is
  // talking to a server that predates the {guess, result} change — the tiles
  // just render uncoloured until that server is updated.
  const grid = document.createElement('div');
  grid.className = 'mini-grid';
  for (const g of entry.guesses || []) {
    grid.appendChild(miniRowEl(typeof g === 'string' ? { guess: g, result: [] } : g));
  }
  card.appendChild(grid);

  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = formatDate(entry.playedAt);
  card.appendChild(meta);
  return card;
}

// A compact coloured replay of one guess (the green/yellow/grey tiles) followed
// by the same glowing meaning node used on the live board.
function miniRowEl(g) {
  const row = document.createElement('div');
  row.className = 'mini-row';

  const tiles = document.createElement('div');
  tiles.className = 'mini-tiles';
  for (let c = 0; c < g.guess.length; c++) {
    const t = document.createElement('div');
    t.className = 'mini-tile ' + ((g.result && g.result[c]) || 'absent');
    t.textContent = g.guess[c];
    tiles.appendChild(t);
  }
  row.appendChild(tiles);
  row.appendChild(makeWordNode(g.guess));
  return row;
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
els.navLog.addEventListener('click', () => {
  if (app.profileId) openLog();
  else openSetup();
});
els.btnNewGame.addEventListener('click', newGame);

document.addEventListener('keydown', (e) => {
  if (popoverEl) closeWordPopover();
  if (els.viewGame.classList.contains('hidden')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Enter') handleKey('enter');
  else if (e.key === 'Backspace') handleKey('back');
  else if (e.key === 'Escape') handleKey('escape');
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

  const known = data && data.profiles.find((p) => p.id === app.profileId);
  if (app.profileId && known) {
    els.playerName.textContent = app.profileName || 'Player';
    // A protected profile with no stored token must be unlocked first; send the
    // user to the picker (tapping it runs the biometric ceremony). With a token,
    // go straight in — gatedApi will re-prompt only if it has expired.
    if (known.protected && !getToken(app.profileId)) openSetup();
    else startGameView();
  } else {
    openSetup();
  }
})();
