"use strict";
// PAI-only browser fixtures use the same local scripts and styles as the page.
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const { moduleScripts } = require("./frontend_scripts.cjs");
const web = path.resolve(__dirname, "../web");

function launch() {
  return chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined });
}

async function loadPai(page, { refresh = false, home = false } = {}) {
  await page.addStyleTag({ path: path.join(web, "css/style.css") });
  if (refresh) await page.addScriptTag({ path: path.join(web, "vendor/echarts.min.js") });
  const scripts = [
    ...(refresh ? ["refresh.js"] : []),
    ...moduleScripts("components"),
    ...(home ? ["modules.js", "home.js", "baremetal.js"] : []),
    ...moduleScripts("pai"),
  ];
  for (const file of scripts) await page.addScriptTag({ path: path.join(web, "js", file) });
}

async function capture(target, name, fullPage = false) {
  const { SHOT_DIR, SHOT_FILTER } = process.env;
  if (!SHOT_DIR || (SHOT_FILTER && !new RegExp(SHOT_FILTER).test(name))) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await target.screenshot({ path: path.join(SHOT_DIR, name), ...(fullPage ? { fullPage } : {}) });
}

module.exports = { launch, loadPai, capture };
