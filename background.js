// Tide service worker (Manifest V3). Ported from the MV2 background page; no DOM access.
"use strict";

const API_BASE = "https://tide-api.moreless.io";

const TIMER_KEY = "timer";
const SCHEMA_VERSION = 1;

const ALARM = {
  tick: "tide-tick",
  deadline: "tide-deadline",
  flush: "tide-page-history-flush",
  serverTime: "tide-server-time",
  tokenRefresh: "tide-token-refresh",
};

const DEFAULT_SETTINGS = {
  immersiveMode: false,
  whiteList: [],
  workMode: false,
  autoFocus: false,
  autoBreak: false,
  focusDuration: 1500000,
  breakDuration: 300000,
  longBreakDuration: 1200000,
  longBreakFrequency: 4,
  autoFocusCycle: 0,
};

const ZERO_RECORDS = {
  this_week_duration: 0,
  this_week_times: 0,
  today_duration: 0,
  today_times: 0,
  total_duration: 0,
  total_times: 0,
};

let settings = { ...DEFAULT_SETTINGS };
let userInfos = null;
let recordsData = { ...ZERO_RECORDS };
let clockOffset = 0; // server time minus local time, ms

function logError(error) {
  console.error("[tide]", error);
}

function msg(key, ...substitutions) {
  return chrome.i18n.getMessage(key, substitutions);
}

function normalizeSettings(value) {
  const source = value && typeof value === "object" ? value : {};
  const result = { ...DEFAULT_SETTINGS, ...source };
  if (!Array.isArray(result.whiteList)) result.whiteList = [];
  return result;
}

// ---------------------------------------------------------------- API client

async function request({ url, method = "GET", data, params }) {
  const query = params ? `?${new URLSearchParams(params)}` : "";
  const timeout = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined;
  const response = await fetch(API_BASE + url + query, {
    method,
    credentials: "include",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "ML-AppID": "7",
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: timeout,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 || (body && body.code === 401)) await clearAuth();
    throw body || { code: -1, msg: response.statusText };
  }
  return body || { msg: "ok" };
}

// ---------------------------------------------------------------- scenes & picker

const FALLBACK_SCENES = [
  {
    id: "ocean",
    name: { "zh-Hans": "海浪", "zh-Hant": "海洋", en: "Ocean" },
    sound_url: "https://pics.tide.moreless.io/chrome/scene_ocean.mp3",
    cover_url: "http://pics.tide.moreless.io/preset_img/preset_focus_ocean.jpeg",
    scene_masks: ["170,170,170,0.56", "8,8,8,0.56"],
    primary_color: "21,95,106,1",
  },
  {
    id: "rain",
    name: { "zh-Hans": "雨天", "zh-Hant": "雨天", en: "Rain" },
    sound_url: "https://pics.tide.moreless.io/chrome/scene_rain.mp3",
    cover_url: "http://pics.tide.moreless.io/preset_img/preset_focus_rain.jpeg",
    scene_masks: ["157,211,255,0.56", "0,40,80,0.56"],
    primary_color: "28,53,23,1",
  },
  {
    id: "forest",
    name: { "zh-Hans": "森林", "zh-Hant": "森林", en: "Forest" },
    sound_url: "https://pics.tide.moreless.io/chrome/scene_forest.mp3",
    cover_url: "http://pics.tide.moreless.io/scenes/ln1kjd0GnkYXV_LsgFjOlsQRav5j",
    scene_masks: ["145,255,199,0.56", "0,60,0,0.56"],
    primary_color: "6, 39, 12, 1",
  },
  {
    id: "muse",
    name: { "zh-Hans": "冥想", "zh-Hant": "冥想", en: "Muse" },
    sound_url: "https://pics.tide.moreless.io/chrome/scene_meditation.mp3",
    cover_url: "http://pics.tide.moreless.io/preset_img/preset_focus_muse.jpeg",
    scene_masks: ["234,189,255,0.56", "33,2,63,0.56"],
    primary_color: "96,91,90,1",
  },
  {
    id: "cafe",
    name: { "zh-Hans": "咖啡", "zh-Hant": "咖啡店", en: "Café" },
    sound_url: "https://pics.tide.moreless.io/chrome/scene_coffee.mp3",
    cover_url: "http://pics.tide.moreless.io/scenes/FsHwADXbmEVcvdx7arLfykNsk-k6",
    scene_masks: ["255,158,128,0.56", "123,29,0,0.56"],
    primary_color: "30,30,30,1.0",
  },
];

let picker = { scenes: FALLBACK_SCENES, current: 0 };

function validSceneIndex(index) {
  return Number.isInteger(index) && index >= 0 && index < picker.scenes.length;
}

function isValidVolume(volume) {
  return typeof volume === "number" && Number.isFinite(volume) && volume >= 0 && volume <= 1;
}

function clampSceneIndex(index) {
  if (!Number.isInteger(index) || index < 0) return 0;
  return index >= picker.scenes.length ? 0 : index;
}

function sceneSoundUrl() {
  const scene = picker.scenes[picker.current];
  return scene && typeof scene.sound_url === "string" ? scene.sound_url : "";
}

function persistPicker() {
  return chrome.storage.local
    .set({ picker: { scenes: picker.scenes, current: picker.current } })
    .catch(logError);
}

// Original scene-picker setIndex: only acts on a real change.
function setScene(index) {
  if (!validSceneIndex(index) || picker.current === index) return;
  picker.current = index;
  persistPicker();
  player.setUrl(sceneSoundUrl());
}

async function loadPicker() {
  const stored = (await chrome.storage.local.get("picker")).picker;
  if (!stored || !Array.isArray(stored.scenes) || !stored.scenes.length) return;
  picker = { scenes: stored.scenes, current: 0 };
  picker.current = validSceneIndex(stored.current) ? stored.current : 0;
}

async function refreshScenes() {
  const configs = await request({ url: "/v1/chrome_ext/configs" });
  if (!configs || !Array.isArray(configs.scenes) || !configs.scenes.length) return;
  picker.scenes = configs.scenes;
  picker.current = clampSceneIndex(picker.current);
  await persistPicker();
  player.setUrl(sceneSoundUrl());
}

