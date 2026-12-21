// Audio host for the service worker (offscreen document). Mirrors the original MV2 player.js
// and ring behaviour; player state is owned by the service worker.
"use strict";

const audio = document.getElementById("audio");
const ring = document.getElementById("ring");
ring.src = "https://pics.tide.moreless.io/chrome/notification.mp3";

const player = { status: "stop", progress: 0, muted: audio.muted };

function send(type, payload = {}) {
  chrome.runtime.sendMessage({ type, ...payload }).catch(() => {});
}

function swing(p) {
  return 0.5 - Math.cos(p * Math.PI) / 2;
}

function adjustVolume(newVolume) {
  const duration = 1000;
  const easing = swing;
  const interval = 13;
  const originalVolume = audio.volume;
  if (originalVolume === newVolume) return Promise.resolve();
  const direction = originalVolume > newVolume ? "toLower" : "toHigher";
  const delta = newVolume - originalVolume;
  if (!delta || !duration || !easing || !interval) {
    audio.volume = newVolume;
    return Promise.resolve();
  }
  const ticks = Math.floor(duration / interval);
  let tick = 1;
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      const volume = originalVolume + easing(tick / ticks) * delta;
      tick += 1;
      audio.volume = volume;
      if (
        (direction === "toLower" && audio.volume <= newVolume) ||
        (direction === "toHigher" && audio.volume >= newVolume)
      ) {
        audio.volume = volume;
        clearInterval(timer);
        resolve();
      }
    }, interval);
  });
}

function maybeIdle() {
  if (player.status === "stop" && audio.paused && ring.paused) send("offscreen-idle");
}

player.setUrl = (src) => {
  if (audio.src !== src) {
    const playFlag = !audio.paused && !audio.ended;
    audio.src = src;
    if (playFlag) audio.play();
  }
};

player.play = () => {
  audio.volume = 1;
  if (audio.paused || audio.ended) audio.play();
  adjustVolume(1);
  player.status = "playing";
};

player.pause = () => {
  if (audio.played) {
    audio.pause();
    player.status = "pause";
  }
};

player.stop = () => {
  player.status = "stop";
  adjustVolume(0).then(() => {
    if (player.status === "stop") audio.pause();
    maybeIdle();
  });
};

player.muteOn = () => {
  audio.muted = false;
  player.muted = false;
};

player.muteOff = () => {
  audio.muted = true;
  player.muted = true;
};

audio.addEventListener(
  "timeupdate",
  () => {
    const progress = audio.duration ? Math.floor((audio.currentTime / audio.duration) * 100) : 0;
    if (progress === player.progress) return;
    player.progress = progress;
    send("player-progress", { progress });
  },
  false
);

audio.addEventListener("play", () => {
  send("player-play");
});

audio.addEventListener("pause", () => {
  send("player-pause", { status: player.status });
  maybeIdle();
});

ring.addEventListener("ended", maybeIdle);

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message.type !== "string") return false;
  if (!message.type.startsWith("offscreen-")) return false;
  // Audio commands may only come from within this extension (SW / extension pages),
  // never from web pages or content scripts.
  if (sender && sender.tab) return false;
  if (sender && typeof sender.url === "string" && !sender.url.startsWith("chrome-extension://")) return false;
  switch (message.type) {
    case "offscreen-play":
      if (typeof message.url === "string") player.setUrl(message.url);
      if (typeof message.muted === "boolean") {
        audio.muted = message.muted;
        player.muted = message.muted;
      }
      player.play();
      break;
    case "offscreen-pause":
      player.pause();
      break;
    case "offscreen-stop":
      player.stop();
      break;
    case "offscreen-set-url":
      if (typeof message.url === "string") player.setUrl(message.url);
      break;
    case "offscreen-set-volume":
      if (typeof message.volume === "number" && Number.isFinite(message.volume)) {
        adjustVolume(Math.min(1, Math.max(0, message.volume)));
      }
      break;
    case "offscreen-mute":
      if (typeof message.muted === "boolean") {
        audio.muted = message.muted;
        player.muted = message.muted;
      }
      break;
    case "offscreen-ring":
      ring.play().catch(() => {});
      break;
    default:
      break;
  }
  return false;
});
