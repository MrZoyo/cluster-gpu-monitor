// Dependency-free fallback tests; also run by frontend_security.js in CI.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../web/js/recovery.js"), "utf8");
const root = "https://monitor.test/_frontend/" + "a".repeat(64) + "/";

function setup(platform, locale = "zh", ready = true) {
  const events = {}, domEvents = {}, nodes = [];
  const body = { prepend: n => nodes.unshift(n) };
  const document = {
    body: ready ? body : null, documentElement: { lang: locale },
    currentScript: { src: root + "js/recovery.js" },
    createElement: () => ({
      dataset: {},
      setAttribute(k, v) { this[k] = v; },
      appendChild(child) { this.lastChild = child; },
      remove() { nodes.splice(nodes.indexOf(this), 1); },
    }),
    getElementById: id => nodes.find(n => n.id === id),
    addEventListener: (name, cb) => { (domEvents[name] ||= []).push(cb); },
  };
  const context = vm.createContext({ navigator: { platform }, document, URL });
  context.window = context;
  context.addEventListener = (name, cb) => { events[name] = cb; };
  vm.runInContext(source, context);
  function start() {
    document.body = body;
    for (const listener of domEvents.DOMContentLoaded || []) listener();
  }
  return { context, events, start, nodes };
}
for (const [platform, shortcut] of [["MacIntel", "Command+Shift+R"], ["Win32", "Ctrl+Shift+R"], ["Linux x86_64", "Ctrl+Shift+R"]]) {
  const s = setup(platform);
  assert.equal(s.nodes.length, 0);
  s.events.error({ target: { tagName: "IMG", src: root + "icons/a.svg" } });
  s.events.error({ target: { tagName: "SCRIPT", src: "https://other.test/js/app.js" } });
  s.events.error({ target: { tagName: "SCRIPT", src: "https://monitor.test/js/unrelated.js" } });
  s.events.error({ target: s.context, message: "ResizeObserver loop completed with undelivered notifications." });
  s.events.unhandledrejection?.({ reason: "unrelated" });
  assert.equal(s.nodes.length, 0, "Only failed dashboard assets should prompt a reload");
  const failure = { target: { tagName: "SCRIPT", src: root + "js/app.js" }, message: "<script>private error</script>" };
  s.events.error(failure);
  s.events.error(failure);
  assert.equal(s.nodes.length, 1, "Repeated errors must not flood the page");
  assert.equal(s.nodes[0].role, "alert");
  assert.ok(s.nodes[0].textContent.includes(shortcut));
  assert.ok(s.nodes[0].textContent.includes("联系管理员"));
  assert.ok(!s.nodes[0].textContent.includes("private error"));
  assert.equal(s.nodes[0].lastChild["aria-label"], "关闭");
  s.nodes[0].lastChild.onclick();
  s.events.error(failure);
  assert.equal(s.nodes.length, 0, "Dismissal survives repeated errors in this document");
}
const early = setup("Win32", "en", false);
early.context.GM = { init() {} };
early.events.error({ target: { tagName: "LINK", rel: "stylesheet", href: root + "css/style.css" } });
early.start();
assert.match(early.nodes[0].textContent, /contact your administrator/);
assert.equal(early.nodes[0].lastChild["aria-label"], "Close");
early.context.document.documentElement.lang = "zh-CN";
early.context.PageRecovery.refreshLocale();
assert.match(early.nodes[0].textContent, /联系管理员/);
assert.equal(early.nodes[0].lastChild["aria-label"], "关闭");
const missingEntry = setup("MacIntel");
missingEntry.start();
assert.equal(missingEntry.nodes.length, 1, "Missing app entry point should offer recovery");
const index = fs.readFileSync(path.join(__dirname, "../web/index.html"), "utf8");
assert.ok(index.indexOf("/js/recovery.js") < index.indexOf("/vendor/echarts"));
console.log("Frontend recovery checks passed (OS, language, early assets, async errors, deduplication).");