// ---------------------------------------------------------------- audio player (offscreen)

const OFFSCREEN_URL = chrome.runtime.getURL("offscreen.html");
const EXTENSION_ORIGIN = chrome.runtime.getURL("");

const PRIVILEGED_PLAYER_TYPES = [
  "GET_PLAYER_STATE",
  "PLAY",
  "PAUSE",
  "STOP",
  "MUTE_TOGGLE",
  "SET_VOLUME",
  "SET_SCENE",
  "SET_INDEX",
  "NEXT_SCENE",
  "PREV_SCENE",
];

// Extension-page-only contract (popup/options <-> service worker):
// timer: GET_TIMER_STATE, START_TIMER, PAUSE_TIMER, RESUME_TIMER, SKIP_TIMER, STOP_TIMER, RESET_TIMER, SET_FOCUS_DURATION
// settings: GET_SETTINGS, SET_SETTINGS; account: GET_USER, REFRESH_USER, REQUEST_LOGIN, LOGOUT
// data: GET_RECORDS, GET_PAGE_HISTORIES; player/scene: PRIVILEGED_PLAYER_TYPES
// content script: getTimerState, closeCurrentTab, addViewHistory, stopFocus, loginWithCode
// offscreen: player-play, player-pause, player-progress, offscreen-idle
const EXTENSION_PAGE_TYPES = new Set([
  ...PRIVILEGED_PLAYER_TYPES,
  "GET_TIMER_STATE",
  "START_TIMER",
  "PAUSE_TIMER",
  "RESUME_TIMER",
  "SKIP_TIMER",
  "STOP_TIMER",
  "RESET_TIMER",
  "SET_FOCUS_DURATION",
  "GET_SETTINGS",
  "SET_SETTINGS",
  "GET_USER",
  "REFRESH_USER",
  "REQUEST_LOGIN",
  "LOGOUT",
  "GET_RECORDS",
  "GET_PAGE_HISTORIES",
]);

const MESSAGE_TYPES = new Set([
  ...EXTENSION_PAGE_TYPES,
  "player-play",
  "player-pause",
  "player-progress",
  "offscreen-idle",
  "getTimerState",
  "closeCurrentTab",
  "addViewHistory",
  "stopFocus",
  "loginWithCode",
]);

// Player state lives here in the worker so it survives offscreen document close/recreate.
const player = {
  status: "stop",
  progress: 0,
  muted: false,
  play() {
    player.status = "playing";
    postOffscreen({ type: "offscreen-play", url: sceneSoundUrl(), muted: player.muted }, true);
  },
  pause() {
    player.status = "pause";
    postOffscreen({ type: "offscreen-pause" });
  },
  stop() {
    player.status = "stop";
    player.progress = 0;
    postOffscreen({ type: "offscreen-stop" });
  },
  setUrl(url) {
    if (typeof url !== "string" || !url) return;
    postOffscreen({ type: "offscreen-set-url", url });
  },
  muteOn() {
    player.muted = false;
    savePlayerMuted();
    postOffscreen({ type: "offscreen-mute", muted: false });
  },
  muteOff() {
    player.muted = true;
    savePlayerMuted();
    postOffscreen({ type: "offscreen-mute", muted: true });
  },
};

function savePlayerMuted() {
  chrome.storage.local.set({ player: { muted: player.muted } }).catch(logError);
}

let offscreenCreating = null;
let offscreenQueue = Promise.resolve();

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return contexts.length > 0;
  }
  return Boolean(chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument()));
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["AUDIO_PLAYBACK"],
        justification: "Play scene and notification sounds",
      })
      .catch(async (error) => {
        // A concurrent caller may have created it already.
        if (!(await hasOffscreenDocument())) throw error;
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  await offscreenCreating;
}

async function closeOffscreenDocument() {
  if (!(await hasOffscreenDocument())) return;
  await chrome.offscreen.closeDocument().catch(logError);
}

// Messages are serialized so rapid play/pause/stop calls reach the document in order.
function postOffscreen(message, ensure = false) {
  offscreenQueue = offscreenQueue
    .then(async () => {
      if (ensure) await ensureOffscreenDocument();
      else if (!(await hasOffscreenDocument())) return;
      await chrome.runtime.sendMessage(message);
    })
    .catch(logError);
  return offscreenQueue;
}

function handleOffscreenIdle() {
  if (player.status !== "stop") return;
  offscreenQueue = offscreenQueue.then(closeOffscreenDocument).catch(logError);
}

function ringPlay() {
  postOffscreen({ type: "offscreen-ring" }, true);
}

function playerSnapshot() {
  return {
    player: { status: player.status, progress: player.progress, muted: player.muted },
    picker: { scenes: picker.scenes, current: picker.current },
  };
}

// ---------------------------------------------------------------- timer state

function blankTimer() {
  return {
    status: "stop",
    stage: "focus",
    started_at: 0,
    duration: 0,
    remain: 0,
    deadline: 0,
    paused_at: 0,
    cycle: 0,
    autoFocusCount: 0,
    focusFinishedAt: 0,
    pauses: [],
  };
}

function buildStages() {
  if (!settings.workMode) return ["focus"];
  if (!settings.longBreakFrequency) return ["focus", "break"];
  const stages = [];
  for (let i = 0; i < settings.longBreakFrequency - 1; i += 1) stages.push("focus", "break");
  stages.push("focus", "long_break");
  return stages;
}

function stageDuration(stage) {
  if (stage === "break") return settings.breakDuration;
  if (stage === "long_break") return settings.longBreakDuration;
  return settings.focusDuration;
}

function applyStage(state) {
  const stages = buildStages();
  const stage = stages[state.cycle % stages.length];
  state.stage = stage;
  state.duration = stageDuration(stage);
  state.remain = state.duration;
  state.deadline = 0;
  state.started_at = 0;
  state.paused_at = 0;
  state.status = "stop";
}

async function readTimer() {
  const stored = (await chrome.storage.local.get(TIMER_KEY))[TIMER_KEY];
  return stored ? { ...blankTimer(), ...stored } : blankTimer();
}

function remaining(state) {
  return state.status === "playing" ? Math.max(0, state.deadline - Date.now()) : state.remain;
}

function updateBadge(state) {
  if (state.status === "playing" && state.stage === "focus") {
    const minutes = Math.ceil((state.deadline - Date.now()) / 60000);
    chrome.action.setBadgeText({ text: minutes > 0 ? String(minutes) : "" });
  } else if (state.status === "playing") {
    chrome.action.setBadgeText({ text: msg("badgeTestRest") });
  } else {
    chrome.action.setBadgeText({ text: "" });
  }
}

async function timerSnapshot() {
  const state = await readTimer();
  return {
    status: state.status,
    stage: state.stage,
    duration: state.duration,
    remain: remaining(state),
    started_at: state.started_at,
    deadline: state.deadline,
    paused_at: state.paused_at,
    paused: state.status === "pause",
    cycle: state.cycle,
  };
}

async function syncTimerAlarms(state) {
  if (state.status !== "playing") {
    await chrome.alarms.clear(ALARM.tick);
    await chrome.alarms.clear(ALARM.deadline);
    return;
  }
  chrome.alarms.create(ALARM.tick, { periodInMinutes: 0.5 });
  chrome.alarms.create(ALARM.deadline, { when: state.deadline });
}

function isWhitelistedTab(tab) {
  if (!tab || !tab.url) return false;
  const host = tab.url.split("/")[2] || "";
  return settings.whiteList.some((entry) => entry && host.includes(entry));
}

async function broadcast(message) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(
    tabs.map((tab) => {
      if (!tab.url || isWhitelistedTab(tab)) return undefined;
      return chrome.tabs.sendMessage(tab.id, message).catch(() => {});
    })
  );
}

