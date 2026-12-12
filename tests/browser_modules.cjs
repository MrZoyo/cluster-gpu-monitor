// The shell and the home page with a third, made-up module next to bare metal and PAI. Synthetic responses only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const pai = JSON.parse(execFileSync(process.env.PYTHON || path.join(root, '.venv/bin/python'), ['-c',
  'import json,runpy; print(json.dumps(runpy.run_path("scripts/pai_demo.py")["fixtures"](1792015200,{"24h":86400})))'], { cwd: root }));
const overview = { now: 1792015200, summary: { window: '24h', cards_total: 1, cards_busy: 1, hosts_online: 1, hosts_total: 1, util_coverage: 0.625 },
  capacity_groups: [{ key: 'test', name: 'Test', palette: 'lime' }], clusters: [{ id: 1, key: 'test', name: 'Test', status: 'active',
    capacity_group: 'test', hosts: [{ key: 'host', display_name: 'Host', status: 'active', online: true, gpu_count: 1,
      last_ok_ts: 1792015200, gpus: [{ gpu_id: 1, index: 0, util_recent: 10, util_avg: 10 }] }] }] };

// Loaded after the real modules and before the shell starts.
const PROBE = `
Views.probe = { async render(root, params) {
  root.appendChild(UI.el("p", { id: "probe-page" }, [params.tab]));
  GM.setSourceHealth("probe", window.probeState || "ok", null, root);
} };
Modules.register({
  key: "probe", enabled: true, order: 30, label: () => "Probe", path: () => "/probe",
  route: (seg) => (seg[0] === "nowhere" ? null : { view: "probe", params: { tab: seg[0] || "main" } }),
  refresh: (view, params) => { window.refreshArgs = [view, params.tab]; return 77; },
  health: { source: "probe", label: "Probe" },
  homeCard(root) {
    if (window.breakCard) throw new Error("probe card");
    const card = Home.card("probe", "PROBE", "Probe", "made-up module", "/probe", "Open");
    card.body.textContent = window.probeState || "ok";
    GM.setSourceHealth("probe", window.probeState || "ok", null, root);
    return { node: card.node, loaded: Promise.resolve() };
  },
});
// A module whose start-up check throws stays off and holds nothing up.
Modules.register({ key: "faulty", enabled: false, order: 40, label: () => "Faulty", path: () => "/faulty", route: () => null,
  homeCard: () => ({}), health: { source: "faulty", label: "Faulty" }, init() { throw new Error("faulty init"); } });
window.rejected = [];
for (const bad of [{ key: "bare" }, { key: "probe", label: () => "", path: () => "", route: () => null, homeCard: () => ({}), health: {} }]) {
  try { Modules.register(bad); } catch (error) { window.rejected.push(error.message); }
}
`;

