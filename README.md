# Wurdle

A self-hosted **Wordle clone that doubles as a vocabulary trainer**, built for two
people to play together — at home or long-distance. Guess a hidden 5-letter word in
six tries; when the game ends, Wurdle shows the word's meaning and example sentences
(with an optional Chinese/pinyin toggle) so you actually learn it.

It runs as a tiny **zero-dependency Node server** on one PC, plus an optional
**Android app** (Capacitor) that loads the UI live from that server. Two players
share progress through named profiles on the server — no accounts, no cloud, no cost.

> **Heads up — configure before you build.** This repo contains **no** personal
> addresses. You supply your own server URL (see [Configuration](#configuration)).
> Nothing identifying is committed; `data/` (your saved games) and your server URL
> are gitignored.

## Features

- Classic Wordle play: 6 guesses, green/yellow/grey feedback, on-screen + physical keyboard.
- **No daily lock** — play as much as you like; each player cycles through all words before any repeats.
- **Shared or per-player profiles** — two people on the same profile share one board (with live co-op sync), or keep separate pools/history.
- **Learn the words** — beginner-friendly definitions on game-over and in a Review tab: each part of speech gets its own sense (definition + examples) plus tappable "similar word" links, with an optional Chinese/pinyin toggle.
- **Streaks** with date-grouped history, **light/dark mode**, and **dictionary validation** (non-words are rejected).
- The answer lives only on the server and is never sent to the browser until the game ends.

## Requirements

- [Node.js](https://nodejs.org/) 18 or newer (the server uses only built-in modules).
- For the Android app (optional): JDK 21 + the Android SDK/command-line tools. (Capacitor 8 requires JDK 21.)

## Run the server

```sh
npm start          # or: node server.js
```

Then open **http://localhost:3000** and tap the player chip (top-left) to create or pick a profile.
All progress is saved to `data/state.json` on the machine running the server.

### Backups (optional, recommended)

`data/state.json` is the only copy of your profiles, games, and streaks. To keep
an off-site copy, set the `WURDLE_BACKUP_DIR` environment variable to an absolute
path before starting the server:

```sh
# Windows (persists for your user account):
setx WURDLE_BACKUP_DIR "<absolute path to a backup folder>"
# macOS / Linux:
export WURDLE_BACKUP_DIR="/path/to/a/backup/folder"
```

The server then writes a `state-latest.json` (always current) plus one dated
snapshot per day (`state-YYYY-MM-DD.json`, kept ~60 days) every time state
changes. To restore, copy a snapshot back over `data/state.json` and restart the
server. Backups are best-effort: if the directory is unavailable, the game keeps
working and the server retries later. The path is read only from the
environment, so it never appears anywhere in the project.

## Play on your phones — Tailscale

The server listens on `127.0.0.1` only, so nothing on your Wi-Fi or LAN can reach it.
Phones reach it through [Tailscale](https://tailscale.com) (free Personal plan), at home
and away:

1. Install Tailscale on the **PC** and on **each phone**, signed into the **same** account; toggle it on.
2. On the PC, forward the tailnet port to the server once (it persists across reboots):
   `tailscale serve --bg --tcp 3000 tcp://127.0.0.1:3000`
3. Find the PC's Tailscale IP (looks like `100.x.y.z`) with `tailscale ip -4`.
4. Open `http://100.x.y.z:3000` on each phone, and use it as your **server URL** when building the app (below).

Tailscale traffic is WireGuard-encrypted and only your signed-in devices can reach the
PC — nothing is exposed to your LAN or the public internet. The phones must have Tailscale on.

> Reliability tips: set the server to auto-start; and in the Tailscale admin console,
> disable key expiry for the PC so it never drops off the tailnet.

## Desktop shortcuts (optional, Windows)

Once the server works and (if you want remote play) Tailscale is set up
above, this repo includes three double-click scripts so you don't need a
terminal day-to-day:

| Script | What it does |
|---|---|
| `start-wurdle.vbs` | Reconnects Tailscale (if installed) and starts the server, no console window |
| `Stop Wurdle.vbs` | Stops the server and disconnects Tailscale — ⚠️ this takes the **whole PC** off the tailnet, not just Wurdle |
| `Play Wurdle.vbs` | Opens the game in your default browser |

**Setup after cloning:**

1. Configure your server URL first — `Play Wurdle.vbs` reads it the same way
   `mobile/prepare-www.js` does (see [Configuration](#configuration) below):
   the `WURDLE_SERVER_URL` environment variable, or one line in
   `mobile/server-url.txt`. Nothing is hardcoded per-user, so these scripts
   are safe as committed.
2. For each of the three scripts, right-click it in File Explorer → **Send
   to** → **Desktop (create shortcut)**.
3. *(Optional)* Give a shortcut a nicer icon: right-click it → **Properties**
   → **Change Icon...** → **Browse...** → pick `wurdle.ico` (for Start/Play)
   or `wurdle-stop.ico` (for Stop) — both included in this repo.
4. Rename the shortcuts if you like, e.g. "Start Wurdle", "Stop Wurdle",
   "Play Wurdle".

`start-wurdle.vbs` and `Stop Wurdle.vbs` look for Tailscale at its default
install path (`C:\Program Files\Tailscale\tailscale.exe`). If yours is
installed elsewhere, edit the `TAILSCALE` line near the top of each file; if
you don't use Tailscale at all, leave it as-is — both scripts just skip that
step when the file isn't found.

To auto-start the server (and Tailscale) at logon, see
`register-wurdle-task.ps1`, which registers `start-wurdle.vbs` as a hidden
Scheduled Task.

## Build the Android app (optional)

The app is a thin shell that loads the UI **live** from your server, so once it's
installed, front-end changes need no rebuild — just cold-restart the app. You only
rebuild for native changes (icon, plugins, or **the server URL**).

### Configuration

Set your server URL **one** of these ways (no address is stored in the repo):

| Method | How |
|---|---|
| Environment variable | `WURDLE_SERVER_URL=http://<your-ip>:3000` |
| Local file (gitignored) | put the URL on one line in `mobile/server-url.txt` |

Optional: override the app package id with `WURDLE_APP_ID` (default `com.wurdle.app`; see [Rebranding](#rebranding--privacy)).

### Build steps

```sh
cd mobile
# 1. Configure the server URL (env var or mobile/server-url.txt), then:
node prepare-www.js          # copies public/ -> www/, generates capacitor.config.json
npx cap copy android

# 2. Build the APK (needs JDK 21 + Android SDK on PATH / configured)
cd android
./gradlew assembleDebug      # Windows: gradlew.bat assembleDebug
# output: mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

Sideload that APK on each phone (e.g. download it from the server, or `adb install -r`).
The app is debug-signed — fine for personal use, not for the Play Store.

## Rebranding & privacy

- The default app id is **`com.wurdle.app`**. To use your
  own, change `appId` in `capacitor.config.example.json` / your `WURDLE_APP_ID`, **and** the
  `applicationId` + `namespace` in `mobile/android/app/build.gradle`, the package in
  `mobile/android/app/src/main/java/.../MainActivity.java` (and its folder path), and
  `mobile/android/app/src/main/res/values/strings.xml`. (Changing the id makes it a new app —
  reinstall on each phone.)
- **`data/state.json`** (your profiles, games, and streaks) is gitignored — it never leaves your machine.
- When you publish your own copy, set a git identity you're comfortable making public
  (e.g. a GitHub `noreply` email): `git config user.name "..."` and `git config user.email "...@users.noreply.github.com"`.

## Project layout

```
server.js                                    # the server: game logic, persistence, definitions, API
public/                                       # the front-end (HTML/CSS/JS, manifest, icon, offline page)
5LetterWordsWithLearnerDefinitions.txt        # answer words + definitions + examples
5LetterWordsMandarinTranslationsWithPinyin.txt# Chinese/pinyin translations
5LetterWordsGuessDefinitions.txt              # definitions for every other accepted guess (generated)
5LetterWordsGuessMandarinTranslationsWithPinyin.txt # Chinese/pinyin for those guess words (generated)
5LetterWurds.txt                              # older word list, one input to the generator below
tools/build-guess-definitions.py              # regenerates both guess files (+ the two *-overrides.txt hand fixes)
mobile/                                       # Capacitor Android wrapper (prepare-www.js, android/)
data/state.json                              # created at runtime: profiles, pools, history (gitignored)
start-wurdle.vbs / register-wurdle-task.ps1   # optional: auto-start the server (+ Tailscale) on Windows at logon
Stop Wurdle.vbs / Play Wurdle.vbs             # optional: double-click to stop / open the game (see Desktop shortcuts)
wurdle.ico / wurdle-stop.ico                  # icons for the optional desktop shortcuts above
```

## How the word list works

The playable words **are** the words in `5LetterWordsWithLearnerDefinitions.txt`, so every
answer is guaranteed to have a definition to review. Answer selection goes through one
function (`pickWord` in `server.js`), so you can swap in a curated subset for easier rounds.

A guess is accepted only if it has a definition: either an answer word, or a word in
`5LetterWordsGuessDefinitions.txt` (about 5,500 more, e.g. *under*, *white*, *games*,
*wrote*). Those extra words are never picked as answers. The file is generated by
`tools/build-guess-definitions.py` from the ENABLE word list, the older `5LetterWurds.txt`,
Wiktionary (via [kaikki.org](https://kaikki.org/dictionary/English/), CC BY-SA 4.0) and
[Open English WordNet](https://en-word.net) (CC BY 4.0); the script's docstring says where
to download each. To fix one word by hand, add a block to
`tools/guess-definition-overrides.txt` and rerun the script. Because it is derived from
Wiktionary, `5LetterWordsGuessDefinitions.txt` is licensed CC BY-SA 4.0.

Every accepted word also gets a **Mandarin translation with pinyin** (the 中文 toggle):
answer words from `5LetterWordsMandarinTranslationsWithPinyin.txt`, guess-only words from
the generated `5LetterWordsGuessMandarinTranslationsWithPinyin.txt` (same line format).
The script builds it from [ECDICT](https://github.com/skywind3000/ECDICT) (MIT) and
Wiktionary translation tables, translating inflections through their base word
(*games* → 游戏… （game 的复数）); pinyin comes from Wiktionary,
[CC-CEDICT](https://cc-cedict.org) (CC BY-SA 4.0) and the Unicode Unihan database. Words
no source covers are hand-written in `tools/guess-mandarin-overrides.txt`. The script
fails if any defined word is left without Mandarin, and the server logs how many accepted
words have it at startup (it should be all of them).
