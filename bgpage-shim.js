// Replaces the MV2 chrome.extension.getBackgroundPage() surface for popup/options:
// exposes live settings/state objects backed by chrome.storage and SW messages.
(function () {
  "use strict";

  const DEFAULT_SETTINGS = {
    immersiveMode: false,
    whiteList: [],
    blackList: [],
    workMode: false,
    autoFocus: false,
    autoBreak: false,
    focusDuration: 1500000,
    breakDuration: 300000,
    longBreakDuration: 1200000,
    longBreakFrequency: 4,
    autoFocusCycle: 0,
  };
  const SCALAR_KEYS = [
    "immersiveMode",
    "workMode",
    "autoFocus",
    "autoBreak",
    "focusDuration",
    "breakDuration",
    "longBreakDuration",
    "longBreakFrequency",
    "autoFocusCycle",
  ];
  const LIST_KEYS = ["whiteList", "blackList"];

  function send(message) {
    return chrome.runtime.sendMessage(message).catch(() => null);
  }

  function normalizeSettings(value) {
    const source = value && typeof value === "object" ? value : {};
    const result = { ...DEFAULT_SETTINGS, ...source };
    for (const key of LIST_KEYS) if (!Array.isArray(result[key])) result[key] = [];
    return result;
  }

  const store = { settings: normalizeSettings({}) };
  const proxies = {};
  let suppressPersist = false;
  let savePending = false;

  function queueSave() {
    if (savePending || suppressPersist) return;
    savePending = true;
    Promise.resolve().then(() => {
      savePending = false;
      const value = { ...store.settings };
      for (const key of LIST_KEYS) value[key] = Array.from(store.settings[key] || []);
      chrome.storage.sync.set({ settings: value }).catch(() => {});
    });
  }

  function wrapList(key, raw) {
    return new Proxy(raw, {
      set(target, prop, value) {
        target[prop] = value;
        if (prop === "length" || /^\d+$/.test(String(prop))) queueSave();
        return true;
      },
      deleteProperty(target, prop) {
        delete target[prop];
        queueSave();
        return true;
      },
    });
  }

  for (const key of LIST_KEYS) {
    store.settings[key] = [];
    proxies[key] = wrapList(key, store.settings[key]);
  }

  const settingsObj = {};
  for (const key of SCALAR_KEYS) {
    Object.defineProperty(settingsObj, key, {
      enumerable: true,
      configurable: true,
      get() {
        return store.settings[key];
      },
      set(value) {
        if (value === store.settings[key]) return;
        store.settings[key] = value;
        queueSave();
      },
    });
  }
  for (const key of LIST_KEYS) {
    Object.defineProperty(settingsObj, key, {
      enumerable: true,
      configurable: true,
      get() {
        return proxies[key];
      },
      set(value) {
        if (value === proxies[key]) return;
        const raw = Array.isArray(value) ? value.slice() : [];
        store.settings[key] = raw;
        proxies[key] = wrapList(key, raw);
        queueSave();
      },
    });
  }

  function applySettings(value) {
    const next = normalizeSettings(value);
    const previous = suppressPersist;
    suppressPersist = true;
    for (const key of SCALAR_KEYS) if (next[key] !== store.settings[key]) settingsObj[key] = next[key];
    for (const key of LIST_KEYS) {
      if (JSON.stringify(next[key]) !== JSON.stringify(store.settings[key])) settingsObj[key] = next[key];
    }
    suppressPersist = previous;
  }

  const timer = {
    status: "stop",
    stage: "focus",
    duration: 0,
    remain: 0,
    started_at: 0,
    deadline: 0,
    paused_at: 0,
    start() {
      send({ type: "START_TIMER" }).then(refreshTimer);
    },
    continue() {
      send({ type: "RESUME_TIMER" }).then(refreshTimer);
    },
    pause() {
      send({ type: "PAUSE_TIMER" }).then(refreshTimer);
    },
    stop() {
      send({ type: "STOP_TIMER" }).then(refreshTimer);
    },
    skip() {
      send({ type: "SKIP_TIMER" }).then(refreshTimer);
    },
    reset() {
      send({ type: "RESET_TIMER" }).then(refreshTimer);
    },
    setFocusDuration(ms) {
      send({ type: "SET_FOCUS_DURATION", duration: ms }).then(refreshTimer);
    },
  };

  const picker = {
    scenes: [],
    current: 0,
    setIndex(index) {
      const next = Number(index);
      if (!Number.isInteger(next) || next < 0) return;
      if (picker.current !== next) picker.current = next;
      send({ type: "SET_INDEX", index: next }).then(refreshPlayer);
    },
  };

  const player = {
    status: "stop",
    progress: 0,
    muted: false,
    play() {
      send({ type: "PLAY" }).then(refreshPlayer);
    },
    pause() {
      send({ type: "PAUSE" }).then(refreshPlayer);
    },
    stop() {
      send({ type: "STOP" }).then(refreshPlayer);
    },
    setUrl() {
      // Scene sound URLs are owned by the service worker's picker.
    },
    muteOn() {
      send({ type: "MUTE_TOGGLE" }).then(refreshPlayer);
    },
    muteOff() {
      send({ type: "MUTE_TOGGLE" }).then(refreshPlayer);
    },
  };

  const records = {
    fetchRecords() {
      return send({ type: "GET_RECORDS" }).then((result) => result || {});
    },
  };

  const pageHistories = {
    getLocalLogs() {
      return chrome.storage.local
        .get("batchStore")
        .then((data) => data.batchStore || [])
        .catch(() => []);
    },
  };

  function applyTimerState(state) {
    if (!state) return;
    const keys = ["status", "stage", "duration", "remain", "started_at", "deadline", "paused_at"];
    for (const key of keys) {
      if (state[key] !== undefined && timer[key] !== state[key]) timer[key] = state[key];
    }
  }

  let lastScenesKey = "";

  function applyPlayerState(snapshot) {
    if (!snapshot) return;
    if (snapshot.player) {
      const next = snapshot.player;
      for (const key of ["status", "progress", "muted"]) {
        if (next[key] !== undefined && player[key] !== next[key]) player[key] = next[key];
      }
    }
    if (snapshot.picker) {
      const scenes = Array.isArray(snapshot.picker.scenes) ? snapshot.picker.scenes : [];
      const scenesKey = JSON.stringify(scenes);
      if (scenesKey !== lastScenesKey) {
        lastScenesKey = scenesKey;
        picker.scenes = scenes;
      }
      if (Number.isInteger(snapshot.picker.current) && picker.current !== snapshot.picker.current) {
        picker.current = snapshot.picker.current;
      }
    }
  }

  function refreshTimer() {
    return send({ type: "GET_TIMER_STATE" }).then(applyTimerState);
  }

  function refreshPlayer() {
    return send({ type: "GET_PLAYER_STATE" }).then(applyPlayerState);
  }

  const bgPage = {
    settings: settingsObj,
    timer,
    picker,
    player,
    records,
    pageHistories,
    userInfos: null,
    initUserInfos() {
      return send({ type: "REFRESH_USER" }).then((result) => {
        if (result && result.userInfos !== undefined) bgPage.userInfos = result.userInfos;
        return result;
      });
    },
    logout(data) {
      return send({ type: "LOGOUT", data: data || {} }).then(() => {
        bgPage.userInfos = null;
      });
    },
    requestLogin() {
      return send({ type: "REQUEST_LOGIN" });
    },
  };

  window.__tideBgPage = function () {
    return bgPage;
  };

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "sync" && changes.settings) applySettings(changes.settings.newValue);
    if (areaName === "local" && changes.userInfos) bgPage.userInfos = changes.userInfos.newValue || null;
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== "string") return false;
    if (message.type === "logined" && message.userInfos !== undefined) bgPage.userInfos = message.userInfos;
    if (message.type === "logout") bgPage.userInfos = null;
    return false;
  });

  async function preload() {
    const [settingsResult, localResult] = await Promise.all([
      chrome.storage.sync.get("settings").catch(() => ({})),
      chrome.storage.local.get("userInfos").catch(() => ({})),
    ]);
    applySettings(settingsResult.settings);
    bgPage.userInfos = localResult.userInfos || null;
    const [playerState, timerState] = await Promise.all([send({ type: "GET_PLAYER_STATE" }), send({ type: "GET_TIMER_STATE" })]);
    applyPlayerState(playerState);
    applyTimerState(timerState);
  }

  let polling = false;
  function poll() {
    if (polling) return;
    polling = true;
    Promise.all([send({ type: "GET_TIMER_STATE" }), send({ type: "GET_PLAYER_STATE" })])
      .then(([timerState, playerState]) => {
        applyTimerState(timerState);
        applyPlayerState(playerState);
      })
      .finally(() => {
        polling = false;
      });
  }

  window.__tideReady = function (callback) {
    preload()
      .catch(() => {})
      .then(() => {
        if (location.pathname.indexOf("popup.html") !== -1) setInterval(poll, 500);
        callback();
      });
  };
})();
