// Fixture-only browser coverage for the Slurm view and explicit cluster selection.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const web = path.resolve(__dirname, '../web');

(async () => {
  const browser = await chromium.launch({
    headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
  });
  try {
    for (const [locale, width, theme] of [['zh', 390, 'light'], ['en', 1440, 'dark']]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.setContent('<main id="view" style="max-width:1280px;margin:18px auto;padding:0 12px"></main>');
      for (const name of ['style.css', 'slurm.css']) await page.addStyleTag({ path: path.join(web, 'css', name) });
      await page.addScriptTag({ path: path.join(web, 'vendor/echarts.min.js') });
      await page.evaluate(({ locale, theme }) => {
        document.body.dataset.theme = theme;
        window.I18n = { getLocale: () => locale, t: key => key,
          localize: value => typeof value === 'string' ? value : value?.[locale] ?? '' };
        const clusters = window.clusters = [{ id: 'one', name: 'Cluster one', group_label: '机柜', group_label_i18n: { zh: '机柜', en: 'Rack' } },
          { id: 'two', name: 'Cluster two' }];
        window.GM = {
          state: {}, crumb() {}, setSourceHealth() {}, go(to) { window.route = to; },
          onResize() {}, render() { return window.draw(...window.current); },
        };
        const now = Math.floor(Date.now() / 1000);
        const gpuNodes = Array.from({ length: 64 }, (_, n) => ({
          name: `accelerator-execution-node-${n}`, group: `Physical node ${Math.floor(n / 8) + 1}`,
          state: 'MIXED', partitions: ['training'], total_gpus: 8, allocated_gpus: 3,
          total_cpus: 128, allocated_cpus: 30, cards: Array.from({ length: 8 }, (_, index) => ({
            index, model: 'PPU-A1', compute_pct: index === 0 ? 0 : index === 1 ? null : 87,
            memory_used_mib: index === 1 ? null : 1024, memory_total_mib: 144 * 1024,
          })),
        }));
        const cpu = { name: 'cpu-node', state: 'ALLOCATED', partitions: ['cpu'], total_gpus: 0, allocated_gpus: 0, total_cpus: 16, allocated_cpus: 16, cards: [] };
        const jobs = [{ id: 'job-ppu', name: '<img src=x onerror=alert(1)>', state: 'RUNNING', user: 'user1',
          partition: 'training', requested_gpus: 2, allocated_gpus: 2, nodes: gpuNodes.slice(0, 2).map(node => node.name),
          assigned_cards: gpuNodes.slice(0, 2).map(node => ({ node: node.name, index: 0 })), idle: { state: 'warning' },
        }, { id: 'job-cpu', name: 'CPU benchmark', state: 'RUNNING', user: 'user2', partition: 'cpu', requested_gpus: 0,
          allocated_gpus: 0, requested_cpus: 8, allocated_cpus: 8, nodes: [cpu.name], assigned_cards: [],
        }, { id: 'job-queued', name: 'Waiting job', state: 'PENDING', partition: 'cpu', reason: 'Resources', requested_gpus: 0,
          allocated_gpus: null, requested_cpus: 4, nodes: [],
        }];
        window.sample = { enabled: true, state: 'ok', cluster: clusters[0], collected_at: now,
          sources: { nodes: { state: 'ok', at: now } }, jobs_complete: true, features: { idle: true },
          summary: { nodes: 65, total_gpus: 512, allocated_gpus: 192, compute_pct: 64, compute_sampled: 448, running: 2, pending: 1 },
          nodes: [...gpuNodes, cpu], jobs, partitions: [{ name: 'training' }, { name: 'cpu' }],
        };
        window.calls = [];
        window.API = {
          slurmOverview: async id => { window.calls.push(['overview', id]); return structuredClone(window.sample); },
          slurmSeries: async (id, filter) => {
            window.calls.push(['series', id, filter]);
            return { interval_s: 120, truncated: filter.job != null, points: [120, 480].map(offset => ({
              ts: now + offset, index: 0, compute_pct: 65, memory_used_mib: 1024, memory_total_mib: 2048,
              allocated_gpus: 192, total_gpus: 512,
            })) };
          },
          slurmHistory: async () => ({ state: 'partial', truncated: true, jobs: [{ id: 'old', name: 'Finished fixture', state: 'COMPLETED', allocated_gpus: 0 }] }),
          slurmRanking: async (id, window) => {
            globalThis.calls.push(['ranking', id, window]);
            return { state: 'ok', users: [{ name: 'user1', gpu_hours: 5.4 }, { name: 'user1', gpu_hours: 1.5 }],
              accounts: [], omitted: 2, conflicts: 1 };
          },
        };
      }, { locale, theme });
      for (const name of ['refresh.js', 'components.js', 'modules.js', 'home.js', 'slurm.js']) await page.addScriptTag({ path: path.join(web, 'js', name) });
      await page.evaluate(() => {
        SlurmUI.site.clusters = window.clusters;
        window.draw = async (tab, id, soft = false) => {
          window.current = [tab, id];
          const view = document.getElementById('view');
          const root = document.createElement('div');
          if (soft) root.dataset.refreshDraft = '';
          if (soft) document.body.appendChild(root); else view.replaceChildren(root);
          await Views.slurm.render(root, { cluster: 'one', tab, id });
          if (soft) { LiveDOM.commit(view.firstElementChild, root); root.remove(); }
        };
        return window.draw('overview');
      });
      assert.equal(await page.locator('#view .pai-node-tile').count(), 64);
      assert.equal(await page.locator('#view .slurm-cell').count(), 512);
      assert.equal(await page.locator('#view .slurm-cell[data-index="0"]').first().textContent(), '0');
      assert.equal(await page.locator('#view .slurm-cell[data-index="1"]').first().textContent(), '—');
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const queue = page.locator('#slurmQueue');
      assert.equal(await queue.evaluate(node => node.open), false);
      await queue.locator('summary').focus();
      await page.keyboard.press('Enter');
      assert.equal(await queue.evaluate(node => node.open), true);
      assert.match(await queue.textContent(), /Waiting job/);
      await page.evaluate(() => window.draw('overview', null, true));
      assert.equal(await queue.evaluate(node => node.open), true);
      const selector = page.locator('.slurm-header select');
      await selector.selectOption('two');
      assert.equal(await page.evaluate(() => window.route), '/slurm/two');
      assert.equal(await page.evaluate(() => new Set(window.calls.map(call => call[1])).size), 1);
      assert.equal(await page.locator('nav a[href$="history"], nav a[href$="ranking"]').count(), 0);
      await page.evaluate(() => window.draw('nodes'));
      assert.match(await page.locator('thead').textContent(), locale === 'zh' ? /机柜/ : /Rack/);
      await page.evaluate(() => window.draw('node', 'accelerator-execution-node-0'));
      assert.match(await page.locator('.slurm-meta').first().textContent(), locale === 'zh' ? /机柜/ : /Rack/);
      await page.evaluate(() => { window.sample.cluster = { id: 'one', name: 'Cluster one' }; return window.draw('nodes'); });
      assert.match(await page.locator('thead').textContent(), locale === 'zh' ? /硬件分组/ : /Hardware group/);
      // A node with nothing allocated shows its slots without a digit in each; an allocated node keeps its zeros.
      await page.evaluate(() => { window.sample.nodes[1].allocated_gpus = 0; return window.draw('overview'); });
      const tiles = page.locator('.pai-node-tile');
      assert.equal(await tiles.nth(0).locator('.slurm-cell').first().textContent(), '0');
      assert.equal(await tiles.nth(1).locator('.slurm-cell').first().textContent(), '');
      assert.match(await tiles.nth(1).locator('.slurm-cell').first().getAttribute('title'), /0\.0\s?%|0%/);
      assert.equal(await tiles.nth(1).locator('.slurm-cell').nth(2).textContent(), '87');
      assert.equal(await page.locator('.slurm-kpis').evaluate(node => new Set([...node.querySelectorAll('.v')].map(v => getComputedStyle(v).fontSize)).size), 1);
      assert.equal(await page.locator('.slurm-kpis .v').evaluateAll(nodes => nodes.filter(v => v.getClientRects().length && v.scrollHeight > 32).length), 0);
      await page.evaluate(() => { window.sample.nodes[1].allocated_gpus = 3; return window.draw('nodes'); });
      // A cluster without hardware groups shows no group column or field.
      await page.evaluate(() => {
        window.groups = window.sample.nodes.map(node => node.group);
        window.sample.nodes.forEach(node => { delete node.group; });
        return window.draw('nodes');
      });
      assert.equal(await page.locator('thead th').count(), 5);
      assert.doesNotMatch(await page.locator('thead').textContent(), /硬件分组|Hardware group/);
      await page.evaluate(() => window.draw('node', 'accelerator-execution-node-0'));
      assert.doesNotMatch(await page.locator('.slurm-meta').first().textContent(), /硬件分组|Hardware group/);
      await page.evaluate(() => { window.sample.nodes.forEach((node, index) => { if (window.groups[index]) node.group = window.groups[index]; }); });
      await page.evaluate(() => window.draw('jobs'));
      assert.match(await page.locator('tbody').textContent(), /CPU benchmark/);
      assert.match(await page.locator('tbody').textContent(), /<img src=x onerror=alert\(1\)>/);
      assert.equal(await page.locator('tbody img').count(), 0);
      await page.locator('.slurm-filters select').nth(1).selectOption('cpu');
      assert.equal(await page.locator('tbody tr').count(), 2);
      await page.evaluate(() => window.draw('jobs', null, true));
      assert.equal(await page.locator('tbody tr').count(), 2);
      await page.evaluate(() => window.draw('node', 'accelerator-execution-node-0'));
      assert.equal(await page.locator('td a[href$="job/job-ppu"]').count(), 2);
      assert.equal(await page.locator('td a[href$="job/job-cpu"]').count(), 0);
      await page.evaluate(() => window.draw('node', 'cpu-node'));
      assert.equal(await page.locator('td a[href$="job/job-cpu"]').count(), 1);
      assert.equal(await page.locator('.slurm-plot').count(), 0);
      await page.evaluate(() => window.draw('job', 'job-cpu'));
      assert.equal(await page.locator('.slurm-plot').count(), 0);
      await page.evaluate(() => window.draw('job', 'job-ppu'));
      assert.equal(await page.locator('.slurm-plot').count(), 2);
      assert.match(await page.locator('.slurm-history-plot').textContent(), locale === 'zh' ? /点数已达上限/ : /Point limit reached/);
      assert.deepEqual(await page.locator('.slurm-plot').first().evaluate(node => echarts.getInstanceByDom(node).getOption().series[0].data.map(point => point[1])), [65, null, 65]);
      await page.locator('.slurm-panel select').selectOption('accelerator-execution-node-1');
      await page.waitForFunction(() => window.calls.at(-1)?.[2]?.node === 'accelerator-execution-node-1');
      await page.evaluate(() => { window.sample.features.history = true; window.sample.features.ranking = true; });
      await page.evaluate(() => window.draw('history'));
      assert.match(await page.locator('tbody').textContent(), /Finished fixture/);
      assert.equal(await page.locator('.slurm-panel .pai-chip.warn[title="partial"]').count(), 1);
      await page.evaluate(() => window.draw('ranking'));
      assert.match(await page.locator('tbody').textContent(), /5\.40/);
      assert.equal(await page.locator('tbody tr[data-refresh-key]').count(), 2);
      assert.notEqual(await page.locator('tbody tr[data-refresh-key]').nth(0).getAttribute('data-refresh-key'),
        await page.locator('tbody tr[data-refresh-key]').nth(1).getAttribute('data-refresh-key'));
      assert.match(await page.locator('.slurm-ranking + .slurm-note').textContent(), locale === 'zh' ? /3 条分配记录未计入/ : /3 allocation records omitted/);
      await page.locator('.slurm-panel select').selectOption('last_week');
      await page.waitForFunction(() => window.calls.at(-1)?.[2] === 'last_week');
      // Home card: the shared card layout, one block per cluster, squares per node once there are many cards.
      const home = async () => {
        await page.evaluate(async () => {
          const view = document.getElementById('view');
          const card = Modules.get('slurm').homeCard(view);
          view.replaceChildren(card.node);
          await card.loaded;
        });
        return page.locator('.slurm-home-card');
      };
      let card = await home();
      assert.equal(await card.locator('.eyebrow').textContent(), 'SLURM');
      assert.match(await card.locator('h2').textContent(), locale === 'zh' ? /^Slurm 集群$/ : /^Slurm clusters$/);
      assert.equal(await card.locator('.slurm-home-cluster').count(), 2);
      assert.equal(await card.locator('.slurm-home-cluster-head a').first().getAttribute('href'), '#/slurm/one');
      assert.equal(await card.locator('.slurm-home-cluster').first().locator('.home-strip i').count(), 64);
      assert.match(await card.locator('.home-body > .note').textContent(), locale === 'zh' ? /每格一个节点/ : /One square per node/);
      assert.equal(await card.locator('.home-status').textContent(), '');
      await page.evaluate(() => {
        SlurmUI.site.clusters = window.clusters.slice(0, 1);
        window.sample.nodes = window.sample.nodes.slice(0, 4);
        const real = API.slurmOverview;
        API.slurmOverview = async id => { const raw = await real(id); raw.nodes[0].cards.pop(); return raw; };
      });
      card = await home();
      assert.match(await card.locator('h2').textContent(), /^Cluster one$/);
      assert.equal(await card.locator('.slurm-home-cluster-head').count(), 0);
      assert.equal(await card.locator('.home-status .pai-chip').count(), 1);
      assert.equal(await card.locator('.home-stats .mini-metric').count(), 4);
      assert.equal(await card.locator('.home-strip i').count(), 32);
      assert.equal(await card.locator('.home-strip i.none').count(), 5);
      assert.match(await card.locator('.slurm-home-strip > .note').textContent(), locale === 'zh' ? /每格一张卡/ : /One square per card/);
      assert.equal(await card.locator('.home-body > .note').count(), 0);
      await page.evaluate(() => { API.slurmOverview = async () => { throw new Error('offline'); }; });
      card = await home();
      assert.match(await card.locator('.slurm-home-cluster').textContent(), locale === 'zh' ? /快照读取失败/ : /Unable to read snapshot/);
      assert.equal(await card.locator('.home-status .pai-chip.bad').count(), 1);
      assert.equal(await card.locator('.home-strip').count(), 0);
      assert.deepEqual(errors, []);
      console.log(`PASS ${locale} ${theme} ${width}px: topology, queue, job filters, safe text, per-card history, optional tabs and selected cluster`);
      await page.close();
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