function broadcastWhitelistUpdate(snapshot) {
  return chrome.tabs.query({}).then((tabs) =>
    Promise.all(
      tabs.map((tab) => {
        if (!tab.url) return undefined;
        const message = isWhitelistedTab(tab) ? { type: "timer-stopped" } : { type: "focusing", ...snapshot };
        return chrome.tabs.sendMessage(tab.id, message).catch(() => {});
      })
    )
  );
}

async function persist(state) {
  await chrome.storage.local.set({ [TIMER_KEY]: state });
  await syncTimerAlarms(state);
  updateBadge(state);
}

// Mutations run one at a time so message and alarm handlers cannot interleave.
let queue = Promise.resolve();
function serial(task) {
  const run = queue.then(task, task);
  queue = run.then(
    () => {},
    () => {}
  );
  return run;
}

let pendingTransitions = [];
let postPersistEffects = [];
let needsReportFlush = false;

function queueTransition(message) {
  if (message.type === "focusing" && !settings.immersiveMode) return;
  pendingTransitions.push(message);
}

function afterPersist(effect) {
  postPersistEffects.push(effect);
}

function queueReport(record) {
  if (!record) return;
  afterPersist(() => appendHeldRecord(record));
  needsReportFlush = true;
}

async function runPostPersist() {
  const effects = postPersistEffects;
  postPersistEffects = [];
  const transitions = pendingTransitions;
  pendingTransitions = [];
  for (const effect of effects) await effect();
  for (const message of transitions) await broadcast(message).catch(logError);
  if (needsReportFlush) {
    needsReportFlush = false;
    flushHeldRecords().catch(logError);
  }
}

function op(mutate) {
  // Wait for init outside the queue so queued work cannot block startup.
  return ready.then(() =>
    serial(async () => {
      const state = await readTimer();
      await mutate(state);
      await persist(state);
      await runPostPersist();
      return state;
    })
  );
}

// ---------------------------------------------------------------- timer actions

function startState(state) {
  if (state.status === "playing") return;
  if (state.remain <= 0) return;
  // A focus session older than an hour starts a fresh cycle.
  if (state.stage === "focus" && state.focusFinishedAt && Date.now() > state.focusFinishedAt + 3600000) state.cycle = 0;
  state.status = "playing";
  state.started_at = Date.now();
  state.deadline = state.started_at + state.remain;
  state.paused_at = 0;
  if (state.stage === "focus") {
    player.play();
    if (typeof queueTransition === "function") {
      queueTransition({
        type: "focusing",
        remain: state.remain,
        started_at: state.started_at,
        duration: state.duration,
        deadline: state.deadline,
      });
    }
  }
}

function resumeState(state) {
  if (state.status !== "pause") return;
  closePause(state);
  state.status = "playing";
  state.deadline = Date.now() + state.remain;
  if (state.stage === "focus") {
    player.play();
    if (typeof queueTransition === "function") {
      queueTransition({
        type: "focusing",
        remain: state.remain,
        started_at: state.started_at,
        duration: state.duration,
        deadline: state.deadline,
      });
    }
  }
}

function pauseState(state) {
  if (state.status !== "playing") return;
  state.remain = remaining(state);
  state.deadline = 0;
  state.status = "pause";
  state.paused_at = Date.now();
  if (state.stage === "focus") {
    player.pause();
    if (typeof queueTransition === "function") {
      queueTransition({ type: "timer-paused", remain: state.remain });
    }
  }
}

function closePause(state) {
  if (!state.paused_at) return;
  const now = Date.now();
  state.pauses.push({ started_at: state.paused_at, ended_at: now, duration: now - state.paused_at });
  state.paused_at = 0;
}

async function stopState(state) {
  if (state.status === "playing") state.remain = remaining(state);
  const wasFocus = state.stage === "focus";
  if (wasFocus) {
    closePause(state);
    queueReport(buildRecord(state, false, false));
    player.stop();
  }
  state.remain = state.duration;
  state.deadline = 0;
  state.status = "stop";
  state.pauses = [];
  state.cycle = 0;
  state.autoFocusCount = 0;
  applyStage(state);
  if (wasFocus) queueTransition({ type: "timer-stopped" });
}

