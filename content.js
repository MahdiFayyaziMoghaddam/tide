// Tide content script (MV3). Owns the immersive blocker overlay and its 1s countdown;
// the service worker only broadcasts timer transitions.
(function () {
  "use strict";

  var QUOTE_COUNT = 6;
  var quoteIndex = Math.floor(Math.random() * QUOTE_COUNT);
  var quoteText = chrome.i18n.getMessage("blockQuotes_" + quoteIndex);
  var emojiText = chrome.i18n.getMessage("blockEmoji_" + quoteIndex);

  var blocked = false;
  var overlay = {
    active: false,
    paused: false,
    deadline: 0,
    remain: 0,
    intervalId: null,
  };

  // ------------------------------------------------------------ page history / login callback

  var hiddenAt = 0;
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") {
      hiddenAt = performance.now();
    } else {
      var now = performance.now();
      chrome.runtime.sendMessage({ type: "addViewHistory", log: { url: location.href, duration: now - hiddenAt } });
    }
  });

  if (
    ["tide-dapi.moreless.io", "tide-api.moreless.io"].indexOf(location.hostname) !== -1 &&
    location.pathname === "/static/login/chrome_ext_cb.html"
  ) {
    window.addEventListener(
      "beforeunload",
      function () {
        var el = document.getElementById("code");
        if (el) chrome.runtime.sendMessage({ type: "loginWithCode", code: el.getAttribute("tide-code") });
      },
      false
    );
  }

  // ------------------------------------------------------------ keyboard blocking

  function onKey(event) {
    if (!blocked) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    return false;
  }

  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keypress", onKey, true);
  window.addEventListener("keyup", onKey, true);

  // ------------------------------------------------------------ overlay helpers

  function ensureElement(id, tag, parent, onClick) {
    var el = document.getElementById(id);
    if (el === null || typeof el === "undefined") {
      el = document.createElement(tag);
      el.id = id;
      parent.appendChild(el);
      if (onClick) el.addEventListener("click", onClick, false);
    }
    return el;
  }

  function formatRemain(ms) {
    var totalSeconds = Math.ceil(ms / 1000);
    var minutes = Math.floor(totalSeconds / 60);
    var seconds = totalSeconds % 60;
    var mm = minutes < 10 ? "0" + minutes : String(minutes);
    var ss = seconds < 10 ? "0" + seconds : String(seconds);
    return mm + ":" + ss;
  }

  function keepFocus() {
    chrome.runtime.sendMessage({ type: "closeCurrentTab" });
  }

  function showGiveUpConfirm() {
    var el = document.getElementById("tide-blocker");
    if (el) el.className = "tide-blocker-giveup-confirm";
  }

  function hideGiveUpConfirm() {
    var el = document.getElementById("tide-blocker");
    if (el) el.className = "";
  }

  function giveUp() {
    chrome.runtime.sendMessage({ type: "stopFocus" });
    hideGiveUpConfirm();
    overlay.active = false;
    overlay.paused = false;
    overlay.deadline = 0;
    stopTicker();
    removeOverlay();
  }

  function removeOverlay() {
    blocked = false;
    if (document.body) {
      document.body.className = document.body.className.replace(/tide-blocker-blocked/g, "");
    }
    setTimeout(function () {
      if (overlay.active) return;
      var el = document.getElementById("tide-blocker");
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }, 300);
  }

  function ensureOverlay() {
    if (typeof document.body === "undefined" || document.body === null) return false;

    var root = ensureElement("tide-blocker", "div", document.body);
    var container = ensureElement("tide-blocker-container", "div", root);
    var mask = ensureElement("tide-blocker-mask", "div", container);
    var main = ensureElement("tide-blocker-main", "div", container);
    ensureElement("tide-blocker-remain", "div", main);
    var wisecrack = ensureElement("tide-blocker-wisecrack", "div", main);
    var emojiEl = ensureElement("tide-blocker-wisecrack-emoji", "div", main);
    var closeBtn = ensureElement("tide-blocker-close-btn", "button", main, keepFocus);
    var giveupBtn = ensureElement("tide-blocker-giveup-btn", "button", main, showGiveUpConfirm);

    container.className = "tide-blocker-container";
    mask.className = "tide-blocker-mask";
    main.className = "tide-blocker-main";
    giveupBtn.innerText = chrome.i18n.getMessage("blockGiveupBtn");
    closeBtn.innerText = chrome.i18n.getMessage("blockCloseBtn");
    wisecrack.innerText = quoteText;
    emojiEl.innerText = emojiText;

    var modal = ensureElement("tide-blocker-modal", "div", root);
    var confirm = ensureElement("tide-blocker-confirm", "div", modal);
    var confirmText = ensureElement("tide-blocker-confirm-text", "div", confirm);
    var confirmBtns = ensureElement("tide-blocker-confirm-btns", "div", confirm);
    var cancelBtn = ensureElement("tide-blocker-confirm-cancel-btn", "button", confirmBtns, hideGiveUpConfirm);
    var confirmBtn = ensureElement("tide-blocker-confirm-btn", "button", confirmBtns, giveUp);

    confirmText.innerText = chrome.i18n.getMessage("blockConfirmGiveupText");
    cancelBtn.innerText = chrome.i18n.getMessage("blockConfirmGiveupCancelBtn");
    confirmBtn.innerText = chrome.i18n.getMessage("blockConfirmGiveupConfirmBtn");

    var bodyClass = "tide-blocker-blocked";
    if (document.body.className.indexOf(bodyClass) === -1) {
      document.body.className = (document.body.className + " " + bodyClass).trim();
    }
    return true;
  }

  // ------------------------------------------------------------ countdown ticker

  function currentRemain() {
    if (overlay.paused) return overlay.remain;
    if (overlay.deadline) return Math.max(0, overlay.deadline - Date.now());
    return overlay.remain;
  }

  function renderRemain() {
    var el = document.getElementById("tide-blocker-remain");
    if (el) el.innerText = formatRemain(currentRemain());
  }

  function startTicker() {
    if (overlay.intervalId !== null) return;
    overlay.intervalId = setInterval(renderRemain, 1000);
  }

  function stopTicker() {
    if (overlay.intervalId === null) return;
    clearInterval(overlay.intervalId);
    overlay.intervalId = null;
  }

  function paintOverlay() {
    if (!overlay.active) return;
    if (ensureOverlay()) renderRemain();
    else if (document.readyState === "loading") {
      document.addEventListener(
        "DOMContentLoaded",
        function () {
          if (!overlay.active) return;
          if (ensureOverlay()) renderRemain();
        },
        { once: true }
      );
    }
  }

  // ------------------------------------------------------------ service worker messages

  function showFocusing(message) {
    overlay.active = true;
    overlay.paused = Boolean(message.paused);
    overlay.remain = typeof message.remain === "number" ? message.remain : 0;
    blocked = true;

    if (overlay.paused) {
      overlay.deadline = 0;
      stopTicker();
    } else {
      overlay.deadline =
        typeof message.deadline === "number" && message.deadline > 0
          ? message.deadline
          : Date.now() + overlay.remain;
      startTicker();
    }

    paintOverlay();
  }

  function showPaused(message) {
    if (!overlay.active) return;
    overlay.paused = true;
    overlay.remain = typeof message.remain === "number" ? message.remain : Math.max(0, overlay.deadline - Date.now());
    overlay.deadline = 0;
    stopTicker();
    renderRemain();
  }

  function hideOverlay() {
    overlay.active = false;
    overlay.paused = false;
    overlay.deadline = 0;
    stopTicker();
    removeOverlay();
  }

  chrome.runtime.onMessage.addListener(function (message) {
    if (!message || typeof message.type !== "string") return;
    if (message.type === "focusing") showFocusing(message);
    else if (message.type === "timer-paused") showPaused(message);
    else if (message.type === "timer-stopped" || message.type === "timer-finished") hideOverlay();
  });

  // Tabs opened mid-session ask the worker for the current timer state.
  chrome.runtime.sendMessage({ type: "getTimerState" }, function (reply) {
    if (chrome.runtime.lastError) return;
    if (reply && reply.type === "focusing") showFocusing(reply);
  });
})();
