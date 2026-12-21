# Tide Chrome Extension — Manifest V2 to V3 Migration Plan

**Agent role:** Planner (this file is the single source of truth for the plan)
**Project:** Tide Chrome Extension (`I:\Projects\tide`)
**Current state:** Manifest V2, version 1.1.7
**Target state:** Manifest V3, fully functional in modern Chrome

---

## 1. Current Architecture Report

### Entry points
| File | Role |
|------|------|
| `background.html` + `background.js` | MV2 persistent background page. Holds timer, settings, notifications, API client, page-history batcher, audio player (`<audio id=audio>`, `<audio id=ring>`). |
| `popup.html` + `popup.js` | Popup UI (Vue.js). Reads `window.timer`, `window.picker`, `window.player`, `window.settings`, `window.records` directly from the background page via `chrome.extension.getBackgroundPage()`. |
| `options.html` + `options.js` | Options/Settings dashboard (Vue.js). Reads `window.userInfos`, `window.settings`, `window.records`, `window.pageHistories` from background page. |
| `content.html` + `content.js` | Content script injected into `<all_urls>` at `document_start`. Blocks keyboard input, shows blocker overlay during focus, sends `addViewHistory` / `loginWithCode` / `closeCurrentTab` / `stopFocus` messages. |

### Background execution model
- MV2 **persistent background page** (`background.page` in manifest, no `persistent: false`).
- Always alive; holds in-memory timer state (`window.timer`), settings (`window.settings`), picker (`window.picker`), player (`window.player`), records (`window.records`).
- Uses `setInterval` at 500ms for the countdown timer.
- Uses `chrome.storage.sync` for settings and `chrome.storage.local` for `heldRecords`/`batchStore`.
- Uses `localStorage.getItem("env")` for environment detection.

### Communication between extension contexts
- `chrome.runtime.sendMessage` / `chrome.runtime.onMessage.addListener`
- Popup and options reach into the background page's `window` directly via `chrome.extension.getBackgroundPage()` (breaks in MV3 — service worker has no `window`).
- Content script ↔ background via `chrome.runtime.sendMessage` / `chrome.runtime.onMessage`.
- Background → content script via `chrome.tabs.sendMessage` (for `focusing` state during immersive mode).

### Popup and dashboard architecture
- Both are Vue.js applications bundled with webpack (chunk-vendors.js + page-specific JS).
- Popup: timer display, scene picker, start/pause/skip/stop, duration picker, mute, settings link, stats link.
- Options: statistics (Infos), settings (Work Mode, Immersive Mode/whitelist), login/logout, page histories.

### Website interaction mechanisms
- Content script runs on `<all_urls>` at `document_start`.
- During focus + immersive mode, background sends `{type:"focusing",remain}` to all tabs; content script shows `tide-blocker` overlay and blocks keyboard events.
- Blocking is **content-script based** (keyboard `stopImmediatePropagation` + DOM overlay), NOT `webRequest`. No network requests are blocked.
- "Give up" ends the session; "Keep focus" closes the tab.

### Storage architecture
- `chrome.storage.sync`: settings object (`immersiveMode`, `whiteList`, `workMode`, `autoFocus`, `autoBreak`, `focusDuration`, `breakDuration`, `longBreakDuration`, `longBreakFrequency`, `autoFocusCycle`).
- `chrome.storage.local`: `heldRecords` (unsynced focus records), `batchStore` (unsynced page histories).
- `localStorage.getItem("env")`: environment flag ("dev" or undefined).

### Timer implementation
- In-memory object in background page: `{status, started_at, duration, remain, stage, immersiveMode, paused_at}`.
- `setInterval` at 500ms decrements `remain`.
- State is NOT persisted; service worker restart loses it (major MV3 migration concern).
- Pause/resume tracked via `paused_at` and `records.addPauseDuration`.

### Audio playback implementation
- Two `<audio>` elements in `background.html`: `#audio` (looped scene sound, volume 0 initially), `#ring` (notification sound).
- `window.player` wraps `#audio`: play/pause/stop/mute/setUrl, volume fade via `setInterval`.
- Popup accesses `window.player` directly from background page.
- Service worker cannot use `HTMLAudioElement` or `document.getElementById`.

### Website blocking implementation
- No `webRequest` / `declarativeNetRequest`. Blocking is purely UI-layer (content script overlay + keyboard interception).
- Whitelist stored in settings; immersive mode checks `whiteList.find(domain => t.includes(e))`.
- Blocked page shows timer, quote, emoji, "KEEP FOCUS" / "GIVE UP" buttons.

