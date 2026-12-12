// Bare-metal pages, the home page and the shell under the report layout: web font, <html lang>, readings that fit.
// Real app/DOM/ECharts with synthetic responses only. No GPU or cloud calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const pai = JSON.parse(execFileSync(process.env.PYTHON || path.join(root, '.venv/bin/python'), ['-c',
  'import json,runpy; print(json.dumps(runpy.run_path("scripts/pai_demo.py")["fixtures"](1792015200,{"24h":86400})))'], { cwd: root }));
const now = 1792015200;
const longComm = 'train_final_copy_of_copy_v2_with_a_really_long_process_name.py';
const gpu = (id, index, util) => ({
  gpu_id: id, index, name: 'Demo GPU 80GB', mem_total_mib: 81920, util_recent: util, util_avg: util, avg: util, coverage: 1,
  now: { util_gpu: util, util_mem: 10, mem_used_mib: 20480, temp_c: 40, power_w: 200, ts: now }, last_sample: null,
  process_data_available: true, users: util ? [{ username: 'demo-user-with-a-long-name-' + index, comm: longComm, mem_used_mib: 20480 }] : [],
});
const host = (key, name, health, utils, first) => ({
  key, display_name: name, status: 'active', meta: { gpu_model: 'Demo GPU 80GB' }, gpu_count: 8, online: true, gpus_seen: 8,
  health, consec_fail: 0, last_error: null, last_heartbeat_ts: now, last_ok_ts: now, gpu_status: health === 'online' ? 'ok' : 'slow',
  gpu_elapsed_s: 17.4, gpu_poll_interval_s: 60,
  system: { ncpu: 192, cpu_util_pct: 27, load1: 25.52, mem_used_mib: 412672, mem_total_mib: 1048576, ts: now },
  gpus: utils.map((u, i) => gpu(first + i, i, u)),
});
const hosts = [
  host('demo-a', 'Demo-A', 'online', [0, 96, 95, 0, 40, 0, 42, 0], 1),
  host('demo-b', 'Demo-B', 'overloaded', [25, 96, 95, 0, 38, 54, 41, 0], 9),
];
const overview = {
  now, summary: { window: '24h', cards_total: 16, cards_busy: 10, hosts_online: 2, hosts_total: 2, util_now_avg: 37, util_avg: 45 },
  capacity_groups: [{ key: 'demo', name: 'Demo', palette: 'lime', description_i18n: { zh: '本地算力', en: 'Local capacity' } }],
  clusters: [{ id: 1, key: 'demo', name: 'Demo cluster', note: '演示', note_i18n: { zh: '演示', en: 'Demo note' }, status: 'active', capacity_group: 'demo', hosts }],
};
const series = { points: Array.from({ length: 48 }, (_, i) => [now - (47 - i) * 1800, (i * 7) % 100]) };
const windows = ['12h', '24h', '48h', '72h', '1w', '2w', '1m'];
// Per-window averages for hosts and single GPUs (the GPU page shows all seven windows in one row).
const avgMulti = { windows: Object.fromEntries(windows.map((w) => [w, [
  ...hosts.map((h) => ({ host: h.key, avg: 40, coverage: 1 })),
  ...hosts.flatMap((h) => h.gpus.map((g) => ({ gpu_id: g.gpu_id, avg: 25, coverage: 1 }))),
]])) };
const usersTop = { window: '24h', by: 'gpu_hours', cluster: 'demo', items: [
  { username: 'demo-alice', gpu_hours: 71.9, distinct_gpus: 3, mem_gb_peak: 28.8 }, { username: '演示用户', gpu_hours: 24, distinct_gpus: 1, mem_gb_peak: 20 }] };
const usersRanking = { window: '24h', total_users: 2, returned_users: 2, truncated: false, limit: 200,
  machines: hosts.map((h) => ({ key: h.key, name: h.display_name, cluster_key: 'demo', capacity_group: 'demo' })),
  users: [{ username: 'demo-alice', total: 96, by_machine: { 'demo-a': 48, 'demo-b': 48 } }, { username: '演示用户', total: 24, by_machine: { 'demo-a': 24 } }] };