async function skipState(state) {
  if (state.status !== "playing") return;
  await finishState(state, true);
}

function resetState(state) {
  if (state.status === "playing") return;
  state.status = "stop";
  state.started_at = 0;
  state.deadline = 0;
  state.paused_at = 0;
  state.pauses = [];
  applyStage(state);
  player.stop();
  queueTransition({ type: "timer-stopped" });
}

async function setFocusDuration(duration) {
  settings = { ...settings, focusDuration: duration };
  await chrome.storage.sync.set({ settings, focusDuration: duration });
  await op((state) => {
    if (state.status !== "stop") return;
    applyStage(state);
    queueTransition({ type: "timer-stopped" });
  });
}

async function tickState(state) {
  if (state.status !== "playing") return;
  state.remain = remaining(state);
  if (state.remain <= 0) await finishState(state, false, state.deadline);
}

async function finishState(state, silent, endedAt, autoStart = true) {
  if (state.status !== "playing") return;
  if (state.status === "playing") state.remain = remaining(state);
  const stages = buildStages();
  const finishedStage = state.stage;
  const finishedDuration = state.duration;
  const lastBreak = Boolean(settings.autoFocusCycle) && state.autoFocusCount + 1 >= settings.autoFocusCycle;
  const todayTimes = recordsData.today_times + 1;
  const nextIsLongBreak = stages[(state.cycle + 1) % stages.length] === "long_break";
  const record = buildRecord(state, true, finishedStage !== "focus", endedAt);

  state.status = "finish";
  state.pauses = [];
  if (finishedStage === "focus") state.focusFinishedAt = endedAt || Date.now();
  state.cycle = (state.cycle + 1) % stages.length;
  const entered = stages[state.cycle];
  applyStage(state);
  player.stop();

  if (!silent) {
    if (finishedStage === "focus") queueTransition({ type: "timer-finished" });
    else queueTransition({ type: "timer-stopped" });
  }
  queueReport(record);
  if (!silent) {
    afterPersist(() => {
      if (finishedStage === "focus") focusFinishNotification(finishedDuration, todayTimes, lastBreak, nextIsLongBreak);
      else if (lastBreak) lastBreakFinishNotification();
      else breakFinishNotification();
    });
  }

  if (!autoStart) return;
  if (settings.workMode && entered === "focus" && settings.autoFocus) {
    state.autoFocusCount += 1;
    // Only durably stop when autoFocusCycle is set and has been reached. A cycle of 0 means
    // unlimited auto-focus, so the timer keeps alternating focus/break until the user stops it.
    if (settings.autoFocusCycle && state.autoFocusCount >= settings.autoFocusCycle) {
      state.autoFocusCount = 0;
      return;
    }
    startState(state);
  } else if (settings.workMode && (entered === "break" || entered === "long_break") && settings.autoBreak) {
    startState(state);
  }
}

// ---------------------------------------------------------------- records

function todayRange() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const day = now.getDate();
  return [new Date(year, month, day) / 1000, new Date(year, month, day, 23, 59, 59) / 1000];
}

function weekRange() {
  const now = new Date();
  const dayOfWeek = now.getDay();
  const day = now.getDate();
  const month = now.getMonth();
  const year = now.getFullYear();
  if (dayOfWeek) {
    return [new Date(year, month, day - dayOfWeek + 1) / 1000, new Date(year, month, day + (7 - dayOfWeek), 23, 59, 59) / 1000];
  }
  return [new Date(year, month, day - 7) / 1000, new Date(year, month, day, 23, 59, 59) / 1000];
}

function buildRecord(state, finished, rest, endedAt) {
  const progress = state.duration - state.remain;
  if (progress < 0) return null;

  const startedAt = state.started_at / 1000;
  const endedSeconds = endedAt ? endedAt / 1000 : Date.now() / 1000;
  const baseScore = 20;
  const negativeScore = parseInt(Math.random() * 21 + 50, 10);
  const positiveScore = 15;

  return {
    started_at: startedAt,
    ended_at: endedSeconds,
    duration: parseInt(state.duration / 1000, 10),
    progress: parseInt(progress / 1000, 10),
    focus_mode: rest ? "rest" : settings.immersiveMode ? "immersive" : "normal",
    finished_type: finished ? "finish" : "giveup",
    pauses: state.pauses.map((entry) => ({
      started_at: entry.started_at / 1000,
      ended_at: entry.ended_at / 1000,
      duration: parseInt(entry.duration / 1000, 10),
    })),
    base_score: baseScore,
    negative_score: negativeScore,
    positive_score: positiveScore,
    total_score: Math.min(100, baseScore + negativeScore + positiveScore),
    local_id: crypto.randomUUID(),
    version: 1,
    device_id: "chrome",
    record_at: endedSeconds,
    client_platform: "Chrome",
    client_version: "1.0.1",
  };
}

let reportLedger = Promise.resolve();

function ledger(task) {
  const run = reportLedger.then(task, task);
  reportLedger = run.then(
    () => {},
    () => {}
  );
  return run;
}

function appendHeldRecord(record) {
  return ledger(async () => {
    const held = (await chrome.storage.local.get("heldRecords")).heldRecords || [];
    held.push(record);
    if (held.length > 10000) held.splice(0, 1);
    await chrome.storage.local.set({ heldRecords: held });
  });
}

function removeHeldRecords(sentIds) {
  return ledger(async () => {
    const held = (await chrome.storage.local.get("heldRecords")).heldRecords || [];
    await chrome.storage.local.set({ heldRecords: held.filter((record) => !sentIds.has(record.local_id)) });
  });
}

let flushingHeld = null;

function flushHeldRecords() {
  if (!flushingHeld) {
    flushingHeld = sendHeldRecords().finally(() => {
      flushingHeld = null;
    });
  }
  return flushingHeld;
}

async function sendHeldRecords() {
  while (userInfos) {
    const held = (await chrome.storage.local.get("heldRecords")).heldRecords || [];
    if (!held.length) return;
    try {
      await request({ method: "POST", url: "/v1/chrome_ext/users/self/focus/records", data: { records: held } });
    } catch (error) {
      logError(error);
      return;
    }
    await removeHeldRecords(new Set(held.map((record) => record.local_id)));
    await fetchRecords();
  }
}

