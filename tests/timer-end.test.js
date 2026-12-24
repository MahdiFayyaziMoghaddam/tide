// Timer-end behavior tests. Slices real timer-end functions out of background.js
// and runs them against mocked side-effects. Covers finishState/tickState/skipState
// and the playing-state guard. Run: node tests/timer-end.test.js
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

function slice(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  if (start < 0) throw new Error(`start marker not found: ${startMarker}`);
  if (end < 0) throw new Error(`end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

const settings = {
  workMode: false,
  immersiveMode: false,
  autoFocus: false,
  autoBreak: false,
  autoFocusCycle: 0,
  longBreakFrequency: 4,
  focusDuration: 1500000,
  breakDuration: 300000,
  longBreakDuration: 1200000,
  whiteList: [],
};

const player = {
  status: "stop",
  play() { this.status = "playing"; },
  pause() { this.status = "pause"; },
  stop() { this.status = "stop"; },
};

const queueTransitionCalls = [];
function queueTransition(message) { queueTransitionCalls.push(message); }

const queueReportCalls = [];
function queueReport(record) { queueReportCalls.push(record); }

function afterPersist(effect) { if (effect) effect(); }

const notifyCalls = [];
function notify(id, options) { notifyCalls.push({ id, options }); }

function ringPlay() {}

function msg(key) { return key; }

// --- slice pure functions ---
const blankTimerCode = slice("function blankTimer() {", "async function readTimer() {");
const buildStagesCode = slice("function buildStages() {", "function stageDuration(stage) {");
const stageDurationCode = slice("function stageDuration(stage) {", "function applyStage(state) {");
const applyStageCode = slice("function applyStage(state) {", "function remaining(state) {");
const remainingCode = slice("function remaining(state) {", "function updateBadge(state) {");
const buildRecordCode = slice("function buildRecord(state, finished, rest, endedAt) {", "let reportLedger = Promise.resolve();");

// --- slice timer-end functions ---
const startStateCode = slice("function startState(state) {", "async function stopState(state) {");
const skipStateCode = slice("async function skipState(state) {", "function resetState(state) {");
const tickStateCode = slice("async function tickState(state) {", "async function finishState(state, ");
const finishStateCode = slice("async function finishState(state, silent, endedAt, autoStart = true) {", "// ---------------------------------------------------------------- records");
const code = `
// Mocks
const player = {
  status: "stop",
  play() { this.status = "playing"; },
  pause() { this.status = "pause"; },
  stop() { this.status = "stop"; },
};
const recordsData = { today_times: 0 };
const queueTransitionCalls = [];
const queueReportCalls = [];
const notifyCalls = [];
function queueTransition(message) { queueTransitionCalls.push(message); }
function queueReport(record) { queueReportCalls.push(record); }
function afterPersist(effect) { if (effect) effect(); }
function focusFinishNotification() {}
function breakFinishNotification() {}
function lastBreakFinishNotification() {}
function notify(id, options) { notifyCalls.push({ id, options }); }
function ringPlay() {}
function msg(key) { return key; }

${blankTimerCode}
${buildStagesCode}
${stageDurationCode}
${applyStageCode}
${remainingCode}
${buildRecordCode}
${startStateCode}
${skipStateCode}
${tickStateCode}
${finishStateCode}
return { blankTimer, buildStages, stageDuration, applyStage, remaining, buildRecord, startState, skipState, tickState, finishState, queueTransitionCalls, queueReportCalls, notifyCalls };
`;

const api = new Function("settings", code)(settings);

const origNow = Date.now;
let fakeNow = 0;
Date.now = () => fakeNow;

try {
  // ------------------------------------------------------------------
  // Test A: finishState respects the playing guard (Bug 2).
  // Calling finishState on a stopped timer must not fabricate a record.
  // ------------------------------------------------------------------
  {
    api.queueReportCalls.length = 0;
    api.queueTransitionCalls.length = 0;

    const state = api.blankTimer();
    api.applyStage(state); // status "stop", stage "focus", remain = duration
    fakeNow = 1000000;

    api.finishState(state, true);

    assert.equal(api.queueReportCalls.length, 0, "finishState on stopped timer must not queue a report");
    assert.equal(api.queueTransitionCalls.length, 0, "finishState on stopped timer must not queue a transition");
    assert.equal(state.status, "stop", "finishState on stopped timer must leave status unchanged");
    assert.equal(state.remain, state.duration, "finishState on stopped timer must not modify remain");
  }

  // ------------------------------------------------------------------
  // Test B: finishState stamps record with the deadline, not now() (Bug 1).
  // ------------------------------------------------------------------
  {
    api.queueReportCalls.length = 0;
    api.queueTransitionCalls.length = 0;

    const state = api.blankTimer();
    api.applyStage(state);
    api.startState(state); // playing, deadline = started_at + remain
    assert.equal(state.status, "playing");

    const deadline = state.deadline;
    fakeNow = deadline; // exactly at deadline
    api.queueTransitionCalls.length = 0; // clear the focusing transition from startState

    api.finishState(state, false, deadline);

    assert.equal(api.queueReportCalls.length, 1, "finishState on playing timer must queue one report");
    const record = api.queueReportCalls[0];
    assert.equal(record.ended_at, deadline / 1000, "record ended_at must equal deadline seconds");
    assert.equal(record.finished_type, "finish", "record finished_type must be finish");
    assert.equal(state.status, "stop", "after finishState status must be stop (applyStage ran)");
    assert.equal(api.queueTransitionCalls.length, 1, "focus finish queues timer-finished transition");
    assert.equal(api.queueTransitionCalls[0].type, "timer-finished");
  }

  // ------------------------------------------------------------------
  // Test C: tickState passes deadline as endedAt to finishState (Bug 1).
  // ------------------------------------------------------------------
  {
    api.queueReportCalls.length = 0;

    const state = api.blankTimer();
    api.applyStage(state);
    api.startState(state);
    const deadline = state.deadline;
    fakeNow = deadline; // deadline has passed

    api.tickState(state);

    assert.equal(api.queueReportCalls.length, 1, "tickState at deadline must finish and queue a report");
    assert.equal(api.queueReportCalls[0].ended_at, deadline / 1000, "tickState must pass deadline as endedAt");
  }

  // ------------------------------------------------------------------
  // Test D: skipState on a non-playing timer is a no-op (Bug 2).
  // ------------------------------------------------------------------
  {
    api.queueReportCalls.length = 0;

    const state = api.blankTimer();
    api.applyStage(state); // status "stop", stage "focus"
    // force stage to break so skipState's focus guard doesn't short-circuit
    state.stage = "break";

    api.skipState(state);

    assert.equal(api.queueReportCalls.length, 0, "skipState on stopped timer must not queue a report");
    assert.equal(state.status, "stop", "skipState on stopped timer must leave status unchanged");
  }

  // ------------------------------------------------------------------
  // Test E: skipState on a playing break finishes it properly.
  // ------------------------------------------------------------------
  {
    api.queueReportCalls.length = 0;

    const state = api.blankTimer();
    api.applyStage(state);
    state.stage = "break";
    state.status = "playing";
    state.started_at = Date.now();
    state.deadline = state.started_at + state.remain;

    api.skipState(state);

    assert.equal(api.queueReportCalls.length, 1, "skipState on playing break must queue a finish report");
    assert.equal(api.queueReportCalls[0].finished_type, "finish");
    assert.equal(state.status, "stop");
  }

  // ------------------------------------------------------------------
  // Test F: startState guards zero remain (hardening against zero-duration loops).
  // ------------------------------------------------------------------
  {
    const state = api.blankTimer();
    api.applyStage(state); // remain = duration (> 0)
    state.remain = 0; // simulate zero-duration stage

    api.startState(state);

    assert.equal(state.status, "stop", "startState with zero remain must not start");
  }

  // ------------------------------------------------------------------
  // Test G: work mode + autoBreak — skipState during focus enters and starts the break.
  // ------------------------------------------------------------------
  {
    const saved = { ...settings };
    settings.workMode = true;
    settings.autoBreak = true;
    settings.longBreakFrequency = 0; // stages: [focus, break]

    api.queueReportCalls.length = 0;
    const state = api.blankTimer();
    api.applyStage(state);
    assert.equal(state.stage, "focus");
    api.startState(state);
    assert.equal(state.status, "playing");

    fakeNow = state.deadline + 1;
    api.skipState(state);

    assert.equal(state.stage, "break", "skipState during focus must advance to break");
    assert.equal(state.status, "playing", "with autoBreak on the break must auto-start");
    assert.equal(api.queueReportCalls.length, 1, "skipState during focus must queue a finish report");
    assert.equal(api.queueReportCalls[0].finished_type, "finish");

    Object.assign(settings, saved);
  }

  // ------------------------------------------------------------------
  // Test H: work mode without autoBreak — skipState enters break but does not start it.
  // ------------------------------------------------------------------
  {
    const saved = { ...settings };
    settings.workMode = true;
    settings.autoBreak = false;
    settings.longBreakFrequency = 0; // stages: [focus, break]

    api.queueReportCalls.length = 0;
    const state = api.blankTimer();
    api.applyStage(state);
    api.startState(state);
    fakeNow = state.deadline + 1;
    api.skipState(state);

    assert.equal(state.stage, "break", "skipState during focus must advance to break even without autoBreak");
    assert.equal(state.status, "stop", "without autoBreak the break is entered but not started");
    assert.equal(api.queueReportCalls.length, 1, "skipState during focus must queue a finish report");

    Object.assign(settings, saved);
  }

  // ------------------------------------------------------------------
  // Test I: autoFocusCycle boundary — the chain must reach a durable stop.
  // ------------------------------------------------------------------
  {
    const saved = { ...settings };
    settings.workMode = true;
    settings.autoFocus = true;
    settings.autoBreak = true;
    settings.autoFocusCycle = 1;
    settings.longBreakFrequency = 0; // stages: [focus, break]

    const state = api.blankTimer();
    api.applyStage(state);
    api.startState(state); // focus #1 playing

    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // focus ends → break auto-starts (autoBreak)
    assert.equal(state.status, "playing", "focus end with autoBreak must start the break");
    assert.equal(state.stage, "break");

    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // break ends → cycle reached → durable stop
    assert.equal(state.status, "stop", "autoFocusCycle reached must leave the timer stopped");
    assert.equal(state.stage, "focus");
    assert.equal(state.autoFocusCount, 0, "autoFocusCount must reset when the cycle completes");

    Object.assign(settings, saved);
  }

  // ------------------------------------------------------------------
  // Test J: autoFocusCycle = 2 allows exactly two focus sessions before stopping.
  // ------------------------------------------------------------------
  {
    const saved = { ...settings };
    settings.workMode = true;
    settings.autoFocus = true;
    settings.autoBreak = true;
    settings.autoFocusCycle = 2;
    settings.longBreakFrequency = 0; // stages: [focus, break]

    const state = api.blankTimer();
    api.applyStage(state);
    api.startState(state);
    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // → break playing
    assert.equal(state.status, "playing");
    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // → focus #2 playing (count 1 < 2)
    assert.equal(state.status, "playing");
    assert.equal(state.stage, "focus");
    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // → break playing (autoBreak)
    assert.equal(state.status, "playing");
    assert.equal(state.stage, "break");
    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // → cycle reached → stop
    assert.equal(state.status, "stop", "after autoFocusCycle focus sessions the timer must stop");
    assert.equal(state.stage, "focus");
    assert.equal(state.autoFocusCount, 0);

    Object.assign(settings, saved);
  }

  // ------------------------------------------------------------------
  // Test N: autoFocusCycle = 0 means unlimited auto-focus — the timer must keep
  // alternating focus/break and must NOT durably stop.
  // ------------------------------------------------------------------
  {
    const saved = { ...settings };
    settings.workMode = true;
    settings.autoFocus = true;
    settings.autoBreak = true;
    settings.autoFocusCycle = 0; // unlimited
    settings.longBreakFrequency = 0; // stages: [focus, break]

    const state = api.blankTimer();
    api.applyStage(state);
    api.startState(state); // focus #1
    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // → break
    assert.equal(state.status, "playing", "unlimited: focus ends → break auto-starts");
    assert.equal(state.stage, "break");
    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // → focus #2
    assert.equal(state.status, "playing", "unlimited: break ends → focus auto-starts");
    assert.equal(state.stage, "focus");
    fakeNow = state.deadline + 1;
    api.finishState(state, false, state.deadline); // → break again
    assert.equal(state.status, "playing", "unlimited: keeps cycling, never durably stops");
    assert.equal(state.stage, "break");

    Object.assign(settings, saved);
  }

  // ------------------------------------------------------------------
  // Test K: silent overdue finish (restoreTimer path) must not queue transitions,
  // and the record must use the deadline as ended_at.
  // ------------------------------------------------------------------
  {
    api.queueReportCalls.length = 0;
    api.queueTransitionCalls.length = 0;

    const state = api.blankTimer();
    api.applyStage(state);
    api.startState(state);
    const deadline = state.deadline;
    fakeNow = deadline + 60000; // overdue by a minute

    api.queueReportCalls.length = 0;
    api.queueTransitionCalls.length = 0; // clear the focusing transition queued by startState

    api.finishState(state, true, deadline, false);

    assert.equal(api.queueTransitionCalls.length, 0, "silent finish must not queue timer-finished/timer-stopped");
    assert.equal(api.queueReportCalls.length, 1, "silent finish must still queue one report");
    assert.equal(api.queueReportCalls[0].ended_at, deadline / 1000, "overdue record ended_at must equal the deadline");
    assert.equal(state.status, "stop");
  }

  // ------------------------------------------------------------------
  // Test L: every stopped stage end queues the correct terminal transition.
  // ------------------------------------------------------------------
  {
    const saved = { ...settings };
    settings.workMode = true;
    settings.longBreakFrequency = 0; // stages: [focus, break]

    // focus end → timer-finished, no auto-start (autoBreak off)
    {
      const state = api.blankTimer();
      api.applyStage(state);
      api.startState(state);
      api.queueTransitionCalls.length = 0; // clear the focusing transition queued by startState
      fakeNow = state.deadline + 1;
      api.finishState(state, false, state.deadline);
      assert.deepEqual(api.queueTransitionCalls, [{ type: "timer-finished" }], "focus end must queue timer-finished");
    }

    // break end → timer-stopped, no auto-start
    {
      const state = api.blankTimer();
      api.applyStage(state);
      state.cycle = 1;
      api.applyStage(state); // stage break
      assert.equal(state.stage, "break");
      api.startState(state);
      api.queueTransitionCalls.length = 0; // clear the focusing transition queued by startState
      fakeNow = state.deadline + 1;
      api.finishState(state, false, state.deadline);
      assert.deepEqual(api.queueTransitionCalls, [{ type: "timer-stopped" }], "break end must queue timer-stopped");
    }

    Object.assign(settings, saved);
  }

  // ------------------------------------------------------------------
  // Test M: breakFinishNotification keys on autoBreak, not autoFocus.
  // ------------------------------------------------------------------
  {
    const saved = { ...settings };
    settings.workMode = true;
    const notifyCalls = [];
    function notify(id, options) { notifyCalls.push({ id, options }); }
    function msg(key) { return key; }

    const notifyCode = `
${slice("function breakFinishNotification() {", "function lastBreakFinishNotification() {")}
return { breakFinishNotification };
`;
    const notifyApi = new Function("settings", "msg", "notify", notifyCode)(settings, msg, notify);

    settings.autoBreak = true;
    notifyCalls.length = 0;
    notifyApi.breakFinishNotification();
    assert.equal(notifyCalls.length, 1, "break finish notification must fire in work mode");
    assert.equal(notifyCalls[0].options.message, "notifications_break_finish_message_1", "autoBreak on → message_1");
    assert.deepEqual(notifyCalls[0].options.buttons, [], "autoBreak on → no buttons");

    settings.autoBreak = false;
    notifyCalls.length = 0;
    notifyApi.breakFinishNotification();
    assert.equal(notifyCalls[0].options.message, "notifications_break_finish_message_0", "autoBreak off → message_0");
    assert.deepEqual(notifyCalls[0].options.buttons, [{ title: "notifications_buttons_1" }], "autoBreak off → keep-focus button");

    settings.autoBreak = true;
    Object.assign(settings, saved);
  }

  console.log("timer-end tests passed");
} finally {
  Date.now = origNow;
}