### External API integrations
- `https://tide-api.moreless.io` — focus records, page histories, login, configs, server time.
- `https://pics.tide.moreless.io` — scene audio (`.mp3`) and cover images.
- `https://ssl.google-analytics.com/ga.js` — Google Analytics (in background.js and options.js).
- `https://clients2.google.com/service/update2/crx` — update URL (manifest).

---

## 2. Feature Inventory

| Feature | Current implementation | MV3 compatibility | Migration strategy |
|---|---|---|---|
| Focus timer | Background page `setInterval` (500ms), in-memory state | Incompatible: service workers can't rely on `setInterval`/in-memory state | `chrome.alarms` + timestamp-based `chrome.storage.local` persistence; reconstruct on worker restart |
| Website blocking | Content script overlay + keyboard interception | Partially compatible: placement works, but the overlay cannot rely on SW ticks (30s alarm minimum vs 1s countdown) | Content script owns overlay lifecycle + 1s local ticker; SW broadcasts `focusing` / `timer-paused` / `timer-stopped` / `timer-finished` (Task F1); runs on `<all_urls>` → `host_permissions` |
| Background execution | Persistent background page (`background.html`) | Incompatible: MV3 requires service worker | Convert `background.js` logic to service worker; move DOM/audio offscreen or to popup |
| Popup UI | Vue.js, reads `window.*` from background page directly | Incompatible: `chrome.extension.getBackgroundPage()` gone | Replace direct background access with message passing (`chrome.runtime.sendMessage`) |
| Audio playback | `<audio>` in background.html DOM | Incompatible: no DOM in service worker | Offscreen document (only if background audio needed) or move to popup/content script |
| Statistics | Background `window.records`, fetched from API + `chrome.storage.local` | Compatible | Preserve; access via messages from service worker |
| Settings | `chrome.storage.sync`, read/written by options + background | Compatible | Preserve; `storage` permission still valid |
| Notifications | `chrome.notifications` from background | Compatible | Preserve in service worker |

### Features depending on persistent background execution / long-running timers
- **Focus timer** — runs in background, needs to survive popup close and service worker suspension.
- **Page history batching** — `setInterval` 3600000ms server-time sync + 2000ms batch flush.
- **Token refresh** — `setInterval` 86400000ms.

---

## 3. MV2 Compatibility Audit