async function getLocalRecords() {
  const held = (await chrome.storage.local.get("heldRecords")).heldRecords;
  if (!held) return { ...ZERO_RECORDS };

  let weekDuration = 0;
  let weekTimes = 0;
  let todayDuration = 0;
  let todayTimes = 0;
  let totalDuration = 0;
  let totalTimes = 0;
  const today = todayRange();
  const week = weekRange();

  for (const record of held) {
    let inWeek = false;
    if (week[0] <= record.started_at && record.ended_at <= week[1]) {
      weekDuration += record.ended_at - record.started_at;
      weekTimes += 1;
      inWeek = true;
    } else if (record.started_at <= week[0] && week[0] <= record.ended_at && record.ended_at <= week[1]) {
      weekDuration += record.ended_at - week[0];
      weekTimes += 1;
      inWeek = true;
    } else if (week[0] <= record.started_at && week[1] <= record.ended_at) {
      weekDuration += record.ended_at - record.started_at;
      weekTimes += 1;
      inWeek = true;
    }

    if (inWeek) {
      if (today[0] <= record.started_at && record.ended_at <= today[1]) {
        todayDuration += record.ended_at - record.started_at;
        todayTimes += 1;
      } else if (record.started_at <= today[0] && today[0] <= record.ended_at && record.ended_at <= today[1]) {
        todayDuration += record.ended_at - today[0];
        todayTimes += 1;
      } else if (today[0] <= record.started_at && today[1] <= record.ended_at) {
        todayDuration += record.ended_at - record.started_at;
        todayTimes += 1;
      }
    }

    totalDuration += record.duration;
    totalTimes += 1;
  }

  return {
    this_week_duration: weekDuration,
    this_week_times: weekTimes,
    today_duration: todayDuration,
    today_times: todayTimes,
    total_duration: totalDuration,
    total_times: totalTimes,
  };
}

async function fetchRecords() {
  if (userInfos) {
    try {
      recordsData = await request({
        url: "/v1/chrome_ext/users/self/focus/records/report",
        params: {
          time_zone_offset: -60 * new Date().getTimezoneOffset(),
          localtime: parseInt(Date.now() / 1000, 10),
        },
      });
      return recordsData;
    } catch (error) {
      logError(error);
    }
  }
  recordsData = await getLocalRecords();
  return recordsData;
}

// ---------------------------------------------------------------- page histories

async function syncServerTime() {
  const response = await request({ url: "/v1/server_time" });
  clockOffset = 1000 * response.timestamp - Date.now();
  await chrome.storage.local.set({ clockOffset });
}

function addLog(log) {
  if (!log || typeof log.url !== "string" || typeof log.duration !== "number") return Promise.resolve();
  return serial(async () => {
    const stored = (await chrome.storage.local.get("batchStore")).batchStore || [];
    stored.push({
      id: crypto.randomUUID(),
      url: log.url,
      duration: log.duration,
      started_at: Date.now() + clockOffset - log.duration,
    });
    if (stored.length > 10000) stored.splice(0, 1);
    await chrome.storage.local.set({ batchStore: stored });
    if (userInfos) chrome.alarms.create(ALARM.flush, { delayInMinutes: 0.5 });
  });
}

let flushingLogs = null;

function flushPendingLogs() {
  if (!flushingLogs) {
    flushingLogs = sendLogs().finally(() => {
      flushingLogs = null;
    });
  }
  return flushingLogs;
}

async function sendLogs() {
  if (!userInfos) return;
  const logs = (await chrome.storage.local.get("batchStore")).batchStore || [];
  if (!logs.length) return;
  const records = logs.map((entry) => ({
    domain: entry.url.split("/")[2],
    started_at: parseInt(entry.started_at / 1000, 10),
    duration: parseInt(entry.duration / 1000, 10),
  }));
  try {
    await request({
      method: "POST",
      url: "/v1/chrome_ext/page_histories",
      data: { records, time_zone_offset: -60 * new Date().getTimezoneOffset() },
    });
  } catch (error) {
    logError(error);
    return;
  }
  const sentIds = new Set(logs.map((entry) => entry.id));
  await serial(async () => {
    const stored = (await chrome.storage.local.get("batchStore")).batchStore || [];
    await chrome.storage.local.set({ batchStore: stored.filter((entry) => !sentIds.has(entry.id)) });
  });
}

// ---------------------------------------------------------------- notifications

function durationText(seconds) {
  const totalMinutes = parseInt(seconds / 60, 10);
  const remainderSeconds = seconds % 60;
  const minutes = totalMinutes % 60;
  const hours = parseInt(totalMinutes / 60, 10);
  if (hours) return `${hours} ${msg("simplifiedHr")} ${minutes} ${msg("simplifiedMin")}`;
  if (minutes) return `${minutes} ${msg("simplifiedMin")}`;
  return `${remainderSeconds} ${msg("simplifiedSec")}`;
}

function notify(id, options) {
  chrome.notifications.create(id, options).catch(logError);
  ringPlay();
}

