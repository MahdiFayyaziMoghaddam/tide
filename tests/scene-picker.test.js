// Scene picker checks for the Phase D player messages. Slices the real helpers out of
// background.js and evaluates the exact NEXT_SCENE / PREV_SCENE index expressions used by
// the message handler. Run: node tests/scene-picker.test.js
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

// Argument passed to setScene() inside the named message handler.
function handlerExpression(caseName) {
  const start = source.indexOf(`case "${caseName}":`);
  const end = source.indexOf("});", start);
  if (start < 0 || end < 0) throw new Error(`handler not found: ${caseName}`);
  const match = source.slice(start, end).match(/setScene\(([^;]+)\);/);
  if (!match) throw new Error(`setScene() call not found: ${caseName}`);
  return match[1];
}

const pickerCode = `
${slice("const FALLBACK_SCENES = [", "function persistPicker() {")}
return { FALLBACK_SCENES, picker, validSceneIndex, isValidVolume, clampSceneIndex, sceneSoundUrl };
`;
const api = new Function(pickerCode)();
const nextIndex = new Function("picker", `return (${handlerExpression("NEXT_SCENE")});`);
const prevIndex = new Function("picker", `return (${handlerExpression("PREV_SCENE")});`);

// fallback scenes
assert.deepEqual(api.FALLBACK_SCENES.map((scene) => scene.id), ["ocean", "rain", "forest", "muse", "cafe"]);
for (const scene of api.FALLBACK_SCENES) {
  assert.match(scene.sound_url, /^https:\/\/pics\.tide\.moreless\.io\/.+\.mp3$/);
  assert.equal(typeof scene.cover_url, "string");
  assert.equal(scene.scene_masks.length, 2);
  assert.equal(typeof scene.primary_color, "string");
  assert.equal(typeof scene.name.en, "string");
}

// validSceneIndex boundaries
assert.equal(api.validSceneIndex(0), true);
assert.equal(api.validSceneIndex(4), true);
assert.equal(api.validSceneIndex(-1), false);
assert.equal(api.validSceneIndex(5), false);
assert.equal(api.validSceneIndex(1.5), false);
assert.equal(api.validSceneIndex("1"), false);
assert.equal(api.validSceneIndex(NaN), false);

// clampSceneIndex never returns an out-of-range index
assert.equal(api.clampSceneIndex(-1), 0);
assert.equal(api.clampSceneIndex(1.5), 0);
assert.equal(api.clampSceneIndex(2), 2);
assert.equal(api.clampSceneIndex(5), 0);

// volume validation
for (const good of [0, 0.25, 1]) assert.equal(api.isValidVolume(good), true);
for (const bad of [-0.01, 1.01, NaN, Infinity, "0.5", undefined, null]) assert.equal(api.isValidVolume(bad), false);

// sound url follows picker.current
api.picker.current = 0;
assert.equal(api.sceneSoundUrl(), api.FALLBACK_SCENES[0].sound_url);
api.picker.current = 4;
assert.equal(api.sceneSoundUrl(), api.FALLBACK_SCENES[4].sound_url);

// next/prev wraparound over the fallback list
const scenes = api.FALLBACK_SCENES;
assert.equal(nextIndex({ scenes, current: 0 }), 1);
assert.equal(nextIndex({ scenes, current: 3 }), 4);
assert.equal(nextIndex({ scenes, current: 4 }), 0);
assert.equal(prevIndex({ scenes, current: 0 }), 4);
assert.equal(prevIndex({ scenes, current: 1 }), 0);
assert.equal(prevIndex({ scenes, current: 4 }), 3);

// single-scene lists stay on 0 (setScene is then a no-op because the index is unchanged)
const single = [scenes[0]];
assert.equal(nextIndex({ scenes: single, current: 0 }), 0);
assert.equal(prevIndex({ scenes: single, current: 0 }), 0);

console.log("scene-picker tests passed");
