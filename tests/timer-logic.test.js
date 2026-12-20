// Timer calculation checks. Loads the real pure timer functions out of background.js by marker
// slicing so the test tracks the production code without duplicating it.
// Run: node tests/timer-logic.test.js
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

const timerCode = `
${slice("function blankTimer() {", "async function readTimer() {")}
${slice("function remaining(state) {", "function updateBadge(state) {")}
${slice("function startState(state) {", "async function stopState(state) {")}
return { blankTimer, buildStages, stageDuration, applyStage, remaining, startState, resumeState, pauseState, closePause };
`;

const settings = {
  workMode: false,
  focusDuration: 1500000,
  breakDuration: 300000,
  longBreakDuration: 1200000,
  longBreakFrequency: 2,
};
const playCalls = { count: 0 };
const player = { play() { playCalls.count += 1; }, pause() {}, stop() {} };
const timer = new Function("settings", "player", timerCode)(settings, player);

const origNow = Date.now;
let fakeNow = 0;
Date.now = () => fakeNow;

try {
  // initial stage
  const state = timer.blankTimer();
  timer.applyStage(state);
  assert.equal(state.stage, "focus");
  assert.equal(state.duration, 1500000);
  assert.equal(state.remain, 1500000);
  assert.equal(state.status, "stop");

  // start: deadline = now + remain
  fakeNow = 1000000;
  timer.startState(state);
  assert.equal(state.status, "playing");
  assert.equal(state.started_at, 1000000);
  assert.equal(state.deadline, 2500000);
  assert.equal(playCalls.count, 1);

  // running: remaining counts down to deadline
  fakeNow = 1600000;
  assert.equal(timer.remaining(state), 900000);

  // pause: snapshot remain, freeze clock
  timer.pauseState(state);
  assert.equal(state.status, "pause");
  assert.equal(state.remain, 900000);
  assert.equal(state.deadline, 0);
  assert.equal(state.paused_at, 1600000);
  fakeNow = 1720000;
  assert.equal(timer.remaining(state), 900000);

  // second pause while paused is a no-op
  timer.pauseState(state);
  assert.equal(state.paused_at, 1600000);

  // resume: shift deadline by paused interval, record pause
  timer.resumeState(state);
  assert.equal(state.status, "playing");
  assert.equal(state.deadline, 2620000);
  assert.equal(state.paused_at, 0);
  assert.equal(state.pauses.length, 1);
  assert.deepEqual(state.pauses[0], { started_at: 1600000, ended_at: 1720000, duration: 120000 });
  fakeNow = 1800000;
  assert.equal(timer.remaining(state), 820000);

  // finished: remaining clamps to 0, never negative
  fakeNow = 2620000;
  assert.equal(timer.remaining(state), 0);
  fakeNow = 3000000;
  assert.equal(timer.remaining(state), 0);

  // guards
  const stopped = timer.blankTimer();
  timer.applyStage(stopped);
  fakeNow = 4000000;
  timer.pauseState(stopped);
  assert.equal(stopped.status, "stop");
  assert.equal(stopped.remain, 1500000);
  assert.equal(stopped.paused_at, 0);

  const running = timer.blankTimer();
  timer.applyStage(running);
  fakeNow = 5000000;
  timer.startState(running);
  timer.resumeState(running);
  assert.equal(running.pauses.length, 0);
  assert.equal(running.deadline, 6500000);

  // work mode stage sequence
  settings.workMode = true;
  assert.deepEqual(timer.buildStages(), ["focus", "break", "focus", "long_break"]);
  const longBreak = timer.blankTimer();
  longBreak.cycle = 3;
  timer.applyStage(longBreak);
  assert.equal(longBreak.stage, "long_break");
  assert.equal(longBreak.duration, 1200000);
} finally {
  Date.now = origNow;
}

console.log("timer-logic tests passed");