const topology = { clusters: [{ id: 1, key: 'demo', name: 'Demo cluster', capacity_group: 'demo', capacity_group_name: 'Demo', capacity_group_sort: 1, status: 'active',
  hosts: hosts.map((h) => ({ key: h.key, display_name: h.display_name })) }] };
const types = { '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.html': 'text/html' };

(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  const unknown = new Set(), fonts = new Set();
  const open = async ({ width, locale = 'zh', theme = 'dark', hash = '#/' }) => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    await page.addInitScript(([l, t]) => { localStorage.setItem('gpumon.locale', l); localStorage.setItem('gpumon.theme', t); }, [locale, theme]);
    await page.route('**/*', (route) => {
      const p = new URL(route.request().url()).pathname;
      if (p.startsWith('/api/')) {
        const body = {
          '/api/frontend-release': { protocol: 1, version: 'a'.repeat(64), backend: 'c'.repeat(64) },
          '/api/meta': { windows, capacity_groups: overview.capacity_groups, poll_interval_s: 30 },
          '/api/pai/status': pai['pai_status.json'], '/api/pai/overview': pai['pai_overview.json'],
          '/api/overview': overview, '/api/collector/status': { hosts },
          '/api/health': { last_sample_age_s: 0, last_sample_ts: now },
          '/api/metrics/avg_multi': avgMulti,
          '/api/metrics/series': series, '/api/users/top': usersTop, '/api/users/ranking': usersRanking, '/api/topology': topology,
        }[p];
        if (!body && !p.startsWith('/api/slurm/')) unknown.add(p);
        return body ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) }) : route.fulfill({ status: 404, body: '' });
      }
      const file = path.join(root, 'web', p === '/' ? 'index.html' : p);
      if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
      if (p.startsWith('/fonts/')) fonts.add(p);
      return route.fulfill({ contentType: types[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
    });
    await page.goto('http://monitor.test/' + hash);
    await page.waitForLoadState('networkidle');
    await page.waitForFunction(() => !document.querySelector('#view').textContent.includes('读取中…') && !document.querySelector('#view').textContent.includes('Loading…'));
    await page.waitForTimeout(200);
    return page;
  };
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  try {
    // <html lang> follows the language at start-up and on switching; the web font is loaded and reaches chart text.
    for (const locale of ['zh', 'en']) {
      const page = await open({ width: 1440, locale, hash: '#/baremetal/host/demo-a' });
      assert.equal(await page.evaluate(() => document.documentElement.lang), locale === 'zh' ? 'zh-CN' : 'en');
      await page.evaluate(() => document.fonts.ready);
      assert(await page.evaluate(() => [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'IBM Plex Mono' && f.status === 'loaded')),
        'IBM Plex Mono loaded');
      assert.match(await page.evaluate(() => getComputedStyle(document.querySelector('.kpi .v')).fontFamily), /^"?IBM Plex Mono"?,/);
      const chart = await page.evaluate(() => {
        const option = echarts.getInstanceByDom(document.querySelector('.host-split .chart')).getOption();
        return { axis: option.xAxis[0].axisLabel.fontFamily, legend: option.legend[0].textStyle.fontFamily };
      });
      assert.match(chart.axis, /^"?IBM Plex Mono"?,/);
      assert.match(chart.legend, /^"?IBM Plex Mono"?,/);
      await page.evaluate((l) => I18n.setLocale(l), locale === 'zh' ? 'en' : 'zh');
      assert.equal(await page.evaluate(() => document.documentElement.lang), locale === 'zh' ? 'en' : 'zh-CN');
      assert.deepEqual(page.errors, []);
      await page.close();
    }
    assert.deepEqual([...fonts].sort(), ['/fonts/ibm-plex-mono-latin-400-normal.woff2', '/fonts/ibm-plex-mono-latin-500-normal.woff2',
      '/fonts/ibm-plex-mono-latin-600-normal.woff2']);

    // Host rows: the system reading is never cut with an ellipsis, eight cards stay on one row; the English legend labels keep apart.
    for (const width of [1440, 1280, 1181, 1024]) {
      const page = await open({ width, locale: 'en', hash: '#/baremetal' });
      await page.evaluate(() => document.querySelectorAll('.cluster-block:not([open]) > summary').forEach((s) => s.click()));
      const rows = await page.evaluate(() => [...document.querySelectorAll('.host-row')].map((row) => {
        const sys = row.querySelector('.host-sys');
        return { text: sys.textContent, fits: sys.scrollWidth <= sys.clientWidth && getComputedStyle(sys).textOverflow !== 'ellipsis',
          cardRows: new Set([...row.querySelectorAll('.cards > .card')].map((c) => Math.round(c.getBoundingClientRect().top))).size };
      }));
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.equal(row.text, 'CPU 27% · load 25.52 · Memory 403G/1024G');
        assert(row.fits, `system reading fits at ${width}`);
        assert.equal(row.cardRows, 1, `eight cards on one row at ${width}`);
      }
      const gaps = await page.evaluate(() => {
        const labels = [...document.querySelectorAll('.command-figures .util-scale-bar .seg > span')].map((s) => s.getBoundingClientRect());
        return labels.slice(1).map((r, i) => r.left - labels[i].right);
      });
      assert(Math.min(...gaps) >= 6, `legend labels apart at ${width}: ${gaps}`);
      assert.equal(await overflow(page), 0);
      assert.deepEqual(page.errors, []);
      await page.close();
    }

    // Host page: fixed-size cards that do not stretch with the row; hover still picks out the line, click still opens the card.
    for (const width of [1440, 1024]) {
      const page = await open({ width, locale: 'zh', hash: '#/baremetal/host/demo-b' });
      const grid = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('.host-gpus > .cards > .card')].map((c) => c.getBoundingClientRect());
        const panel = document.querySelector('.host-gpus').getBoundingClientRect();
        return { n: cards.length, sizes: [...new Set(cards.map((r) => `${Math.round(r.width)}x${Math.round(r.height)}`))],
          rows: new Set(cards.map((r) => Math.round(r.top))).size, spare: panel.right - Math.max(...cards.map((r) => r.right)) };
      });
      assert.equal(grid.n, 8);
      assert.deepEqual(grid.sizes, ['88x66']);
      assert.equal(grid.rows, 1);
      assert(grid.spare > 100, `cards leave the rest of the row empty at ${width}: ${grid.spare}`);
      await page.locator('.host-gpus .card').nth(2).hover();
      await page.waitForTimeout(150);
      const focus = await page.evaluate(() => echarts.getInstanceByDom(document.querySelector('.host-split .chart')).getOption().series
        .map((s) => [s.name, s.lineStyle.width, s.lineStyle.opacity]));
      assert.deepEqual(focus.find(([name]) => name === '#2').slice(1), [2, 1]);
      assert(focus.filter(([name]) => name !== '#2').every(([, w, o]) => w < 2 && o < 1), JSON.stringify(focus));
      await page.mouse.move(2, 2);
      await page.waitForTimeout(150);
      assert(await page.evaluate(() => echarts.getInstanceByDom(document.querySelector('.host-split .chart')).getOption().series
        .every((s) => s.lineStyle.opacity === 1)));
      await page.locator('.host-gpus .card').nth(2).click();
      await page.waitForFunction(() => /\/gpu\/11$/.test(location.hash));
      assert.deepEqual(page.errors, []);
      await page.close();
    }
    // Host page on a phone: no sideways scrolling in either language or theme; four cards a row.
    for (const [locale, theme] of [['zh', 'dark'], ['en', 'light']]) {
      const page = await open({ width: 390, locale, theme, hash: '#/baremetal/host/demo-b' });
      assert.equal(await overflow(page), 0, `host page 390 ${locale} ${theme}`);
      const rows = await page.evaluate(() => new Set([...document.querySelectorAll('.host-gpus > .cards > .card')].map((c) => Math.round(c.getBoundingClientRect().top))).size);
      assert.equal(rows, 2);
      assert.deepEqual(page.errors, []);
      await page.close();
    }

    // GPU page on a phone: the seven time-window averages share the row instead of pushing the page sideways.
    for (const locale of ['zh', 'en']) {
      const page = await open({ width: 390, locale, hash: '#/baremetal/gpu/11' });
      assert.equal(await page.locator('.gpu-windows th').count(), 7);
      assert.equal(await page.locator('.gpu-windows .cellbar').count(), 7);
      assert.equal(await overflow(page), 0, `gpu page 390 ${locale}`);
      // Metric tabs wrap as whole buttons onto tidy rows: none cut off, none broken over two lines, no sideways scrolling.
      const tabs = await page.evaluate(() => {
        const sw = document.querySelector('.metric-switch'), box = sw.getBoundingClientRect();
        const rects = [...sw.children].map((b) => b.getBoundingClientRect());
        return { n: rects.length, inside: rects.every((r) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5 && r.right <= innerWidth),
          heights: [...new Set(rects.map((r) => Math.round(r.height)))].length, scroll: sw.scrollWidth - sw.clientWidth };
      });
      assert.deepEqual(tabs, { n: 5, inside: true, heights: 1, scroll: 0 }, `gpu tabs 390 ${locale}`);
      assert.deepEqual(page.errors, []);
      await page.close();
    }

    // GPU page time-window table: headings line up with the readings under them at every width.
    for (const width of [1440, 390]) {
      const page = await open({ width, locale: 'en', hash: '#/baremetal/gpu/11' });
      const offsets = await page.evaluate(() => {
        const ths = [...document.querySelectorAll('.gpu-windows tr:first-child th')], tds = [...document.querySelectorAll('.gpu-windows tr:nth-child(2) td')];
        return ths.map((th, i) => { const r = document.createRange(); r.selectNodeContents(th);
          return Math.round(r.getBoundingClientRect().right - tds[i].querySelector('.cellbar').getBoundingClientRect().right); });
      });
      assert.deepEqual(offsets, [0, 0, 0, 0, 0, 0, 0], `gpu window headings ${width}`);
      await page.close();
    }

    // PAI header on a phone: the estimate label wraps in full ("（估算）" whole), no ellipsis.
    for (const locale of ['zh', 'en']) {
      const page = await open({ width: 390, locale, hash: '#/pai' });
      const label = await page.evaluate(() => {
        const span = document.querySelector('.pai-head .pai-estimate-kpi .pai-estimate-heading > span');
        const tag = document.createRange(); tag.selectNodeContents(span.querySelector('.pai-estimate-tag'));
        return { fits: span.scrollWidth <= span.clientWidth, ellipsis: getComputedStyle(span).textOverflow === 'ellipsis',
          tagLines: new Set([...tag.getClientRects()].map((r) => Math.round(r.top))).size };
      });
      assert.deepEqual(label, { fits: true, ellipsis: false, tagLines: 1 }, `pai estimate label 390 ${locale}`);
      assert.equal(await overflow(page), 0);
      assert.deepEqual(page.errors, []);
      await page.close();
    }

    // Bar charts (cluster top users, user ranking): category axis (user names), axis name, ticks and legend use the web font too.
    for (const hash of ['#/baremetal/cluster/demo', '#/baremetal/ranking']) {
      const page = await open({ width: 1440, locale: 'zh', hash });
      const chart = await page.evaluate(() => {
        const option = [...document.querySelectorAll('.panel .chart')]
          .map(dom => echarts.getInstanceByDom(dom)?.getOption()).find(o => o?.series[0].type === 'bar');
        const fonts = [option.textStyle?.fontFamily, option.yAxis[0].axisLabel.fontFamily, option.xAxis[0].axisLabel.fontFamily,
          option.xAxis[0].nameTextStyle.fontFamily, ...(option.legend || []).map((l) => l.textStyle.fontFamily)];
        if (!location.hash.endsWith('ranking')) return { fonts };
        const tooltip = document.createElement('template');
        tooltip.innerHTML = option.tooltip[0].formatter([{ axisValueLabel: '<em>user</em>',
          seriesName: '<strong>node</strong>', value: 1, color: '#123' }]);
        return { fonts, text: tooltip.content.textContent };
      });
      if (hash.endsWith('ranking')) {
        assert(chart.text.includes('<em>user</em>'));
        assert(chart.text.includes('<strong>node</strong>'));
      } else {
        assert.equal(await page.locator('.cluster-hosts-panel .note').textContent(), '演示');
      }
      for (const family of chart.fonts) assert.match(family, /^"?IBM Plex Mono"?,/, `${hash}: ${family}`);
      assert.deepEqual(page.errors, []);
      await page.close();
    }

    // English counts: singular for one ("1 cluster", "1/1 GPU"), plural otherwise; Chinese unchanged.
    {
      const page = await open({ width: 1440, locale: 'en', hash: '#/baremetal' });
      assert.equal(await page.locator('.capacity-note').textContent(), 'Local capacity');
      assert.equal(await page.locator('.cluster-note').textContent(), 'Demo note');
      assert.match(await page.locator('.capacity-tabs').innerText(), /1 cluster · 16 GPUs/);
      assert.deepEqual(await page.evaluate(() => [I18n.t('cards_seen', { seen: 1, expected: 1 }), I18n.t('cards_seen', { seen: 7, expected: 8 }),
        I18n.t('cluster_index_machines', { n: 2, m: 1 }), I18n.t('host_offline_n', { n: 1 })]),
        ['1/1 GPU', '7/8 GPUs', '2 clusters · 1 GPU', 'Offline (1 fail)']);
      await page.evaluate(() => I18n.setLocale('zh'));
      assert.deepEqual(await page.evaluate(() => [I18n.t('cards_seen', { seen: 1, expected: 1 }), I18n.t('cluster_index_machines', { n: 1, m: 8 })]),
        ['1/1 GPU', '1 集群 · 8 GPU']);
      await page.close();
    }

    // Home: the two upper cards share one arrangement of readings; Chinese is 2×2 at 1280 and one row at 1440.
    // Longer numbers than the layout expects fall back to 2×2 instead of running out of the card.
    const homeStats = (page) => page.evaluate(() => [...document.querySelectorAll('.home-grid > .home-card:not(.slurm-home-card)')].map((card) => {
      const stats = card.querySelector('.home-stats');
      return { cols: getComputedStyle(stats).gridTemplateColumns.split(' ').length, fits: stats.scrollWidth <= stats.clientWidth + 1 };
    }));
    for (const [width, locale, cols] of [[1280, 'zh', 2], [1440, 'zh', 4], [1024, 'zh', 2], [390, 'zh', 2], [1440, 'en', 2], [390, 'en', 2]]) {
      const page = await open({ width, locale });
      for (const card of await homeStats(page)) assert.deepEqual(card, { cols, fits: true }, `home ${width} ${locale}`);
      if (width === 390) {
        // "（估算）" / "(est.)" wraps as a whole.
        assert.equal(await page.evaluate(() => {
          const range = document.createRange(); range.selectNodeContents(document.querySelector('.pai-estimate-home .pai-estimate-tag'));
          return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        }), 1);
      }
      if (width === 1440 && locale === 'zh') {
        await page.evaluate(() => document.querySelectorAll('.home-card .home-stats .mini-metric b').forEach((b) => b.replaceChildren(...UI.figure('1024 / 2048'))));
        await page.waitForFunction(() => document.querySelector('.home-grid').classList.contains('home-stats-stacked'));
        for (const card of await homeStats(page)) assert.deepEqual(card, { cols: 2, fits: true }, 'long numbers stack');
      }
      assert.equal(await overflow(page), 0, `home ${width} ${locale}`);
      assert.deepEqual(page.errors, []);
      await page.close();
    }
    assert.deepEqual([...unknown], []);
    console.log('PASS: html lang, web font in page and chart text, host readings and legend at 1024–1440, fixed host cards with hover/click, host page 390 without overflow, home reading layout and long-number fallback, GPU page tabs and table, PAI label at 390, bar-chart fonts, English counts');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