(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  try {
    for (const locale of ['zh', 'en']) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const errors = [];
      let failedEndpoint = '';
      page.on('pageerror', (e) => errors.push(e.message));
      await page.addInitScript((l) => {
        localStorage.setItem('gpumon.locale', l);
        const timer = window.setTimeout; window.timers = [];
        window.setTimeout = (fn, ms, ...rest) => { if (ms >= 5000) window.timers.push(ms); return timer(fn, ms, ...rest); };
      }, locale);
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url());
        const p = url.pathname;
        if (p === failedEndpoint) return route.fulfill({ status: 503, body: 'private error' });
        if (p.startsWith('/api/')) {
          const body = {
            '/api/frontend-release': { protocol: 1, version: 'a'.repeat(64), backend: 'c'.repeat(64) },
            '/api/meta': { windows: ['24h'], capacity_groups: overview.capacity_groups, poll_interval_s: 30 },
            '/api/pai/status': pai['pai_status.json'], '/api/pai/overview': pai['pai_overview.json'],
            '/api/overview': overview, '/api/collector/status': { hosts: [] },
            '/api/health': { last_sample_age_s: 0, last_sample_ts: 1792015200 },
            '/api/metrics/avg_multi': { windows: { '24h': [{ host: 'host', avg: 10, coverage: 1 }] } },
          }[p];
          return body ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) }) : route.fulfill({ status: 404, body: '' });
        }
        if (p === '/js/_probe.js') return route.fulfill({ contentType: 'application/javascript', body: PROBE });
        const file = path.join(root, 'web', p === '/' ? 'index.html' : p);
        if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
        const type = p.endsWith('.js') ? 'application/javascript' : p.endsWith('.css') ? 'text/css' : p.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
        let body = fs.readFileSync(file);
        if (p === '/') body = body.toString().replace('<script src="/js/app.js">', '<script src="/js/_probe.js"></script><script src="/js/app.js">');
        return route.fulfill({ contentType: type, body });
      });
      const zh = locale === 'zh';
      const open = async (hash) => {
        await page.evaluate((h) => { location.hash = h; }, hash);
        await page.waitForTimeout(150);
        await page.evaluate(() => GM.render());
        await page.waitForLoadState('networkidle');
        return page.evaluate(() => location.hash);
      };
      const light = () => page.locator('#htext').textContent();

      // Start-up: the registry refused the two bad entries, and the throwing init held nothing up.
      await page.goto('http://monitor.test/#/');
      await page.waitForSelector('.home-grid .home-card');
      await page.waitForLoadState('networkidle');
      const rejected = await page.evaluate(() => window.rejected);
      assert.match(rejected[0], /module bare lacks label, path, route, homeCard, health/);
      assert.match(rejected[1], /module probe is registered twice/);
      const keys = await page.evaluate(() => Modules.all().map((m) => m.key));
      assert(keys.includes('faulty') && !keys.includes('bare') && keys.filter((key) => key === 'probe').length === 1, keys.join());

      // Three modules: a switch with three buttons, one card each, and a sentence built from their names.
      assert.equal((await page.locator('#moduleNav button').allTextContents()).join(), (zh ? '裸金属' : 'Bare metal') + ',PAI,Probe');
      assert.equal(await page.locator('.home-grid > .home-card').count(), 3);
      assert.match(await page.locator('.home-head .note').textContent(),
        zh ? /^PAI、裸金属与 Probe 的|^裸金属、PAI 与 Probe 的/ : /^Bare metal, PAI and Probe use/);
      // Wide screens lay the cards out two a row; a third module's card takes the next row instead of squeezing the first two.
      const placed = await page.evaluate(() => {
        const grid = document.querySelector('.home-grid'), box = grid.getBoundingClientRect();
        const cards = [...grid.children].map((c) => c.getBoundingClientRect());
        const overlap = cards.some((a, i) => cards.some((b, j) => i < j && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom));
        return { cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length, overlap, inside: cards.every((r) => r.left >= box.left - 1 && r.right <= box.right + 1),
          rows: new Set(cards.map((r) => Math.round(r.top))).size };
      });
      assert.deepEqual(placed, { cols: 2, overlap: false, inside: true, rows: 2 });
      assert.match(await light(), /^PAI /);
      const coverage = await page.locator('.home-card.bm .mini-metric').last().getAttribute('title');
      assert.match(coverage, /62\.5%/);
      await open('#/baremetal');
      assert.equal(await page.locator('.overview-head .kpi').nth(1).getAttribute('title'), coverage);
      await open('#/');

      // One unavailable endpoint must not freeze other cards or hide a newly failed source.
      const soft = () => page.evaluate(() => GM.render({ soft: true }));
      const bare = page.locator('.home-card.bm');
      const paiCard = page.locator('.home-card.pai-scope');
      const busy = bare.locator('.mini-metric b').nth(1);
      const lastGood = await paiCard.locator('.home-body').textContent();
      await page.evaluate(() => { window.savedBody = document.querySelector('.home-card.pai-scope .home-body'); });
      failedEndpoint = '/api/pai/overview';
      overview.summary.cards_busy = 0;
      for (let attempt = 0; attempt < 2; attempt++) {
        await soft();
        assert.equal(await busy.textContent(), '0 / 1');
        assert(await page.evaluate(() => savedBody === document.querySelector('.home-card.pai-scope .home-body')));
        assert.equal(await paiCard.locator('.home-body').textContent(), lastGood);
        assert.equal(await paiCard.locator('.home-load-error').count(), 1);
        assert.match(await light(), zh ? /PAI 读取失败/ : /PAI unavailable/);
        assert.equal(await page.locator('#hdot.red').count(), 1);
      }
      failedEndpoint = '/api/overview';
      await page.evaluate(() => { window.probeState = 'error'; });
      await soft();
      assert.equal(await paiCard.locator('.home-load-error').count(), 0);
      assert.equal(await bare.locator('.home-load-error').count(), 1);
      assert.equal(await busy.textContent(), '0 / 1');
      assert.equal(await page.locator('.home-card.probe .home-body').textContent(), 'error');
      assert.equal(await page.evaluate(() => GM.state.sourceHealth.probe.state), 'error');
      await page.evaluate(() => { window.probeState = 'ok'; });
      await soft();
      assert.match(await light(), zh ? /裸金属 读取失败/ : /Bare metal unavailable/);
      assert.equal(await page.locator('#refresh-stale, #page-recovery').count(), 0);
      failedEndpoint = '';
      overview.summary.cards_busy = 1;
      await soft();
      assert.equal(await busy.textContent(), '1 / 1');
      assert.equal(await page.locator('.home-load-error').count(), 0);
      assert.match(await light(), /^PAI /);

      // The home light follows whichever snapshot module is worst off.
      await page.evaluate(() => { window.probeState = 'error'; });
      await open('#/');
      await page.evaluate(() => GM.render());
      await page.waitForFunction(() => /^Probe /.test(document.getElementById('htext').textContent));
      assert.match(await light(), zh ? /Probe 采集失败/ : /Probe failed/);
      await page.locator('.health').click();
      assert.equal(await page.evaluate(() => location.hash), '#/probe');
      await page.evaluate(() => { window.probeState = 'ok'; });

      // The module owns its addresses; its refresh interval sees the page and its parameters.
      assert.equal(await open('#/probe/jobs'), '#/probe/jobs');
      assert.equal(await page.locator('#probe-page').textContent(), 'jobs');
      assert.deepEqual(await page.evaluate(() => window.refreshArgs), ['probe', 'jobs']);
      assert(await page.evaluate(() => window.timers.includes(77000)));
      assert.equal(await page.locator('#moduleNav button.active').textContent(), 'Probe');
      assert.equal(await page.locator('#navRank').isHidden(), true);
      assert.match(await light(), zh ? /^Probe 正常/ : /^Probe healthy/);

      // Addresses a module rejects, and those of a module that is off, return to the entry page.
      for (const hash of ['#/probe/nowhere', '#/faulty', '#/faulty/x']) {
        assert.equal(await open(hash), '#/', hash);
        assert.equal(await page.locator('.home-grid > .home-card').count(), 3, hash);
      }

      // One module's broken card leaves the others in place.
      await page.evaluate(() => { window.breakCard = true; });
      await open('#/');
      assert.equal(await page.locator('.home-grid > .home-card').count(), 3);
      assert.match(await page.locator('.home-grid > .home-card').last().textContent(), zh ? /Probe读取失败/ : /ProbeLoad failed/);
      assert.match(await page.locator('.home-card.pai-scope').textContent(), /PAI/);
      assert.equal(await page.locator('.home-card.bm .home-strip i').count(), 1);
      await page.evaluate(() => { window.breakCard = false; });
      await soft();
      assert.equal(await page.locator('.home-load-error').count(), 0);
      assert.equal(await page.locator('.home-card.probe .home-body').textContent(), 'ok');

      // Switching a module off at run time closes its addresses.
      await page.evaluate(() => { Modules.get('probe').enabled = false; });
      assert.equal(await open('#/probe/jobs'), '#/');
      assert.equal(await page.locator('.home-grid > .home-card').count(), 2);
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.home-grid')).gridTemplateColumns.split(' ').length), 2);

      // <html lang> follows the language, so language-specific layout rules apply after a switch too.
      assert.equal(await page.evaluate(() => document.documentElement.lang), zh ? 'zh-CN' : 'en');
      await page.evaluate((l) => I18n.setLocale(l), zh ? 'en' : 'zh');
      assert.equal(await page.evaluate(() => document.documentElement.lang), zh ? 'en' : 'zh-CN');

      assert.deepEqual(errors, []);
      console.log(`PASS ${locale}: registration checks, three-module shell and home page, rejected addresses, isolated card failure`);
      await page.close();
    }
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
