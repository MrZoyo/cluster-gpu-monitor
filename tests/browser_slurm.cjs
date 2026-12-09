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
          total_cpus: 128, allocated_cpus: 30, total_memory_mib: 2097152, allocated_memory_mib: 524288, cards: Array.from({ length: 8 }, (_, index) => ({
            index, model: 'PPU-A1', compute_pct: index === 0 ? 0 : index === 1 ? null : 87,
            memory_used_mib: index === 1 ? null : 1024, memory_total_mib: 144 * 1024,
          })),
        }));
        const cpu = { name: 'cpu-node', state: 'ALLOCATED', partitions: ['cpu'], total_gpus: 0, allocated_gpus: 0, total_cpus: 16, allocated_cpus: 16, cards: [] };
        const jobs = [{ id: 'job-ppu', name: '<img src=x onerror=alert(1)>', state: 'RUNNING', user: 'user1',
          partition: 'training', requested_gpus: 2, allocated_gpus: 2, nodes: gpuNodes.slice(0, 2).map(node => node.name),
          assigned_cards: gpuNodes.slice(0, 2).map(node => ({ node: node.name, index: 0 })), idle: { state: 'warning' },
        }, { id: 'job-cpu', name: 'CPU benchmark', state: 'RUNNING', user: 'user2', partition: 'cpu', requested_gpus: 0,
          allocated_gpus: 0, requested_cpus: 8, allocated_cpus: 8, allocated_memory_mib: 16384, nodes: [cpu.name], assigned_cards: [],
        }, { id: 'job-queued', name: 'Waiting job', state: 'PENDING', partition: 'cpu', reason: 'Resources', requested_gpus: 0,
          allocated_gpus: null, requested_cpus: 4, nodes: [], submitted_at: now - 3 * 3600 - 60,
        }, { id: 'job-wait', name: 'Queued training', state: 'PENDING', user: 'user3', partition: 'training', reason: 'Resources',
          requested_gpus: 4, requested_cpus: 32, requested_memory_mib: 131072, nodes: [], submitted_at: null,
        }];
        window.sample = { enabled: true, state: 'ok', cluster: clusters[0], collected_at: now,
          sources: { nodes: { state: 'ok', at: now } }, jobs_complete: true, features: { idle: true },
          summary: { nodes: 65, total_gpus: 512, allocated_gpus: 192, compute_pct: 64, compute_sampled: 448, running: 2, pending: 2,
            total_memory_mib: 64 * 2097152, allocated_memory_mib: 64 * 524288 },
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
      // With this many nodes the heatmap is compact: one rack per row, small squares without digits, readings in the tooltip.
      assert.equal(await page.locator('.slurm-map.compact.inline.rack').count(), 1);
      assert.equal(await page.locator('.slurm-map').evaluate(node => node.style.getPropertyValue('--slurm-rack')), '8');
      assert.equal(await page.locator('#view .slurm-cell[data-index="2"]').first().textContent(), '');
      assert.match(await page.locator('#view .slurm-cell[data-index="2"]').first().getAttribute('title'), /#2 · .*87%/);
      assert.equal(await page.locator('.pai-node-tile-head .pai-chip').count(), 0);
      assert.equal(await page.locator('.slurm-map .pai-legend i.mem').count(), 0);
      // Compact blocks drop the prefix the node names share; the full name stays in the tooltip.
      assert.equal(await page.locator('.slurm-node-name').first().textContent(), '0');
      assert.match(await page.locator('.slurm-node-name').first().getAttribute('title'), /^accelerator-execution-node-0 · .* 3 \/ 8$/);
      // The squares are the count; the figure itself is only in the tooltip.
      assert.equal(await page.locator('.slurm-map .slurm-node-count').count(), 0);
      assert.equal(await page.locator('.slurm-node-group h4').first().textContent(), 'Physical node 1');
      // A node whose state needs attention keeps the same block height: its border and name change colour, the text is in the tooltip and the legend.
      await page.evaluate(() => { window.sample.nodes[5].state = 'IDLE+DRAIN'; return window.draw('overview'); });
      assert.equal(await page.locator('.slurm-map .pai-node-tile.alert-warn').count(), 1);
      assert.equal(await page.locator('.slurm-map .pai-chip').count(), 0);
      assert.match(await page.locator('.pai-node-tile.alert-warn .slurm-node-name').getAttribute('title'), locale === 'zh' ? /停止调度（IDLE\+DRAIN）$/ : /Draining（IDLE\+DRAIN）$/);
      assert.match(await page.locator('.slurm-map .pai-legend i.slurm-alert-key.warn').locator('..').textContent(), locale === 'zh' ? /^停止调度$/ : /^Draining$/);
      assert.equal(await page.locator('.pai-node-tile').evaluateAll(tiles => new Set(tiles.map(tile => tile.offsetHeight)).size), 1);
      // While a job is pointed at, that node steps back with the rest: its warning colour turns grey.
      const edge = () => page.locator('.pai-node-tile.alert-warn').evaluate(node => getComputedStyle(node).borderTopColor);
      const warned = await edge();
      await page.locator('#slurmJobs [data-job="job-ppu"]').hover();
      await page.waitForTimeout(300);
      assert.notEqual(await edge(), warned);
      await page.mouse.move(0, 0);
      await page.waitForTimeout(300);
      assert.equal(await edge(), warned);
      await page.evaluate(() => { window.sample.nodes[5].state = 'MIXED'; return window.draw('overview'); });
      assert.equal(await page.locator('.slurm-map .pai-legend i.slurm-alert-key').count(), 0);
      // Cards of a job with an idle notice carry a ring, in the heatmap and in the job panel, and the legends say so.
      assert.equal(await page.locator('.slurm-map .slurm-cell.idle').count(), 2);
      assert.equal(await page.locator('.slurm-map .pai-legend i.slurm-idle-key').count(), 1);
      assert.equal(await page.locator('.slurm-map .pai-legend i.slurm-free-key').count(), 0);
      assert.equal(await page.locator('.slurm-map .pai-legend i.slurm-meter-key').count(), 1);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      // Running and queued jobs share one panel under the heatmap: one block per job, one square per card.
      assert(await page.evaluate(() => {
        const [map, jobs] = document.querySelector('.slurm-stage').children;
        return !!map.querySelector('.pai-node-grid') && jobs.id === 'slurmJobs';
      }));
      assert.equal(await page.locator('#slurmQueue').count(), 0);
      assert.match(await page.locator('.slurm-kpis').textContent(), /32 \/ 128 TiB/);
      const board = page.locator('#slurmJobs');
      const running = board.locator('.slurm-lane').nth(0);
      const queued = board.locator('.slurm-lane').nth(1);
      assert.deepEqual(await running.locator('.slurm-job').evaluateAll(tiles => tiles.map(tile => tile.dataset.job)), ['job-ppu', 'job-cpu']);
      assert.equal(await running.locator('[data-job="job-ppu"] .slurm-squares i').count(), 2);
      assert.equal(await running.locator('[data-job="job-ppu"] .slurm-squares-node').count(), 2);
      assert.match(await running.locator('[data-job="job-ppu"]').getAttribute('title'), /accelerator-execution-node-\[0-1\]/);
      assert.equal(await running.locator('[data-job="job-ppu"] .slurm-squares i.unknown').count(), 0);
      assert.equal(await running.locator('[data-job="job-ppu"] .slurm-squares i.idle').count(), 2);
      assert.equal(await running.locator('[data-job="job-ppu"] .pai-chip').count(), 0);
      assert.match(await running.locator('[data-job="job-ppu"]').getAttribute('title'), locale === 'zh' ? /闲置告警/ : /Idle warning/);
      assert.equal(await running.locator('[data-job="job-ppu"] .slurm-job-flag').count(), 1);
      assert.equal(await running.locator('[data-job="job-cpu"] .slurm-job-flag').count(), 0);
      // The job panel's legend only adds what the heatmap legend above it has not explained.
      assert.deepEqual(await board.locator('.pai-legend i').evaluateAll(keys => keys.map(key => key.className)), ['slurm-wait-key']);
      assert.match(await running.locator('[data-job="job-ppu"]').textContent(), /<img src=x onerror=alert\(1\)>/);
      assert.equal(await board.locator('img').count(), 0);
      assert.equal(await running.locator('[data-job="job-cpu"] .slurm-squares').count(), 0);
      assert.match(await running.locator('[data-job="job-cpu"] .slurm-job-usage').textContent(), /^8 (核|cores) · 16 GiB$/);
      assert.deepEqual(await queued.locator('.slurm-job.pending').evaluateAll(tiles => tiles.map(tile => tile.dataset.job)), ['job-queued', 'job-wait']);
      assert.equal(await queued.locator('[data-job="job-wait"] .slurm-squares i.wait').count(), 4);
      assert.match(await queued.locator('[data-job="job-wait"]').getAttribute('title'), locale === 'zh' ? /等待资源/ : /Waiting for resources/);
      // How long a job has waited is shown only when its submit time is known.
      assert.match(await queued.locator('[data-job="job-wait"] .slurm-job-wait').textContent(), locale === 'zh' ? /^等待资源$/ : /^Waiting for resources$/);
      assert.match(await queued.locator('[data-job="job-queued"] .slurm-job-wait').textContent(), locale === 'zh' ? /^等待资源\s·\s3 小时$/ : /^Waiting for resources\s·\s3h$/);
      // Each node block carries its CPU and memory allocation.
      const meters = page.locator('.pai-node-tile').first().locator('.slurm-meter');
      assert.equal(await meters.count(), 2);
      assert.match(await meters.nth(0).getAttribute('title'), /CPU 30 \/ 128/);
      assert.match(await meters.nth(1).getAttribute('title'), /0\.5 \/ 2 TiB/);
      // Pointing at a job marks its nodes and cards and fades the rest; leaving restores them.
      const faded = selector => page.locator(selector).first().evaluate(node => getComputedStyle(node).opacity !== '1');
      await running.locator('[data-job="job-ppu"]').hover();
      await page.waitForTimeout(300);
      assert.equal(await faded('.slurm-cell[data-job="job-ppu"]'), false);
      assert.equal(await faded('.pai-node-tile[data-jobs]'), false);
      assert.equal(await faded('.pai-node-tile[data-jobs] .slurm-cell:not([data-job])'), true);
      assert.equal(await faded('.pai-node-tile:not([data-jobs])'), true);
      assert.equal(await faded('#slurmJobs [data-job="job-cpu"]'), true);
      // What steps back is one grey: utilization colours and the idle ring go with it; the hovered job keeps both.
      const tint = (selector, name) => page.locator(selector).first().evaluate((node, name) => getComputedStyle(node).getPropertyValue(name).trim(), name);
      assert.match(await tint('.pai-node-tile:not([data-jobs]) .slurm-cell.measured', '--util-color'), /^color-mix\(/);
      assert.match(await tint('.pai-node-tile:not([data-jobs])', '--slurm-idle'), /^color-mix\(/);
      assert.doesNotMatch(await tint('.slurm-cell[data-job="job-ppu"]', '--slurm-idle'), /^color-mix\(/);
      await page.evaluate(() => window.draw('overview', null, true));
      assert.equal(await faded('.pai-node-tile:not([data-jobs])'), true);
      await page.mouse.move(0, 0);
      await page.waitForTimeout(300);
      assert.equal(await faded('.pai-node-tile:not([data-jobs])'), false);
      assert.equal(await faded('#slurmJobs [data-job="job-cpu"]'), false);
      // After a background refresh a job that started slides into the running lane and one that ended fades out in place.
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      await page.evaluate(() => {
        window.before = structuredClone(window.sample);
        const node = window.sample.nodes[2].name;
        Object.assign(window.sample.jobs.find(job => job.id === 'job-wait'), {
          state: 'RUNNING', allocated_gpus: 4, nodes: [node], assigned_cards: [2, 3, 4, 5].map(index => ({ node, index })) });
        window.sample.jobs = window.sample.jobs.filter(job => job.id !== 'job-cpu');
        return window.draw('overview', null, true);
      });
      assert.equal(await running.locator('[data-job="job-wait"] .slurm-squares i:not(.wait)').count(), 4);
      assert.equal(await page.locator('.slurm-cell[data-job="job-wait"]').count(), 4);
      assert(await running.locator('[data-job="job-wait"]').evaluate(tile => tile.getAnimations().length > 0));
      assert.equal(await board.locator('.slurm-job-ghost').count(), 1);
      await page.waitForFunction(() => !document.querySelector('.slurm-job-ghost'));
      await page.evaluate(() => { window.sample = window.before; return window.draw('overview'); });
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
      // A small cluster keeps the roomy cells with digits and the memory bar. Only a node state that needs attention gets a chip.
      await page.evaluate(() => {
        window.every = window.sample.nodes;
        window.sample.nodes = [...window.every.slice(0, 8), window.every.at(-1)];
        Object.assign(window.sample.nodes[3], { allocated_gpus: 0, allocated_cpus: 0, allocated_memory_mib: 0 });
        window.sample.nodes[2].state = 'IDLE+DRAIN';
        return window.draw('overview');
      });
      const tiles = page.locator('.pai-node-tile');
      assert.equal(await page.locator('.slurm-map.compact').count(), 0);
      assert.equal(await page.locator('.pai-node-tile-head .pai-chip').count(), 1);
      assert.match(await tiles.nth(2).locator('.pai-chip.warn').textContent(), locale === 'zh' ? /^停止调度$/ : /^Draining$/);
      assert.equal(await tiles.nth(2).locator('.pai-chip').getAttribute('title'), 'IDLE+DRAIN');
      assert.equal(await page.locator('.slurm-node-name').first().textContent(), 'accelerator-execution-node-0');
      // A node with nothing allocated shows its unused cards as empty slots; a card that is busy anyway keeps its reading.
      assert.equal(await tiles.nth(3).locator('.slurm-cell.free').count(), 1);
      assert.equal(await page.locator('.slurm-map .pai-legend i.slurm-free-key').count(), 1);
      assert.equal(await page.locator('.slurm-map .pai-legend i.slurm-meter-key').count(), 0);
      assert.equal(await page.locator('.slurm-map .pai-legend i.mem').count(), 1);
      assert.equal(await tiles.nth(0).locator('.slurm-cell').nth(1).textContent(), '—');
      assert.equal(await tiles.nth(0).locator('.slurm-meter').count(), 2);
      assert.equal(await tiles.nth(3).locator('.slurm-meter').count(), 0);
      assert.equal(await tiles.nth(0).locator('.slurm-cell').first().textContent(), '0');
      assert.equal(await tiles.nth(3).locator('.slurm-cell').first().textContent(), '');
      assert.match(await tiles.nth(3).locator('.slurm-cell').first().getAttribute('title'), /0\.0\s?%|0%/);
      assert.equal(await tiles.nth(3).locator('.slurm-cell').nth(2).textContent(), '87');
      assert.equal(await page.locator('.slurm-kpis').evaluate(node => new Set([...node.querySelectorAll('.v')].map(v => parseFloat(getComputedStyle(v).fontSize).toFixed(1))).size), 1);
      assert.equal(await page.locator('.slurm-kpis .v').evaluateAll(nodes => nodes.filter(v => v.getClientRects().length && v.scrollHeight > 32).length), 0);
      await page.evaluate(() => {
        Object.assign(window.sample.nodes[3], { allocated_gpus: 3, allocated_cpus: 30, allocated_memory_mib: 524288 });
        window.sample.nodes[2].state = 'MIXED';
        window.sample.nodes = window.every;
        return window.draw('nodes');
      });
      // A cluster without hardware groups shows no group column or field.
      await page.evaluate(() => {
        window.groups = window.sample.nodes.map(node => node.group);
        window.sample.nodes.forEach(node => { delete node.group; });
        return window.draw('nodes');
      });
      assert.equal(await page.locator('thead th').count(), 6);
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
      console.log(`PASS ${locale} ${theme} ${width}px: topology, job board, job filters, safe text, per-card history, optional tabs and selected cluster`);
      await page.close();
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
