"use strict";

// Keep standalone VM and browser tests in the same script order as the real page.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const web = path.resolve(__dirname, "..", "web");
const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
const scripts = Array.from(html.matchAll(/<script\b[^>]*\bsrc=["']\.?\/js\/([\w.-]+\.js)(?:\?[^"']*)?["']/g), m => m[1]);

function moduleScripts(name) {
  const files = scripts.filter(file => file === name + ".js" || file.startsWith(name + "-"));
  if (!files.includes(name + ".js")) throw new Error("Missing module script in web/index.html: " + name);
  return files;
}

function loadModule(name, context) {
  if (!vm.isContext(context)) vm.createContext(context);
  for (const file of moduleScripts(name)) {
    vm.runInContext(fs.readFileSync(path.join(web, "js", file), "utf8"), context, { filename: file });
  }
}

module.exports = { scripts, moduleScripts, loadModule };
