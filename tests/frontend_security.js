"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { scripts, loadModule } = require("./frontend_scripts.cjs");
assert.deepEqual([...scripts].sort(), fs.readdirSync(path.join(__dirname, "..", "web", "js"))
  .filter(name => name.endsWith(".js")).sort(), "web/index.html must include each frontend script exactly once");
require("./frontend_recovery.js");
require("./frontend_charts.cjs");
require("./frontend_pai_estimate.js");
require("./frontend_pai_quota_quality.js");
require("./frontend_pai_pod_order.js");

const context = {};
context.window = context;
for (const name of ["components", "i18n", "modules"]) loadModule(name, context);
const { UI, I18n: i18n, Modules: registry } = context;

assert.equal(
  UI.escapeHtml(`<img src=x onerror="alert('x')"> &`),
  "&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp;",
);
assert.equal(UI.escapeHtml(null), "");
for (const [allocated, total, expected] of [
  [0, 512, "0%"], [1, 512, "0.2%"], [448, 512, "87.5%"], [128, 128, "100%"],
  [null, 8, "—"], [2, null, "—"], [0, 0, "—"], [-1, 8, "—"],
  [9, 8, "—"], [1, 4096, "<0.1%"], [4095, 4096, ">99.9%"],
]) assert.equal(UI.allocationPct(allocated, total), expected);

const entry = (key, extra) => ({ key, enabled: true, order: 0, label: () => key, path: () => "/" + key, route: () => null,
  homeCard: () => ({}), health: {}, ...extra });
registry.register(entry("base", { base: true, order: 0, homeOrder: 20 }));
registry.register(entry("second", { order: 10 }));
registry.register(entry("off", { enabled: false, order: 5 }));
const keys = (list) => list.map((m) => m.key).join(",");
assert.equal(keys(registry.all()), "base,second,off");
assert.equal(keys(registry.enabled()), "base,second");
assert.equal(keys(registry.home()), "second,base");
assert.equal(registry.base().key, "base");
assert.equal(registry.get("off").enabled, false);

assert.equal(i18n.localize("legacy", "fr"), "legacy");
assert.equal(i18n.localize({ zh: "中文", en: "English" }, "en"), "English");
assert.equal(i18n.localize({ zh: "中文", en: "English" }, "fr"), "中文");
assert.equal(i18n.localize({ en: "English", zh: "中文" }, "fr"), "English");
assert.equal(i18n.localize({ en: "Only translation" }, "fr"), "Only translation");
assert.equal(i18n.localize({ zh: "简体" }, "zh-CN"), "简体");
assert.equal(i18n.localize({ "zh-CN": "简体" }, "zh"), "简体");
assert.equal(i18n.localize(null, "zh"), "");

context.document = {
  body: { dataset: {} },
  createTextNode(text) { return { textContent: text }; },
  createElement() {
    return {
      children: [], style: {},
      appendChild(child) { this.children.push(child); },
      setAttribute(key, value) { this[key] = value; },
      addEventListener() {},
      get textContent() { return this.children.map(child => child.textContent).join(""); },
    };
  },
};
const cardText = (card, cls) => card.children.find(child => child.className?.split(" ").includes(cls))?.textContent;
const host = { health: "gpu_error", online: true, last_ok_ts: 1000, gpu_poll_interval_s: 60 };
const gpu = { index: 0, now: null, util_recent: null, avg: 42, users: [],
  last_sample: { ts: 1000, util_gpu: 80, util_recent: 75 } };
for (const locale of ["zh", "en"]) {
  i18n.locale = locale;
  const badge = UI.badgeRow({ badges: [{ text: "fallback", text_i18n: { zh: "自建", en: "Local" },
    tooltip_i18n: { zh: "详情", en: "Details" } }] }).children[0];
  assert.equal(badge.textContent, locale === "zh" ? "自建" : "Local");
  assert.equal(badge.title, locale === "zh" ? "详情" : "Details");
  const hint = UI.utilCoverageHint;
  assert.equal(hint(undefined), null);
  assert.equal(hint(null), null);
  assert.match(hint(0), /0%/);
  assert.match(hint(0.625), locale === "zh" ? /采样覆盖率为 62.5%/ : /cover 62.5%/);
  const previous = UI.gpuCard(gpu, { host });
  assert.equal(cardText(previous, "now"), "75");
  assert.equal(cardText(previous, "avg"), i18n.t("avg") + " 42");
  assert.ok(previous.className.split(" ").includes("degraded"));
  assert.match(previous.title, /80%/);
  assert.ok(previous.title.includes(UI.ago(1000)));
  for (const value of [0, 100]) {
    const card = UI.gpuCard({ ...gpu, last_sample: { ...gpu.last_sample, util_recent: value } }, { host });
    assert.equal(cardText(card, "now"), String(value));
    assert.equal(cardText(card, "avg"), i18n.t("avg") + " 42");
  }
  const expired = UI.gpuCard({ ...gpu, last_sample: { ...gpu.last_sample, util_recent: null } }, { host });
  assert.equal(cardText(expired, "now"), i18n.t("gpu_delayed_short"));
  for (const health of ["offline", "unknown"]) {
    const card = UI.gpuCard(gpu, { host: { ...host, health, online: false } });
    assert.equal(cardText(card, "now"), i18n.t(health === "offline" ? "offline" : "unknown_short"));
    assert.equal(cardText(card, "avg"), health === "offline" ? undefined : i18n.t("avg") + " 42");
  }
  const recovered = UI.gpuCard({ ...gpu, now: { util_gpu: 12 }, util_recent: 20 }, { host });
  assert.equal(cardText(recovered, "now"), "20");
  assert.equal(cardText(recovered, "avg"), i18n.t("avg") + " 42");
  const aging = UI.gpuCard(gpu, { host: { ...host, health: "online" } });
  assert.ok(aging.className.split(" ").includes("degraded"));
  assert.equal(cardText(aging, "avg"), i18n.t("avg") + " 42");
}
