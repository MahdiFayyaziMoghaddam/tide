<div align="center">
<a href="https://tide.fm" target="_blank" rel="noopener noreferrer">
  <img src="tide_128.png" alt="Tide logo" width="120" height="120" style="display:block;margin:20px auto;border-radius:12px;">
</a>

<h1>Tide</h1>

<h3>A migration of the official Tide Chrome extension from Manifest V2 to Manifest V3.</h3>

A focus-timer and website-blocking extension that helps you stay focused. This repository contains the Manifest V3 port of the official [Tide](https://tide.fm) extension, preserving the original UI, timer, audio, blocking, settings, and statistics while replacing deprecated MV2 APIs with MV3 equivalents.

</div>

---

## What changed

| Area                 | MV2                                            | MV3                                            |
| -------------------- | ---------------------------------------------- | ---------------------------------------------- |
| Background           | Persistent background page (`background.html`) | Service worker (`background.js`)               |
| Browser action       | `chrome.browserAction`                         | `chrome.action`                                |
| Timer                | `setInterval` in-memory countdown              | `chrome.alarms` + timestamp storage            |
| Audio                | `<audio>` in background page                   | Offscreen document (`offscreen.html`)          |
| Popup/options access | `chrome.extension.getBackgroundPage()`         | Message-based API (`bgpage-shim.js`)           |
| Network client       | `XMLHttpRequest` / axios                       | `fetch`                                        |
| CSP                  | `unsafe-eval` + Google Analytics               | `script-src 'self'`; analytics removed         |
| Storage              | `localStorage` in background                   | `chrome.storage.sync` / `chrome.storage.local` |

All original features are preserved: focus timer (start/pause/resume/skip/stop), immersive website blocking with overlay, scene sounds and ring audio, volume/mute controls, settings and whitelist, focus statistics, notifications, and the popup/options UI.

---

## Install (unpacked)

1. Open Chrome → `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder (`I:\Projects\tide`).
4. Pin the extension and click its icon to open the popup.

> `host_permissions` includes `<all_urls>` so the content script can run on any page you focus; Chrome may prompt to grant host access on first load.

---

## Tests

```bash
node tests/timer-logic.test.js
node tests/scene-picker.test.js
node tests/static-validation.js
```

---

## References

- [Official Tide website](https://tide.fm)
- [Manifest V3 migration guide](https://developer.chrome.com/docs/extensions/develop/migrate)
- [Extension service workers](https://developer.chrome.com/docs/extensions/develop/migrate/to-service-workers)
- [Alarms API](https://developer.chrome.com/docs/extensions/reference/api/alarms)
- [Offscreen API](https://developer.chrome.com/docs/extensions/reference/api/offscreen)
- [Declarative Net Request](https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest)
- [Content Security Policy](https://developer.chrome.com/docs/extensions/reference/manifest/content-security-policy)

---

_Version 1.1.7 · Manifest V3_