function focusFinishNotification(duration, todayTimes, lastBreak, nextIsLongBreak) {
  const durationLabel = durationText(duration / 1000);
  const frequency = String(settings.longBreakFrequency);
  let title;
  let message;
  let buttons = [];

  if (settings.workMode) {
    if (settings.autoBreak || settings.autoFocus) {
      title = nextIsLongBreak
        ? msg("notifications_focus_finish_title_1", frequency)
        : msg("notifications_focus_finish_title_0", durationLabel);
      if (settings.autoBreak) {
        message = nextIsLongBreak ? msg("notifications_focus_finish_message_4") : msg("notifications_focus_finish_message_3");
      } else {
        message = nextIsLongBreak ? msg("notifications_focus_finish_message_2") : msg("notifications_focus_finish_message_1");
        buttons = [{ title: msg("notifications_buttons_0") }, { title: msg("notifications_buttons_2") }];
      }
    } else {
      title = msg("notifications_focus_finish_title_0", durationLabel);
      message = msg("notifications_focus_finish_message_1");
      buttons = [{ title: msg("notifications_buttons_0") }, { title: msg("notifications_buttons_2") }];
    }
  } else {
    title = nextIsLongBreak
      ? msg("notifications_focus_finish_title_1", frequency)
      : msg("notifications_focus_finish_title_0", durationLabel);
    message = msg("notifications_focus_finish_message_0", String(todayTimes));
  }

  if (lastBreak) {
    title = nextIsLongBreak ? msg("notifications_focus_finish_title_4", frequency) : msg("notifications_focus_finish_title_3");
    buttons = [{ title: msg("notifications_buttons_0") }, { title: msg("notifications_buttons_3") }];
  }

  notify(`focus_finish|${crypto.randomUUID()}`, {
    type: "basic",
    iconUrl: "tide_48.png",
    title,
    message,
    buttons,
  });
}

function breakFinishNotification() {
  if (!settings.workMode) return;
  notify(`break_finish|${crypto.randomUUID()}`, {
    type: "basic",
    iconUrl: "tide_48.png",
    title: msg("notifications_break_finish_title_0"),
    message: settings.autoBreak ? msg("notifications_break_finish_message_1") : msg("notifications_break_finish_message_0"),
    buttons: settings.autoBreak ? [] : [{ title: msg("notifications_buttons_1") }],
  });
}

function lastBreakFinishNotification() {
  if (!settings.workMode) return;
  notify(`break_finish|${crypto.randomUUID()}`, {
    type: "basic",
    iconUrl: "tide_48.png",
    title: msg("notifications_break_finish_title_0"),
    message: msg("notifications_break_finish_message_2"),
    buttons: [{ title: msg("notifications_buttons_4") }],
  });
}

// ---------------------------------------------------------------- account

async function clearAuth() {
  userInfos = null;
  await chrome.storage.local.remove("userInfos");
  recordsData = { ...ZERO_RECORDS };
  chrome.runtime.sendMessage({ type: "logout" }).catch(() => {});
}

async function initUserInfos(infos) {
  try {
    const user = infos || (await request({ url: "/v1/chrome_ext/users/self" }));
    userInfos = user;
    await chrome.storage.local.set({ userInfos: user });
    await flushPendingLogs();
    await flushHeldRecords();
    await fetchRecords();
  } catch (error) {
    logError(error);
    recordsData = { ...ZERO_RECORDS };
  }
}

async function requestLogin() {
  await chrome.windows.create({
    url: `${API_BASE}/static/login?platform=chrome_ext`,
    type: "popup",
    width: 1024,
    height: 768,
  });
}

async function loginWithCode(code) {
  const user = await request({ method: "POST", url: "/v1/chrome_ext/code_login", data: { code } });
  await initUserInfos(user);
  chrome.runtime.sendMessage({ type: "logined", userInfos: user }).catch(() => {});
  return user;
}

async function logout(data) {
  try {
    await request({ method: "POST", url: "/v1/chrome_ext/logout", data });
  } catch (error) {
    logError(error);
  }
  await clearAuth();
}

async function refreshToken() {
  if (!userInfos) return;
  try {
    userInfos = await request({ url: "/v1/chrome_ext/users/self/refresh_token" });
    await chrome.storage.local.set({ userInfos });
  } catch (error) {
    logError(error);
  }
}

// ---------------------------------------------------------------- listeners

function validateMessage(message) {
  if (!MESSAGE_TYPES.has(message.type)) return "unknown message type";
  switch (message.type) {
    case "SET_FOCUS_DURATION":
      return Number.isFinite(message.duration) && message.duration > 0 && message.duration <= 86400000 ? null : "invalid duration";
    case "SET_VOLUME":
      return typeof message.volume === "number" && message.volume >= 0 && message.volume <= 1 ? null : "invalid volume";
    case "SET_SCENE":
    case "SET_INDEX":
      return Number.isInteger(message.index) && message.index >= 0 ? null : "invalid index";
    case "SET_SETTINGS":
      return message.settings && typeof message.settings === "object" && !Array.isArray(message.settings) ? null : "invalid settings";
    case "loginWithCode":
      return typeof message.code === "string" && message.code.length > 0 ? null : "invalid code";
    case "addViewHistory":
      return message.log && typeof message.log.url === "string" && Number.isFinite(message.log.duration) ? null : "invalid log";
    default:
      return null;
  }
}