| File | Line | Existing implementation | Why incompatible / unsafe | Recommended replacement | Preservable? |
|------|------|------------------------|--------------------------|------------------------|--------------|
| `manifest.json` | 4 | `"manifest_version": 2` | MV2 not accepted by Chrome Web Store | `"manifest_version": 3` | Yes |
| `manifest.json` | 36-38 | `"background": {"page": "background.html"}` | MV2 background page | `"background": {"service_worker": "background.js"}` | Yes (logic) |
| `manifest.json` | 17-24 | `"browser_action": {...}` | MV2 API | `"action": {...}` + `chrome.action` | Yes |
| `manifest.json` | 14-16 | `"web_accessible_resources": ["tide_128.png"]` | MV2 array format | MV3 object format with `resources`/`matches` | Yes |
| `manifest.json` | 39 | `"content_security_policy": "script-src 'self' 'unsafe-eval' https://ssl.google-analytics.com; object-src 'self'"` | `'unsafe-eval'` banned in MV3; external analytics script | Extension-pages CSP without `unsafe-eval`; remove GA or move to options page | Partially |
| `manifest.json` | 25-29 | `"permissions": ["storage","notifications","tabs"]` | `tabs` is broad; review necessity | `host_permissions` for `<all_urls>` content script; keep `storage`, `notifications` | Yes |
| `manifest.json` | 40-51 | `"content_scripts": [{matches:["<all_urls>"],...}]` | `<all_urls>` in content_scripts is fine but needs `host_permissions` consideration | Keep content script; ensure `host_permissions` covers it | Yes |
| `background.js` | throughout | `document.getElementById("audio")`, `document.getElementById("ring")`, `window`, `new Event()` | Service worker has no DOM/`window`/`document` | Offscreen document for audio, or move audio to popup | Partially |
| `background.js` | throughout | `setInterval(...,500)` for timer | Service worker may be terminated | `chrome.alarms` + timestamps in storage | Yes |
| `background.js` | throughout | `localStorage.getItem("env")` | `localStorage` unavailable in service worker | `chrome.storage.local.get("env")` | Yes |
| `background.js` | throughout | `chrome.storage.sync` | Valid in MV3 but `storage` permission required | Keep `storage` permission; consider `chrome.storage.local` | Yes |
| `background.js` | throughout | `chrome.browserAction.setBadgeText/Color` | Deprecated | `chrome.action.setBadgeText/Color` | Yes |
| `background.js` | throughout | `chrome.extension.getBackgroundPage()` (called from popup/options) | Gone in MV3 | `chrome.runtime.sendMessage` request/response | Yes (refactor needed) |
| `background.js` | throughout | `XMLHttpRequest` via axios (`request`) | Replace with `fetch` in service worker | `fetch` | Yes |
| `background.js` | throughout | `chrome.notifications.create`, `chrome.notifications.onButtonClicked` | Valid in MV3 | Keep | Yes |
| `background.js` | throughout | `chrome.tabs.query`, `chrome.tabs.sendMessage`, `chrome.tabs.remove`, `chrome.tabs.create` | Valid in MV3 with `tabs` permission or host permissions | Keep; verify `tabs` permission need | Yes |
| `background.js` | throughout | `chrome.storage.onChanged.addListener` | Valid in MV3 | Keep | Yes |
| `background.js` | throughout | `window._gaq` / Google Analytics script injection | Remote executable script; CSP violation | Remove Google Analytics | Yes (remove) |
| `popup.js` | throughout | `chrome.extension.getBackgroundPage()` | Gone in MV3 | Message passing to service worker | Yes (refactor) |
| `options.js` | throughout | `chrome.extension.getBackgroundPage()` | Gone in MV3 | Message passing to service worker | Yes (refactor) |
| `content.js` | throughout | `chrome.runtime.sendMessage`, `chrome.runtime.onMessage` | Valid in MV3 | Keep | Yes |
| `content.js` | throughout | `chrome.i18n.getMessage` | Valid in MV3 | Keep | Yes |
| `block.css` | — | Static CSS | Compatible | Keep | Yes |

---

## 4. Decisions Recorded

| # | Question | Decision | Rationale |
|---|----------|----------|-----------|
| 1 | Audio playback strategy | **(A) Offscreen document** — audio continues playing when popup is closed | Preserves original Tide behavior (continuous background audio). Service worker has no DOM, so `chrome.offscreen` API hosts the `<audio>` elements. |
| 2 | Popup/options background access | **Message-based API layer** (request/response via `chrome.runtime.sendMessage`) | Best option: service worker has no `window`, so direct `chrome.extension.getBackgroundPage()` access is impossible. A small typed message contract replaces it. |
| 3 | `chrome.storage.sync` vs `chrome.storage.local` | **Keep `chrome.storage.sync`** | Easiest way — no data migration needed; `storage` permission already covers both `sync` and `local`. |
| 4 | Google Analytics | **Remove entirely** | Remote executable code (`ssl.google-analytics.com/ga.js`) violates MV3 CSP and security rule #11 (no remotely hosted executable JavaScript). |
| 5 | `tabs` permission | **Keep `tabs`** | `chrome.tabs.query`, `sendMessage`, `remove`, `create` are used; keeping `tabs` is the least disruptive path. |
| 6 | Immersive overlay lifecycle | **Content script owns the overlay**; SW broadcasts transitions only | SW tick alarm is 30s (Chrome minimum) but the overlay needs a 1s countdown and must stay visible continuously. A content-script 1s `setInterval` + explicit transition messages solves both; `getTimerState` on load covers mid-focus tabs. |
| 7 | Session expiring while SW/browser asleep | Treat as **completed** with `ended_at = deadline` when overdue beyond a freshness threshold (e.g. 60s) | Preserves the real finish time; avoids stale finish notifications and duplicate/stale reports after suspension. |
| 8 | Reporting vs state mutation | State persisted first; reporting runs off the serial mutation queue (or a pending-report ledger) | A terminated worker must not lose the completion or re-report the same session (duplicate POST). |

---

## 5. Migration Plan (Ordered Tasks)

Each task has testable acceptance criteria. Tasks must be done in order; do not skip validation.

### Phase A — Preparation & Static Validation

#### Task A1: Create read-only inventory snapshot
Record exact hashes / copies of all source files before any change, so migration is reversible.
- **Acceptance:** All 20 source files catalogued; git status clean before changes.

