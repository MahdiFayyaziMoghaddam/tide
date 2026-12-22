// Static validation for the Tide Manifest V3 migration.
// Run: node tests/static-validation.js
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const errors = [];
let checks = 0;

function check(condition, message) {
  checks += 1;
  if (condition) {
    console.log(`PASS: ${message}`);
  } else {
    errors.push(message);
    console.log(`FAIL: ${message}`);
  }
}

// Remove // line comments and /* */ block comments so API-call scans
// do not flag documentation strings that merely mention an old API name.
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

// ---------------------------------------------------------------- manifest
const manifestPath = path.join(ROOT, "manifest.json");
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  check(true, "manifest.json is valid JSON");
} catch (error) {
  manifest = {};
  errors.push(`manifest.json is not valid JSON: ${error.message}`);
  console.log(`FAIL: manifest.json is not valid JSON: ${error.message}`);
}

check(manifest.manifest_version === 3, "manifest_version is 3");
check(manifest.version === "1.1.7", "version preserved (1.1.7)");
check(manifest.default_locale === "en_US", "default_locale preserved");

// background service worker
const bg = manifest.background || {};
check(bg.service_worker === "background.js", "background.service_worker is background.js");
check(fs.existsSync(path.join(ROOT, "background.js")), "background.js exists");

// action (browser_action replacement)
const action = manifest.action || {};
check(action.default_popup === "popup.html", "action.default_popup is popup.html");
check(fs.existsSync(path.join(ROOT, "popup.html")), "popup.html exists");

// options_ui
check(manifest.options_ui && manifest.options_ui.page === "options.html", "options_ui.page is options.html");
check(fs.existsSync(path.join(ROOT, "options.html")), "options.html exists");

// icons
for (const size of ["16", "48", "128"]) {
  const icon = manifest.icons && manifest.icons[size];
  check(Boolean(icon) && fs.existsSync(path.join(ROOT, icon)), `icon ${size}px (${icon}) exists`);
}

// locales
for (const loc of ["en_US", "zh_CN", "zh_TW"]) {
  const p = path.join(ROOT, "_locales", loc, "messages.json");
  check(fs.existsSync(p), `locale ${loc}/messages.json exists`);
}
// ---------------------------------------------------------------- files referenced by manifest
const referenced = new Set([
  bg.service_worker,
  action.default_popup,
  manifest.options_ui && manifest.options_ui.page,
  "block.css",
  "offscreen.html",
  "offscreen.js",
  "bgpage-shim.js",
  "content.js",
  ...Object.values(manifest.icons || {}),
  ...(manifest.web_accessible_resources || []).flatMap((r) => r.resources || []),
]);
for (const file of [...referenced].filter(Boolean)) {
  check(fs.existsSync(path.join(ROOT, file)), `manifest-referenced asset exists: ${file}`);
}

// content scripts
for (const cs of manifest.content_scripts || []) {
  for (const js of cs.js || []) {
    check(fs.existsSync(path.join(ROOT, js)), `content script JS exists: ${js}`);
  }
  for (const css of cs.css || []) {
    check(fs.existsSync(path.join(ROOT, css)), `content script CSS exists: ${css}`);
  }
}

// ---------------------------------------------------------------- CSP
const csp = manifest.content_security_policy && manifest.content_security_policy.extension_pages;
check(Boolean(csp), "extension_pages CSP present");
check(!csp || !/unsafe-eval/.test(csp), "CSP has no unsafe-eval");
check(!csp || !/https:\/\/ssl\.google-analytics\.com/.test(csp), "CSP has no google-analytics");

// ---------------------------------------------------------------- permissions / host_permissions
const perms = manifest.permissions || [];
check(perms.includes("storage"), "storage permission present");
check(perms.includes("notifications"), "notifications permission present");
check(perms.includes("alarms"), "alarms permission present");
check(perms.includes("offscreen"), "offscreen permission present");
check(!perms.includes("webRequestBlocking"), "no webRequestBlocking permission");
const hostPerms = manifest.host_permissions || [];
check(hostPerms.includes("<all_urls>"), "<all_urls> host_permission present (content script on all URLs)");