function runOp(mutate, sendResponse) {
  op(mutate)
    .then(() => sendResponse({ ok: true }))
    .catch((error) => {
      logError(error);
      sendResponse({ ok: false });
    });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;

  // Extension pages (popup/options, incl. options opened in a tab) carry an extension-origin URL; content scripts carry the web page URL.
  const fromExtensionPage = Boolean(sender && typeof sender.url === "string" && sender.url.startsWith(EXTENSION_ORIGIN));
  const fromOffscreen = Boolean(sender && sender.url === OFFSCREEN_URL);
  const offscreenEvent = message.type.startsWith("player-") || message.type === "offscreen-idle";
  if (offscreenEvent && !fromOffscreen) {
    sendResponse({ error: "unauthorized" });
    return true;
  }
  if (EXTENSION_PAGE_TYPES.has(message.type) && !fromExtensionPage) {
    sendResponse({ error: "unauthorized" });
    return true;
  }
  const invalid = validateMessage(message);
  if (invalid) {
    sendResponse({ error: invalid });
    return true;
  }

  switch (message.type) {
    case "player-play":
      player.status = "playing";
      ready
        .then(() =>
          op((state) => {
            if (state.status !== "playing") startState(state);
          })
        )
        .catch(logError);
      break;
    case "player-pause":
      if (typeof message.status === "string") player.status = message.status;
      ready
        .then(() =>
          op(async (state) => {
            if (state.status !== "playing" || state.stage !== "focus") return;
            if (settings.immersiveMode) await stopState(state);
            else pauseState(state);
          })
        )
        .catch(logError);
      break;
    case "player-progress":
      if (typeof message.progress === "number" && Number.isFinite(message.progress)) player.progress = message.progress;
      break;
    case "offscreen-idle":
      handleOffscreenIdle();
      break;
    case "GET_PLAYER_STATE":
      ready
        .then(() => sendResponse(playerSnapshot()))
        .catch((error) => {
          logError(error);
          sendResponse(null);
        });
      return true;
    case "PLAY":
      player.play();
      sendResponse({ ok: true });
      break;
    case "PAUSE":
      player.pause();
      sendResponse({ ok: true });
      break;
    case "STOP":
      player.stop();
      sendResponse({ ok: true });
      break;
    case "MUTE_TOGGLE":
      if (player.muted) player.muteOn();
      else player.muteOff();
      sendResponse({ ok: true, muted: player.muted });
      break;
    case "SET_VOLUME":
      if (!isValidVolume(message.volume)) {
        sendResponse({ ok: false, error: "invalid volume" });
        break;
      }
      postOffscreen({ type: "offscreen-set-volume", volume: message.volume });
      sendResponse({ ok: true });
      break;
    case "SET_SCENE":
    case "SET_INDEX":
      ready
        .then(() => {
          if (!validSceneIndex(message.index)) {
            sendResponse({ ok: false, error: "invalid index" });
            return;
          }
          setScene(message.index);
          sendResponse({ ok: true, current: picker.current });
        })
        .catch((error) => {
          logError(error);
          sendResponse({ ok: false });
        });
      return true;
    case "NEXT_SCENE":
      ready
        .then(() => {
          setScene(picker.current >= picker.scenes.length - 1 ? 0 : picker.current + 1);
          sendResponse({ ok: true, current: picker.current });
        })
        .catch((error) => {
          logError(error);
          sendResponse({ ok: false });
        });
      return true;
    case "PREV_SCENE":
      ready
        .then(() => {
          setScene(picker.current <= 0 ? picker.scenes.length - 1 : picker.current - 1);
          sendResponse({ ok: true, current: picker.current });
        })
        .catch((error) => {
          logError(error);
          sendResponse({ ok: false });
        });
      return true;
    case "GET_TIMER_STATE":
      ready
        .then(timerSnapshot)
        .then(sendResponse)
        .catch((error) => {
          logError(error);
          sendResponse(null);
        });
      return true;
    case "START_TIMER":
      runOp((state) => {
        if (state.status === "stop" || state.status === "finish") startState(state);
      }, sendResponse);
      return true;
    case "PAUSE_TIMER":
      runOp(pauseState, sendResponse);
      return true;
    case "RESUME_TIMER":
      runOp(resumeState, sendResponse);
      return true;
    case "SKIP_TIMER":
      runOp(skipState, sendResponse);
      return true;
    case "STOP_TIMER":
      runOp(stopState, sendResponse);
      return true;
    case "RESET_TIMER":
      runOp(resetState, sendResponse);
      return true;
    case "SET_FOCUS_DURATION":
      setFocusDuration(message.duration)
        .then(() => sendResponse({ ok: true }))
        .catch((error) => {
          logError(error);
          sendResponse({ ok: false });
        });
      return true;
    case "GET_SETTINGS":
      ready
        .then(() => sendResponse({ settings }))
        .catch((error) => {
          logError(error);
          sendResponse(null);
        });
      return true;
    case "SET_SETTINGS":
      ready
        .then(async () => {
          const next = normalizeSettings(message.settings);
          settings = next;
          await chrome.storage.sync.set({ settings: next });
          sendResponse({ ok: true, settings: next });
        })
        .catch((error) => {
          logError(error);
          sendResponse({ ok: false });
        });
      return true;
    case "GET_USER":
      ready
        .then(() => sendResponse({ userInfos }))
        .catch((error) => {
          logError(error);
          sendResponse(null);
        });
      return true;
    case "REFRESH_USER":
      ready
        .then(async () => {
          await initUserInfos();
          if (userInfos) chrome.runtime.sendMessage({ type: "logined", userInfos }).catch(() => {});
          else chrome.runtime.sendMessage({ type: "logout" }).catch(() => {});
          sendResponse({ userInfos });
        })
        .catch((error) => {
          logError(error);
          sendResponse({ userInfos: null });
        });
      return true;
    case "REQUEST_LOGIN":
      requestLogin()
        .then(() => sendResponse({ ok: true }))
        .catch((error) => {
          logError(error);
          sendResponse({ ok: false });
        });
      return true;
    case "LOGOUT":
      logout(message.data || {})
        .then(() => sendResponse({ ok: true }))
        .catch((error) => {
          logError(error);
          sendResponse({ ok: false });
        });
      return true;
    case "GET_RECORDS":
      ready
        .then(fetchRecords)
        .then((records) => sendResponse(records || { ...ZERO_RECORDS }))
        .catch((error) => {
          logError(error);
          sendResponse({ ...ZERO_RECORDS });
        });
      return true;
    case "GET_PAGE_HISTORIES":
      ready
        .then(async () => (await chrome.storage.local.get("batchStore")).batchStore || [])
        .then((logs) => sendResponse(logs))
        .catch((error) => {
          logError(error);
          sendResponse([]);
        });
      return true;
    case "getTimerState":
      if (!sender || !sender.tab) return false;
      ready
        .then(readTimer)
        .then((state) => {
          if (
            settings.immersiveMode &&
            !isWhitelistedTab(sender.tab) &&
            state.stage === "focus" &&
            (state.status === "playing" || state.status === "pause")
          ) {
            sendResponse({
              type: "focusing",
              remain: remaining(state),
              started_at: state.started_at,
              duration: state.duration,
              deadline: state.deadline,
              paused: state.status === "pause",
            });
          } else {
            sendResponse({ active: false });
          }
        })
        .catch((error) => {
          logError(error);
          sendResponse({ active: false });
        });
      return true;
    case "closeCurrentTab":
      if (sender && sender.tab && sender.tab.id !== undefined) chrome.tabs.remove(sender.tab.id).catch(logError);
      break;
    case "addViewHistory":
      addLog(message.log).catch(logError);
      break;
    case "stopFocus":
      op(stopState).catch(logError);
      player.stop();
      break;
    case "loginWithCode":
      if (typeof message.code === "string") loginWithCode(message.code).catch(logError);
      break;
    default:
      break;
  }
  return false;
});

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  const kind = notificationId.split("|")[0];

  if (kind === "focus_finish") {
    if (buttonIndex === 0) op(startState).catch(logError);
    else if (buttonIndex === 1) {
      op(async (state) => {
        await skipState(state);
        startState(state);
      }).catch(logError);
    }
  } else if (kind === "break_finish") {
    if (buttonIndex === 0) op(startState).catch(logError);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  switch (alarm.name) {
    case ALARM.tick:
    case ALARM.deadline:
      op(tickState).catch(logError);
      break;
    case ALARM.flush:
      flushPendingLogs().catch(logError);
      break;
    case ALARM.serverTime:
      syncServerTime().catch(logError);
      break;
    case ALARM.tokenRefresh:
      refreshToken().catch(logError);
      break;
    default:
      break;
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync" || !changes.settings) return;
  const previous = changes.settings.oldValue;
  settings = normalizeSettings(changes.settings.newValue);

  op((state) => {
    if (!previous) {
      applyStage(state);
      return;
    }
    if (previous.workMode !== settings.workMode || previous.longBreakFrequency !== settings.longBreakFrequency) {
      state.cycle = 0;
    }
    if (previous.autoFocusCycle !== settings.autoFocusCycle) {
      state.autoFocusCount = 0;
    }
    const durationChanged =
      previous.focusDuration !== settings.focusDuration ||
      previous.breakDuration !== settings.breakDuration ||
      previous.longBreakDuration !== settings.longBreakDuration;
    if (durationChanged && state.status === "stop") applyStage(state);
    if (
      settings.immersiveMode &&
      JSON.stringify(previous.whiteList || []) !== JSON.stringify(settings.whiteList || []) &&
      state.stage === "focus" &&
      (state.status === "playing" || state.status === "pause")
    ) {
      const snapshot = {
        remain: remaining(state),
        started_at: state.started_at,
        duration: state.duration,
        deadline: state.status === "playing" ? state.deadline : 0,
        paused: state.status === "pause",
      };
      afterPersist(() => broadcastWhitelistUpdate(snapshot));
    }
    if (
      previous.immersiveMode !== settings.immersiveMode &&
      state.stage === "focus" &&
      (state.status === "playing" || state.status === "pause")
    ) {
      if (settings.immersiveMode) {
        queueTransition({
          type: "focusing",
          remain: remaining(state),
          started_at: state.started_at,
          duration: state.duration,
          deadline: state.status === "playing" ? state.deadline : 0,
          paused: state.status === "pause",
        });
      } else {
        queueTransition({ type: "timer-stopped" });
      }
    }
  }).catch(logError);
});