#### Task A2: Add MV3-compatible Content Security Policy
Draft CSP for extension pages (no `unsafe-eval`, no remote scripts).
- **Acceptance:** CSP string prepared; no `unsafe-eval`; no `https://ssl.google-analytics.com`.

#### Task A3: Decide audio strategy (open question #1)
Document the chosen approach: offscreen document vs popup-only audio.
- **Acceptance:** Decision recorded in AGENTS.md; rationale noted.

### Phase B — Manifest Migration

#### Task B1: Rewrite manifest.json to MV3
- `manifest_version: 3`
- `background.service_worker: "background.js"`
- `action` replacing `browser_action`
- `web_accessible_resources` as object array
- `host_permissions` for content script matches
- Remove `update_url` (optional, keep if desired)
- Remove `content_security_policy` unsafe-eval and analytics host
- **Acceptance:** `JSON.parse(manifest.json)` succeeds; `manifest_version === 3`; every referenced file exists on disk.

#### Task B2: Update permissions and host_permissions
- Keep `storage`, `notifications`, `tabs`
- Add `alarms` (SW timer ticks, batcher flush, token refresh)
- Add `host_permissions: ["<all_urls>"]` for content script

**Retained permissions with justification**

| Permission | Justification |
|---|---|
| `storage` | Settings (`storage.sync`), focus records + page-history ledger (`storage.local`) |
| `notifications` | Focus/break start and finish alerts, incl. button actions |
| `tabs` | `query` / `sendMessage` / `remove` / `create` for immersive blocking (transition broadcasts, close tab on "Keep focus") |
| `alarms` | SW timer ticks (30s minimum), page-history batcher flush, token refresh |
| `offscreen` | Offscreen document hosting the `<audio>` player and ring sound so audio keeps playing after popup closes (Decision #1) |
| `host_permissions: "<all_urls>"` | Content script injection on every page + API calls to `tide-api.moreless.io` / `pics.tide.moreless.io` |

- `host_permissions` scope (`<all_urls>` vs narrower content-script matches + explicit API hosts) may be revisited in Task H1.
- **Acceptance:** Each retained permission has a one-line justification in the table above.

### Phase C — Background Service Worker

#### Task C1: Create service worker entry (`background.js` as service worker)
Convert `background.js` from webpack bundle to a service worker-compatible script.
- Remove all DOM access (`document`, `window`, `new Event()`).
- Register `chrome.runtime.onMessage.addListener` synchronously at top level.
- Register `chrome.storage.onChanged.addListener` synchronously at top level.
- **Acceptance:** Service worker loads without `window is not defined` errors.

#### Task C2: Migrate timer to `chrome.alarms` + timestamp persistence
- Replace `setInterval` countdown with `chrome.alarms.create` / `chrome.alarms.onAlarm`. The 30s alarm (Chrome minimum) drives only SW-side stage transitions, badge, and record reporting; the overlay countdown is owned by the content script (Task F1).
- Persist `started_at`, `duration`, `remain`, `status`, `paused_at`, `stage` in `chrome.storage.local`. (`ended_at` is **not** persisted timer state — it lives only in the record ledger written at completion.)
- Reconstruct remaining time on worker start: `remaining = duration - (Date.now() - startedAt)`.
- Handle paused state and accumulated elapsed time.
- **Overdue sessions on restore:** if `status === "playing"` and the deadline passed by more than a freshness threshold (e.g. 60s), treat the session as completed — set `ended_at = deadline` (**not** `Date.now()`), report once, and do **not** fire a stale finish notification.
- **Persist before network:** state mutation is written to storage **before** any network call, so a terminated worker cannot re-report the same session (duplicate POST risk).
- **finishState ordering:** state mutation, persistence, stage advance, and notification happen first, independent of network reporting. Reporting runs off the serial mutation queue (or via a pending-report ledger like `heldRecords`).
- **Parity note — truncation:** keep original `parseInt` truncation for `durationText(seconds)`, `negative_score` (clamped to the original 50–70 range), and `fetchRecords` `localtime`; do not introduce `Math.round` in these paths (current Batch 1 code uses `Math.round` for `localtime` — switch it to `parseInt`).
- **Acceptance:** Unit tests cover remaining-time calc, pause/resume, overdue-on-restore (`ended_at === deadline`, one report, no finish notification), and persist-before-report (restore twice → single POST); no `setInterval` for timer in service worker.

#### Task C3: Migrate settings storage & auth state
- `chrome.storage.sync.get("settings")` → keep `chrome.storage.sync` (Decision #3).
- Idempotent storage migration function (schema version), wrapped in `try/catch` so init continues if `chrome.storage.sync` fails (quota exceeded, sync unavailable/disabled).
- **Auth state:** on 401/auth failure or logout POST failure, clear `userInfos` and its stored copy locally regardless of network outcome.
- **Acceptance:** Migration is idempotent and non-destructive; old settings preserved; init completes when `sync` throws; local `userInfos` cleared even when the logout request fails.

#### Task C4: Migrate page history batcher
- Replace `setInterval` (3600s server-time sync, 2s batch flush) with `chrome.alarms`.
- Persist `batchStore` in `chrome.storage.local`.
- `addLog` runs on the serial mutation queue (no interleaved read-modify-write with flush).
- Flush re-reads `batchStore` after the request completes and removes **only the items it flushed**, keeping any tail appended mid-flight — never delete the whole key.
- **Parity note — truncation:** `flushLogs` keeps the original `parseInt` truncation.
- **Acceptance:** Batch flush still occurs; no `setInterval` in service worker; unit test: `addLog` during an in-flight flush → tail entry survives and is flushed next round.

#### Task C5: Migrate notifications
- Move `chrome.notifications` API calls into service worker.
- Keep `onButtonClicked` listener registered at top level.
- **Parity note:** `breakFinish` message/buttons key on `autoFocus` (original behavior), **not** `autoBreak` (Batch 1 code currently keys on `autoBreak` — switch it).
- **Acceptance:** Notifications fire from service worker; breakFinish notification text and buttons match original `autoFocus` behavior.

#### Task C6: Migrate API client (`XMLHttpRequest` → `fetch`)
- Replace axios/XHR with `fetch` in service worker.
- No remote JavaScript execution.
- **Acceptance:** `fetch` used; no `XMLHttpRequest` in service worker.

#### Task C7: Remove Google Analytics
- Delete `window._gaq` and `ga.js` script injection.
- **Acceptance:** No reference to `ssl.google-analytics.com` in extension code.

### Phase D — Audio Migration

#### Task D1: Extract audio logic from background page
- Isolate `window.player` and `window.notifications` audio (`ring`) from DOM-dependent code.
- **Acceptance:** Audio logic separated from `document.getElementById`.

#### Task D2: Implement audio playback solution
- If offscreen document chosen: create `offscreen.html` + `offscreen.js`, register `chrome.offscreen` API.
- If popup-only: move `<audio>` to popup.html.
- **Acceptance:** Audio plays/pauses/stops; volume control works; decision from Task A3 implemented.

### Phase E — Popup & Options Refactor (message-based API)

#### Task E1: Create message-based API contract
Define message types:
- Popup/options ↔ SW: `GET_TIMER_STATE`, `SET_TIMER`, `GET_SETTINGS`, `SET_SETTINGS`, `GET_PLAYER_STATE`, `PLAY`, `PAUSE`, etc.
- Content ↔ SW: content→SW `getTimerState`, `addViewHistory`, `closeCurrentTab`, `stopFocus`, `loginWithCode`; SW→content `focusing`, `timer-paused`, `timer-stopped`, `timer-finished` (payloads and semantics in Task F1).
- **Acceptance:** All message types documented (incl. the content-script transition contract); validation function rejects malformed payloads.

#### Task E2: Refactor popup.js
- Replace `chrome.extension.getBackgroundPage()` with `chrome.runtime.sendMessage` requests.
- Popup reads timer/settings/player via messages; sends actions via messages.
- **Acceptance:** Popup opens; timer display updates; start/pause/skip/stop work via messages.

#### Task E3: Refactor options.js
- Replace `chrome.extension.getBackgroundPage()` with messages.
- Settings read/written via `chrome.storage` directly or via service worker messages.
- **Acceptance:** Options page loads; settings changes persist; whitelist add/edit/delete works.

#### Task E4: Settings & lifecycle wiring (Batch 1 review notes)
- `init()` must not block timer/overlay readiness on network sync: do not `await syncAll()` before `ready` (or answer `getTimerState` from storage independently); add a fetch timeout.
- Whitelist edits mid-session must update overlays: `storage.onChanged` on `whiteList` should broadcast `focusing` / `timer-stopped` (original converged within ~2 s; current code waits for the next transition).
- `clearAuth()` on 401 should also broadcast a `logout` message to open options pages.
- When wiring `setFocusDuration` / `resetState` / `resumeState`, add the missing status guards and transition broadcasts (e.g. `resumeState` currently flips from `stop`; guard `status !== "pause"`).
- **Acceptance:** `getTimerState` answers while sync is slow/failing; a whitelist edit mid-session updates open overlays within ~2 s; 401 logout reaches open options pages; `resumeState` rejects when `status !== "pause"` and `setFocusDuration`/`resetState` respect status guards and broadcast transitions.

### Phase F — Content Script & Host Permissions

#### Task F1: Rework content script overlay lifecycle (content script owns the overlay)
Batch 1 review finding: the "content script logic is largely compatible / unchanged" assumption is **wrong** and is dropped. The SW tick alarm is 30s (Chrome minimum) while the overlay hid 2s after the last `focusing` message — the overlay died ~2s in and blipped every 30s.

- **Ownership:** content script owns the overlay lifecycle. It runs a local 1s `setInterval` (allowed in content scripts) to update the overlay countdown and keep it visible; the 30s SW alarm stays only for SW-side stage transitions, badge, and record reporting.
- Countdown derives `remain` from `deadline - Date.now()` (not a decremented local counter), so throttled ticks cannot drift it.
- Keyboard blocking + overlay DOM/CSS (`tide-blocker`, `block.css`) preserved as-is.

**Message contract (content ↔ SW):**

| Direction | Type | Payload / behavior |
|---|---|---|
| content → SW | `getTimerState` | `{}` → reply with current `focusing` payload or `{ active: false }`; sent on script load so tabs opened mid-focus block immediately |
| content → SW | `addViewHistory` | existing page-history payload (unchanged) |
| content → SW | `closeCurrentTab` | "Keep focus" → SW closes the tab |
| content → SW | `stopFocus` | "Give up" → SW ends the session |
| content → SW | `loginWithCode` | existing login callback payload (unchanged) |
| SW → content | `focusing` | `{ started_at, duration, deadline, remain }` — on start/resume content shows overlay and starts its 1s ticker |
| SW → content | `timer-paused` | freeze ticker and displayed countdown; overlay stays visible |
| SW → content | `timer-stopped` | stop ticker and remove overlay |
| SW → content | `timer-finished` | stop ticker and remove overlay |

- SW broadcasts transitions from the serial mutation queue: `focusing` on start/resume, then `timer-paused` / `timer-stopped` / `timer-finished` on those transitions.
- **Acceptance:** start focus → overlay stays visible continuously (no 30s blip) with countdown matching popup within 1s; pause freezes it; stop/finish removes it; tab opened mid-focus shows the overlay immediately; keyboard blocked; content script injects on all URLs.

#### Task F2: Move `<all_urls>` match to host_permissions
- Content script `matches` retained; add corresponding `host_permissions`.
- **Acceptance:** Extension installs; content script runs on example.com.

### Phase G — Web-Accessible Resources

#### Task G1: Convert `web_accessible_resources`
- MV3 format: `[{"resources": ["tide_128.png"], "matches": ["<all_urls>"]}]`
- **Acceptance:** Manifest valid; resource accessible to content script if needed.

### Phase H — Security Audit

#### Task H1: Permission minimization audit
- Confirm no unused permissions; every `host_permissions` entry justified against the Task B2 table.
- Revisit `host_permissions` scope: `<all_urls>` vs narrower content-script matches + explicit API hosts.
- **Acceptance:** Permission table in AGENTS.md (Task B2) verified complete and accurate.

#### Task H2: Remote code scan
- Grep for `eval(`, `new Function(`, remote script `src=`, `innerHTML` with untrusted data.
- **Acceptance:** Zero instances of remotely hosted executable JavaScript.

#### Task H3: Message validation
- Service worker validates every incoming message type and payload.
- **Acceptance:** Invalid message types rejected; malformed payloads rejected.

#### Task H4: Dependency audit
- `npm audit` (if package.json exists) or manual review of vendored chunks.
- **Acceptance:** Known vulnerabilities documented.

### Phase I — Testing

#### Task I1: Static validation script
- Validate manifest JSON, file existence, CSP, no MV2 APIs.
- **Acceptance:** Script passes with zero errors.

#### Task I2: Unit tests
- Timer calculations (remaining time, pause/resume).
- Storage migration (idempotent, non-destructive).
- Domain normalization / matching.
- Rule generation (if DNR added).
- Message validation.
- Overdue-on-restore: `ended_at === deadline`, exactly one report, no finish notification.
- Persist-before-report: restore twice → single POST (no duplicate).
- `migrate()`: when `chrome.storage.sync` throws, init still completes and defaults load.
- Batcher: `addLog` during an in-flight flush → tail entry survives and flushes next round.
- **Acceptance:** All unit tests pass.

#### Task I3: Integration tests
- Popup ↔ service worker messaging.
- Content script ↔ service worker messaging.
- Storage persistence across reloads.
- Alarm creation and handling.
- **Acceptance:** All integration tests pass.

### Phase J — Manual Browser Testing

#### Task J1: Install unpacked extension in Chrome
- Load via `chrome://extensions` → Developer Mode → Load unpacked.
- **Acceptance:** No manifest errors; popup opens; icons load.

#### Task J2: Timer functionality test
- Start/pause/resume/end session; close/reopen popup; restart browser; verify time recovery.
- **Acceptance:** Timer survives service worker restart and browser restart.

#### Task J3: Website blocking test
- Add domain; start focus; open blocked domain and subdomains; stop session; domain accessible again.
- **Acceptance:** Blocking works; unrelated domains unaffected.

#### Task J4: Audio test
- Play/change/volume; close popup; switch tabs; pause/resume.
- **Acceptance:** Matches decision from Task A3.

#### Task J5: Storage & settings persistence
- Save settings; restart browser; verify intact; test malformed data recovery.
- **Acceptance:** Settings preserved; malformed data recovered safely.

#### Task J6: Security test
- Send malformed messages; invalid domains; malicious URL inputs.
- **Acceptance:** Privileged operations not invocable by web pages.

---

## 6. Risks

| Risk | Impact | Mitigation |
|------|--------|------------|
| Service worker termination loses timer state | High | Persist timestamps in `chrome.storage.local`; reconstruct on start |
| `chrome.extension.getBackgroundPage()` removal breaks popup/options | High | Message-based API refactor (Tasks E1-E3) |
| Audio cannot play in service worker | Medium | Offscreen document or popup audio (decision in Task A3) |
| `chrome.storage.sync` behavior differs from `local` | Low | Keep `sync` for settings; migration is optional |
| Content script `<all_urls>` host permission review | Medium | Justify in permission table; consider narrower matches |
| `setInterval`-based batcher/token-refresh breaks | Medium | Migrate to `chrome.alarms` |
| Service worker restart / overdue session re-reported (duplicate POST) | High | Persist before network; `ended_at = deadline`; reporting off the serial queue / pending-report ledger (Task C2) |
| Overlay stuck or blinking from coarse 30s SW ticks | High | Content script owns overlay + 1s local ticker; explicit transition broadcasts + `getTimerState` on load (Task F1) |
| Batcher flush drops entries added mid-request | Medium | Serial mutation queue; flush re-reads and removes only flushed items (Task C4) |
| At-least-once reporting window: POST succeeds, then SW dies before removing held records/logs → duplicate on next flush | Medium | Best-effort; acceptable, documented as a known limitation |

---

## 7. Acceptance Criteria (Final)

- [ ] Manifest V3 implemented and valid JSON
- [ ] Extension loads in modern Chrome without errors
- [ ] No MV2 API usage (`chrome.browserAction`, `background.page`, `setInterval` timer in worker, `localStorage` in worker, `unsafe-eval`)
- [ ] Original Tide UI preserved (popup, options, blocker overlay)
- [ ] Timer works (start/pause/resume/skip/stop; survives worker restart)
- [ ] Website blocking works (overlay + keyboard block during focus; overlay stays visible the whole session and follows pause/stop/finish — Task F1)
- [ ] Content ↔ SW transition contract implemented (`getTimerState`, `focusing`, `timer-paused`, `timer-stopped`, `timer-finished`)
- [ ] No duplicate session reports after worker restart; overdue restore ends with `ended_at = deadline` (Task C2)
- [ ] Audio works (per decision in Task A3)
- [ ] Settings and statistics work; user data preserved
- [ ] Permissions minimized; every permission justified
- [ ] No remote executable code; CSP compliant
- [ ] Message validation implemented
- [ ] Static validation, unit tests, and integration tests pass
- [ ] Manual browser tests completed and results recorded

---

## 8. Deliverables (at completion)

1. Fully migrated MV3 extension source
2. Updated `manifest.json`
3. Service worker implementation (`background.js`)
4. Migrated website-blocking implementation (content script)
5. Migrated storage implementation
6. Updated messaging architecture
7. Updated timer implementation (`chrome.alarms`)
8. Audio implementation (offscreen or popup)
9. Storage migration logic
10. Automated tests
11. Test execution results
12. Security audit report
13. MV2-to-MV3 change report
14. List of removed/replaced APIs
15. List of retained permissions with justification
16. Known limitations
17. Instructions to install unpacked extension
18. Instructions to build/package final extension

---

## 9. Official Documentation Reference

All agents (Builder, Tester, Maintainer, Documenter) must consult these official sources before implementing the corresponding area. These are the primary technical authority; the migration checklist and known issues docs should be read before any code changes.

### A. Migration fundamentals
| Topic | URL |
|-------|-----|
| Main migration guide | https://developer.chrome.com/docs/extensions/develop/migrate |
| Migration checklist | https://developer.chrome.com/docs/extensions/develop/migrate/checklist |
| Understanding Manifest V3 | https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3 |
| Known migration issues | https://developer.chrome.com/docs/extensions/develop/migrate/known-issues |

### B. Service workers, storage, alarms, offscreen
| Topic | URL |
|-------|-----|
| Migrate to extension service workers | https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers |
| Extension service worker lifecycle | https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle |
| Storage API | https://developer.chrome.com/docs/extensions/reference/api/storage |
| Alarms API | https://developer.chrome.com/docs/extensions/reference/api/alarms |
| Offscreen API | https://developer.chrome.com/docs/extensions/reference/api/offscreen |

### C. API migration
| Topic | URL |
|-------|-----|
| Declarative Net Request | https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest |
| Migrating blocking web requests | https://developer.chrome.com/docs/extensions/develop/migrate/blocking-web-requests |
| Scripting API | https://developer.chrome.com/docs/extensions/reference/api/scripting |
| Tabs API | https://developer.chrome.com/docs/extensions/reference/api/tabs |
| Runtime API | https://developer.chrome.com/docs/extensions/reference/api/runtime |
| Permissions API | https://developer.chrome.com/docs/extensions/reference/api/permissions |
| Action API | https://developer.chrome.com/docs/extensions/reference/api/action |

### D. Security
| Topic | URL |
|-------|-----|
| Improve extension security | https://developer.chrome.com/docs/extensions/develop/migrate/improve-security |
| Extension Content Security Policy | https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy |
| Extension security best practices | https://developer.chrome.com/docs/extensions/develop/security-privacy/stay-secure |
| Native messaging security | https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging |

### E. Testing
| Topic | URL |
|-------|-----|
| Test Chrome extensions | https://developer.chrome.com/docs/extensions/how-to/test |
| Chrome Extensions Samples | https://github.com/GoogleChrome/chrome-extensions-samples |
| Playwright extension testing | https://playwright.dev/docs/chrome-extensions |
| Extension Manifest Converter | https://github.com/GoogleChromeLabs/extension-manifest-converter |

### Doc-to-task mapping (quick reference)

| AGENTS.md section / task | Relevant docs |
|--------------------------|---------------|
| Section 1 (Architecture) | A1 (main migration guide), A3 (what-is-mv3) |
| Section 3 (Compatibility audit) | A1, A2, A4, B1–B3 |
| Task B1 (manifest rewrite) | A1, A3, C6 (action), C7 (permissions) |
| Task B2 (permissions) | C7 (permissions), C13 (tabs) |
| Task C1 (service worker) | B1, B2, C14 (runtime) |
| Task C2 (timer + alarms) | B2, B3 (alarms) |
| Task C3–C4 (storage) | B3 (storage) |
| Task C5 (notifications) | C14 (runtime), B1 |
| Task C6 (fetch) | C14 (runtime) |
| Task D2 (audio / offscreen) | B4 (offscreen) |
| Task E1–E3 (messaging) | C14 (runtime) |
| Task F1–F2 (content scripts) | C13 (tabs), C7 (permissions/host_permissions) |
| Task G1 (web_accessible_resources) | A1 (manifest reference) |
| Task H1–H4 (security) | D1–D4 |
| Task I1–I3 (testing) | E1–E4 |
| Task J1–J6 (manual browser testing) | E1, E3 |

---

**Status:** Batch 1 (Phases A–C) committed as `000e0de` (review verdict: APPROVE WITH NOTES); follow-ups recorded in Tasks B2, C2–C5, E1, E4, F1, H1, I2 and Section 6. Batch 2 (Phase D, offscreen audio) in progress.