// ---------------------------------------------------------------- web_accessible_resources (MV3 object form)
const war = manifest.web_accessible_resources || [];
check(Array.isArray(war), "web_accessible_resources is an array");
// ---------------------------------------------------------------- no incompatible MV2 APIs in extension source
const sourceFiles = ["background.js", "content.js", "offscreen.js", "bgpage-shim.js"];
const mv2Patterns = [
  ["chrome.browserAction", "chrome.browserAction (use chrome.action)"],
  ["chrome.pageAction", "chrome.pageAction (use chrome.action)"],
  ["chrome.extension.getBackgroundPage", "chrome.extension.getBackgroundPage (removed in MV3)"],
  ["chrome.webRequest", "chrome.webRequest (blocking not available in MV3)"],
  ["webRequestBlocking", "webRequestBlocking (removed in MV3)"],
  ["chrome.tabs.executeScript", "chrome.tabs.executeScript (use scripting API)"],
  ["chrome.tabs.insertCSS", "chrome.tabs.insertCSS (use scripting API)"],
  ["localStorage.getItem", "background localStorage (use chrome.storage)"],
  ["localStorage.setItem", "background localStorage (use chrome.storage)"],
  ["new XMLHttpRequest", "XMLHttpRequest in worker (use fetch)"],
];
for (const file of sourceFiles) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) continue;
  const src = stripComments(fs.readFileSync(p, "utf8"));
  for (const [pattern, desc] of mv2Patterns) {
    if (src.includes(pattern)) {
      errors.push(`MV2 API ${pattern} found in ${file}`);
      console.log(`FAIL: MV2 API ${pattern} found in ${file} (${desc})`);
    } else {
      checks += 1;
      console.log(`PASS: no ${pattern} in ${file}`);
    }
  }
}

// bundled pages (popup/options) must not use chrome.extension.getBackgroundPage
for (const file of ["popup.js", "options.js"]) {
  const p = path.join(ROOT, file);
  const src = fs.readFileSync(p, "utf8");
  const bad = src.includes("chrome.extension.getBackgroundPage");
  checks += 1;
  check(!bad, `${file} does not use chrome.extension.getBackgroundPage`);
  if (!bad) {
    check(src.includes("__tideBgPage") || src.includes("chrome.runtime.sendMessage"), `${file} uses message-based background access`);
  }
}

// ---------------------------------------------------------------- no remotely hosted executable JS
const htmlFiles = ["popup.html", "options.html", "offscreen.html", "content.html"];
for (const file of htmlFiles) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) continue;
  const src = fs.readFileSync(p, "utf8");
  const remoteScripts = src.match(/<script[^>]+src=["']([^"']+)["']/g) || [];
  for (const tag of remoteScripts) {
    const m = tag.match(/src=["']([^"']+)["']/);
    const srcUrl = m && m[1];
    // Only absolute http(s) URLs are remotely hosted; relative (/foo or foo.js)
    // and chrome-extension:// URLs are packaged with the extension.
    if (srcUrl && /^https?:\/\//i.test(srcUrl)) {
      errors.push(`remote script ${srcUrl} in ${file}`);
      console.log(`FAIL: remotely hosted script ${srcUrl} in ${file}`);
    } else {
      checks += 1;
      console.log(`PASS: script src in ${file} is packaged/relative: ${srcUrl}`);
    }
  }
}

// background.js must not access window/document DOM
const bgSrc = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
const domPatterns = ["document.getElementById", "document.querySelector", "new Audio(", "window.player", "window.timer"];
for (const pat of domPatterns) {
  checks += 1;
  check(!bgSrc.includes(pat), `background.js has no DOM access: ${pat}`);
}

// ---------------------------------------------------------------- message validation present
check(bgSrc.includes("validateMessage"), "service worker implements message validation");

// ---------------------------------------------------------------- summary
console.log(`\n${checks} checks performed, ${errors.length} error(s)`);
if (errors.length) {
  console.log("ERRORS:");
  for (const e of errors) console.log(" - " + e);
  process.exit(1);
} else {
  console.log("STATIC VALIDATION PASSED");
}
for (const res of war) {
  check(Array.isArray(res.resources), `web_accessible_resources entry has resources array`);
  check(Array.isArray(res.matches), `web_accessible_resources entry has matches array`);
}

// ---------------------------------------------------------------- no MV2 remnants in manifest
check(manifest.background && !manifest.background.page, "no background.page (MV2)");
check(!manifest.browser_action, "no browser_action key");
check(!manifest.page_action, "no page_action key");