chrome.runtime.onInstalled.addListener(() => {
  syncAll().catch(logError);
});

chrome.runtime.onStartup.addListener(() => {
  syncAll().catch(logError);
});

// ---------------------------------------------------------------- lifecycle

async function migrate() {
  try {
    const { schema_version: schemaVersion } = await chrome.storage.local.get("schema_version");
    if (schemaVersion === SCHEMA_VERSION) return;
    const { settings: stored } = await chrome.storage.sync.get("settings");
    await chrome.storage.sync.set({ settings: normalizeSettings(stored) });
    await chrome.storage.local.set({ schema_version: SCHEMA_VERSION });
  } catch (error) {
    logError(error);
  }
}

async function restoreTimer() {
  const stored = (await chrome.storage.local.get(TIMER_KEY))[TIMER_KEY];
  const state = stored ? { ...blankTimer(), ...stored } : blankTimer();
  if (!stored) applyStage(state);

  if (state.status === "playing") {
    state.remain = remaining(state);
    if (state.remain <= 0) await finishState(state, true, state.deadline, false);
  }
  await persist(state);
  await runPostPersist();
  return state;
}

let syncing = null;

function syncAll() {
  if (!syncing) {
    syncing = runSync().finally(() => {
      syncing = null;
    });
  }
  return syncing;
}

async function runSync() {
  try {
    await syncServerTime();
  } catch (error) {
    logError(error);
  }
  await initUserInfos();
  await refreshToken();
  await chrome.storage.local.set({ lastSyncAt: Date.now() });
}

async function ensurePeriodicAlarm(name, periodInMinutes) {
  if (await chrome.alarms.get(name)) return;
  chrome.alarms.create(name, { periodInMinutes });
}

async function init() {
  await migrate();
  try {
    settings = normalizeSettings((await chrome.storage.sync.get("settings")).settings);
  } catch (error) {
    logError(error);
    settings = { ...DEFAULT_SETTINGS };
  }
  userInfos = (await chrome.storage.local.get("userInfos")).userInfos || null;
  clockOffset = (await chrome.storage.local.get("clockOffset")).clockOffset || 0;

  chrome.action.setBadgeBackgroundColor({ color: "#8E8E93" });

  await loadPicker();
  const storedPlayer = (await chrome.storage.local.get("player")).player;
  if (storedPlayer && typeof storedPlayer.muted === "boolean") player.muted = storedPlayer.muted;

  const state = await restoreTimer();
  if (state.status === "playing" && state.stage === "focus") player.play();

  // Scene list refresh runs off the ready path so a slow API cannot block startup.
  refreshScenes().catch(() => {});

  await ensurePeriodicAlarm(ALARM.serverTime, 60);
  await ensurePeriodicAlarm(ALARM.tokenRefresh, 1440);

  const { lastSyncAt = 0 } = await chrome.storage.local.get("lastSyncAt");
  if (Date.now() - lastSyncAt > 600000) syncAll().catch(logError);
  flushHeldRecords().catch(logError);
}

const ready = init().catch(logError);
