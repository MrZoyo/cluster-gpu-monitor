// Fixture-only browser coverage for the Slurm view and explicit cluster selection.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { moduleScripts } = require('./frontend_scripts.cjs');
const web = path.resolve(__dirname, '../web');

(async () => {
  const browser = await chromium.launch({
    headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
  });
  try {
    for (const [locale, width, theme] of [['zh', 390, 'light'], ['en', 1440, 'dark']]) {
      // A fixed browser timezone, so that the finished-jobs page can be checked against the server's reporting timezone.
      const page = await browser.newPage({ viewport: { width, height: 900 }, timezoneId: 'Europe/Berlin' });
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
            index, model: 'PPU-A1', sampled_at: now, compute_pct: index === 0 ? 0 : index === 1 ? null : 87,
            memory_used_mib: index === 1 ? null : 1024, memory_total_mib: 144 * 1024,
          })),
        }));
        const cpu = { name: 'cpu-node', state: 'ALLOCATED', partitions: ['cpu'], total_gpus: 0, allocated_gpus: 0, total_cpus: 16, allocated_cpus: 16, cards: [] };
        const jobs = [{ id: 'job-ppu', name: '<img src=x onerror=alert(1)>', state: 'RUNNING', user: 'user1',
          partition: 'training', started_at: now - 60, requested_gpus: 2, allocated_gpus: 2, nodes: gpuNodes.slice(0, 2).map(node => node.name),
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
          docs: { guide: './help/cluster.html#guide', queue: './help/cluster.html#queue', idle: './help/cluster.html#idle', accounting: './help/cluster.html#accounting' },
        };
        // 2026-12-08 15:30 UTC is already 12-09 00:30 in Tokyo but still 12-08 16:30 in Berlin.
        const ended = Date.UTC(2026, 11, 8, 15, 30) / 1000;
        const finished = (id, allocation, name, user, minutes, state, gpus, partition = 'training') => ({ id, allocation_id: allocation, name, user,
          account: 'acct-' + user, partition, qos: 'normal', state, started_at: ended - minutes * 60 - 3600, ended_at: ended - minutes * 60,
          elapsed_s: 3600, allocated_gpus: gpus });
        window.finished = { state: 'partial', truncated: true, timezone: 'Asia/Tokyo', jobs: [
          finished('801', 'a801', 'Sweep #02', 'user1', 0, 'COMPLETED', 2), finished('800', 'a800', 'Sweep #01', 'user1', 10, 'FAILED', 2),
          finished('790', 'a790', '<img src=x onerror=alert(1)>', 'user2', 30, 'TIMEOUT', 4),
          // A requeued job: the same job ID with two allocations stays two rows.
          finished('700', 'a700-1', 'Requeued run', 'user3', 60, 'COMPLETED', 1, 'cpu'), finished('700', 'a700-0', 'Requeued run', 'user3', 2 * 1440, 'CANCELLED', 1, 'cpu'),
        ] };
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
          slurmHistory: async () => structuredClone(window.finished),
          slurmRanking: async (id, window) => {
            globalThis.calls.push(['ranking', id, window]);
            return { state: 'partial', coverage: { state: 'partial', through: now - 60, truncated: true },
              latest_query: { omitted: 7, card_rows_omitted: 1 }, users: [{ name: 'user1', gpu_hours: 5.4 }, { name: 'user1', gpu_hours: 1.5 }],
              accounts: [{ name: 'acct-user1', gpu_hours: 6.9 }], omitted: 2, conflicts: 1, timezone: 'Asia/Shanghai', since: now - 86400, until: now };
          },
        };
      }, { locale, theme });
      for (const name of ['refresh.js', ...moduleScripts('components'), 'modules.js', 'home.js', ...moduleScripts('slurm')]) {
        await page.addScriptTag({ path: path.join(web, 'js', name) });
      }
      assert.deepEqual(await page.evaluate(() => Object.keys(SlurmUI).sort()), ['homeCard', 'href', 'render', 'site']);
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
      // Group names: the full name is the tooltip and the heading's accessible name. Where the name sits in a column at the start of
      // each row (a heatmap panel at least 560px wide), a long one is shortened; above its grid (phone) it shows in full.
      const groupLabels = () => page.locator('.slurm-map').evaluate(map => ({
        mapWidth: map.getBoundingClientRect().width, inner: map.clientWidth - parseFloat(getComputedStyle(map).paddingLeft) - parseFloat(getComputedStyle(map).paddingRight),
        column: parseFloat(getComputedStyle(map.querySelector('.slurm-node-group')).gridTemplateColumns),
        tile: map.querySelector('.pai-node-tile').getBoundingClientRect().width,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        labels: [...map.querySelectorAll('.slurm-node-group h4')].map(head => ({
          shown: head.innerText, title: head.title, name: head.getAttribute('aria-label') || head.textContent,
          fits: head.scrollWidth <= head.clientWidth, right: head.getBoundingClientRect().right,
        })),
      }));
      const groupsOf = names => page.evaluate(names => {
        window.sample.nodes.forEach((node, n) => { if (node.total_gpus) node.group = names[Math.floor(n / 8)]; });
        return window.draw('overview');
      }, names);
      const checkGroups = async (names, expected, state) => {
        const seen = await groupLabels();
        const info = `${state}: ${JSON.stringify(seen)}`;
        assert.deepEqual(seen.labels.map(label => label.title), names, info);
        assert.deepEqual(seen.labels.map(label => label.name), names, info);
        assert.deepEqual(seen.labels.map(label => label.shown), expected, info);
        assert.equal(new Set(expected).size, names.length, info);
        assert(seen.labels.every(label => label.fits && label.right <= width), info);
        assert(seen.overflow <= 0, info);
        return seen;
      };
      // Eight long names in pairs that differ only in the last digit (fictional): the shared prefix goes, both rows of a pair stay apart.
      const long = ['sn_k7m52qa4x01', 'sn_k7m52qa4x02', 'sn_p3t52ub9d01', 'sn_p3t52ub9d02', 'sn_w8c52he1n01', 'sn_w8c52he1n02', 'sn_z5r52yo6f01', 'sn_z5r52yo6f02'];
      const short = ['rack-a', 'rack-b', 'rack-c', 'rack-d', 'rack-e', 'rack-f', 'rack-g', 'rack-h'];
      const physical = Array.from({ length: 8 }, (_, n) => `Physical node ${n + 1}`);
      if (width < 560) {
        await checkGroups(physical, physical, 'phone');
        await groupsOf(long);
        await checkGroups(long, long, 'phone, long names');
        await groupsOf(short);
        await checkGroups(short, short, 'phone, short names');
      } else {
        // Half-width heatmap beside the jobs (the page as wide as the site's at this window size, about 620px for the map),
        // then a full-width one in the stacked layout.
        for (const [size, half] of [[width, true], [1100, false]]) {
          await page.setViewportSize({ width: size, height: 900 });
          await page.evaluate(() => { document.getElementById('view').style.maxWidth = 'none'; });
          await groupsOf(physical);
          const { mapWidth, inner } = await groupLabels();
          assert(half ? inner >= 560 && mapWidth < 700 : mapWidth > 1000, `map width ${mapWidth} (${inner} inside) at ${size}px`);
          // Short names show in full in the narrow 46px column.
          await groupsOf(short);
          const narrow = await checkGroups(short, short, `${size}px, short names`);
          assert.equal(narrow.column, 46, JSON.stringify(narrow));
          // The common part of these names is a whole word and the rest is one character, so they are shortened in the middle instead.
          await groupsOf(physical);
          const middle = await checkGroups(physical, physical.map(name => name.replace('Physical node ', 'Physi…node ')), `${size}px, middle cut`);
          await groupsOf(long);
          const wide = await checkGroups(long, long.map(name => name.slice(3)), `${size}px, long names`);
          assert(wide.column > 46 && wide.column <= 86 && middle.column <= 86, JSON.stringify([wide.column, middle.column]));
          assert(wide.tile >= narrow.tile - (wide.column - narrow.column) / 4 - 1, JSON.stringify([narrow.tile, wide.tile]));
        }
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => { document.getElementById('view').style.maxWidth = '1280px'; });
      }
      await groupsOf(physical);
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
        const [map, jobs] = document.querySelector('.slurm-stage > .slurm-pair').children;
        return !!map.querySelector('.pai-node-grid') && jobs.id === 'slurmJobs';
      }));
      assert.equal(await page.locator('#slurmQueue').count(), 0);
      assert.match(await page.locator('.slurm-kpis').textContent(), /32 \/ 128 TiB/);
      // The header reads like the PAI one: the compute mean on cards held by jobs, then the cluster-wide utilization.
      assert.deepEqual(await page.locator('.slurm-kpis .kpi').evaluateAll(cells => cells.slice(1, 3).map(cell => cell.textContent)),
        locale === 'zh' ? ['0%计算均值（作业）', '64%集群利用率'] : ['0%Compute mean (jobs)', '64%Cluster utilization']);
      assert.equal(await page.locator('.slurm-kpis .kpi').count(), 7);
      // Placement is known, but a reading from the previous job remains a physical reading only.
      await page.evaluate(() => {
        Object.assign(window.sample.nodes[0].cards[0], { compute_pct: 95, job_sample: false });
        window.sample.nodes[1].cards[0].sampled_at -= 90; // Older API, no job_sample.
        return window.draw('overview');
      });
      assert.match(await page.locator('.slurm-kpis .kpi').nth(1).textContent(), /^—/);
      assert.equal(await page.locator('#slurmJobs [data-job="job-ppu"] .slurm-squares i.unknown').count(), 2);
      assert.match(await page.locator('.slurm-cell[data-job="job-ppu"]').first().getAttribute('title'), /95%.*(未计入|excluded)/);
      await page.evaluate(() => window.draw('job', 'job-ppu'));
      assert.doesNotMatch(await page.locator('.slurm-table').textContent(), /95%|1\.0 \/ 144/);
      await page.evaluate(() => {
        delete window.sample.nodes[0].cards[0].job_sample;
        window.sample.nodes[0].cards[0].compute_pct = 0;
        window.sample.nodes[1].cards[0].sampled_at += 90;
        return window.draw('overview');
      });
      // A card that still shows load with no job on it (its job has just ended) gets one line of explanation in the job panel.
      assert.equal(await page.locator('.slurm-stray').count(), 0);
      await page.evaluate(() => { window.sample.nodes[5].allocated_gpus = 0; window.sample.nodes[0].cards[0].compute_pct = 5; return window.draw('overview'); });
      // Two cards are held by a job, reading 5% and 0%: the mean keeps one decimal below 10%.
      assert.match(await page.locator('.slurm-kpis .kpi').nth(1).textContent(), /^2\.5%/);
      assert.match(await page.locator('#slurmJobs .slurm-stray').textContent(), locale === 'zh' ? /^6 张未分配的卡仍有读数/ : /^6 unallocated cards still show load/);
      assert.match(await page.locator('.slurm-map [data-refresh-key="accelerator-execution-node-5"] .slurm-cell.measured:not(.cold)').first().getAttribute('title'),
        locale === 'zh' ? /未分配 · 读数取自稍早/ : /Not allocated · Readings cover/);
      await page.evaluate(() => { window.sample.nodes[5].allocated_gpus = 3; window.sample.nodes[0].cards[0].compute_pct = 0; return window.draw('overview'); });
      assert.equal(await page.locator('.slurm-stray').count(), 0);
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
      // Lane captions count the listed rows; when a push left jobs out they lead with the true totals.
      const caption = lane => lane.locator('.slurm-lane-head .slurm-muted').textContent();
      assert.equal(await caption(running), locale === 'zh' ? '2 个作业 · 2 卡' : '2 jobs · 2 cards');
      assert.equal(await caption(queued), locale === 'zh' ? '2 个作业 · 申请 4 卡' : '2 jobs · 4 cards requested');
      await page.evaluate(() => {
        window.kept = structuredClone(window.sample);
        window.sample.jobs = window.sample.jobs.filter(job => job.state === 'RUNNING');
        window.sample.sources.jobs = { state: 'ok', at: window.sample.collected_at, omitted: 18010, running: 16010, pending: 2000 };
        return window.draw('overview');
      });
      assert.equal(await caption(running), locale === 'zh' ? '16,010 个作业 · 列出 2 个 · 2 卡' : '16,010 jobs · 2 listed · 2 cards');
      assert.equal(await caption(queued), locale === 'zh' ? '2,000 个作业 · 列出 0 个 · 申请 0 卡' : '2,000 jobs · 0 listed · 0 cards requested');
      assert.equal(await queued.locator('.note').textContent(), locale === 'zh' ? '排队的 2,000 个作业未列出' : '2,000 queued jobs not listed');
      await page.evaluate(() => window.draw('jobs'));
      await page.locator('.slurm-filters select').filter({ has: page.locator('option[value="pending"]') }).selectOption('pending');
      assert.equal(await page.locator('.slurm-job-results tbody tr').count(), 0);
      assert.match(await page.locator('.slurm-job-results').textContent(),
        locale === 'zh' ? /列出的作业里没有符合条件的。/ : /No matching jobs among those listed\./);
      await page.locator('.slurm-filters select').filter({ has: page.locator('option[value="pending"]') }).selectOption('');
      await page.evaluate(() => { window.sample = window.kept; return window.draw('overview'); });
      assert.equal(await board.locator('img').count(), 0);
      assert.equal(await running.locator('[data-job="job-cpu"] .slurm-squares').count(), 0);
      assert.match(await running.locator('[data-job="job-cpu"] .slurm-job-usage').textContent(), /^8 (核|cores) · 16 GiB$/);
      assert.deepEqual(await queued.locator('.slurm-job.pending').evaluateAll(tiles => tiles.map(tile => tile.dataset.job)), ['job-queued', 'job-wait']);
      assert.equal(await queued.locator('[data-job="job-wait"] .slurm-squares i.wait').count(), 4);
      assert.match(await queued.locator('[data-job="job-wait"]').getAttribute('title'), locale === 'zh' ? /等待资源/ : /Waiting for resources/);
      // How long a job has waited is shown only when its submit time is known.
      // The queue reason and the time waited sit on separate lines, so a wrapped line never starts with "·".
      assert.deepEqual(await queued.locator('[data-job="job-wait"] .slurm-job-wait').allTextContents(), [locale === 'zh' ? '等待资源' : 'Waiting for resources']);
      assert.deepEqual(await queued.locator('[data-job="job-queued"] .slurm-job-wait').allTextContents(),
        locale === 'zh' ? ['等待资源', '已等 3 小时'] : ['Waiting for resources', 'waited 3h']);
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
      // Every figure stays on one 32px line, including the ones with a smaller "/ total" or unit.
      assert.equal(await page.locator('.slurm-kpis .v').evaluateAll(nodes => nodes.filter(v => v.getClientRects().length && v.getBoundingClientRect().height > 32.5).length), 0);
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
      // The two per-card charts form one group; each canvas is exactly as wide as its own cell, also after resizes and a background refresh.
      assert.deepEqual(await page.locator('.slurm-plot').evaluateAll(plots => plots.map(plot => plot.dataset.chartGroup)), ['slurm-cards', 'slurm-cards']);
      const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 60)))));
      const plotFit = async () => {
        await settle();
        return page.locator('.slurm-plot').evaluateAll(plots => plots.map(plot => {
          const canvas = plot.querySelector('canvas');
          return [Math.round(plot.getBoundingClientRect().width), canvas ? Math.round(canvas.getBoundingClientRect().width) : -1];
        }));
      };
      const fits = async label => {
        const sizes = await plotFit();
        assert(sizes.length === 2 && sizes.every(([box, canvas]) => box > 0 && box === canvas), `${label}: ${JSON.stringify(sizes)}`);
        return sizes;
      };
      await page.evaluate(() => window.draw('node', 'accelerator-execution-node-0'));
      assert.equal(await page.locator('.slurm-plot').count(), 2);
      const sideBySide = await fits('node detail');
      if (width >= 1440) assert(sideBySide[0][0] < 700, 'the two charts share one row');
      // Rows of the per-card table carry the curve they light up, with a swatch in the curve's colour.
      assert.equal(await page.locator('tr.slurm-card-row[data-series="#0"][tabindex="0"] .slurm-card-swatch').count(), 1);
      if (width >= 1440) {
        for (const size of [2000, 1000, 1700, 700, 1440]) {
          await page.setViewportSize({ width: size, height: 900 });
          await fits(`node detail at ${size}px`);
        }
        await page.evaluate(() => window.draw('node', 'accelerator-execution-node-0', true));
        await fits('node detail after a background refresh');
        await page.evaluate(() => window.draw('job', 'job-ppu'));
        await fits('job detail');
      }
      await page.evaluate(() => window.draw('job', 'job-ppu'));
      await page.locator('.slurm-panel select').selectOption('accelerator-execution-node-1');
      await page.waitForFunction(() => window.calls.at(-1)?.[2]?.node === 'accelerator-execution-node-1');
      await page.evaluate(() => { window.sample.features.history = true; window.sample.features.ranking = true; });

      // Finished jobs: summary, timeline and a list grouped by day in the server's reporting timezone.
      await page.evaluate(() => window.draw('history'));
      const list = page.locator('.slurm-h-table');
      assert.equal(await list.locator('thead th').count(), 8);
      assert.match(await page.locator('.slurm-h-scope').textContent(), locale === 'zh' ? /仅显示最新 5 条.*Asia\/Tokyo/ : /Showing the latest 5 only.*Asia\/Tokyo/);
      assert.equal(await page.locator('.slurm-h-head .pai-chip.warn[title="partial"]').count(), 1);
      assert.deepEqual(await list.locator('.slurm-h-date').allTextContents(), ['12-09', '12-08', '12-07']);
      assert.equal(await list.locator('tbody tr[data-hjobs]').first().locator('td').last().textContent(), '00:20–00:30');
      // Two runs of one sweep fold into a batch row that opens in place; the requeued job keeps one row per allocation.
      const batch = list.locator('tr.slurm-h-batch');
      assert.equal(await batch.count(), 1);
      assert.match(await batch.textContent(), /Sweep\s*×2/);
      await batch.locator('button.slurm-h-toggle').click();
      assert.equal(await list.locator('tr.slurm-h-child').count(), 2);
      assert.equal(await list.locator('button.slurm-h-toggle').getAttribute('aria-expanded'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('slurm-h-toggle')), true);
      const keys = await page.locator('.slurm-h-table tbody tr[data-refresh-key]').evaluateAll(rows => rows.map(row => row.dataset.refreshKey));
      assert.equal(new Set(keys).size, keys.length);
      assert.equal(await list.locator('tr[data-hjobs="|a700-1|"]').count(), 1);
      assert.match(await list.textContent(), /<img src=x onerror=alert\(1\)>/);
      assert.equal(await page.locator('.slurm-h-list img, .slurm-h-time img').count(), 0);
      if (width >= 760) {
        // Timeline: one bar per allocation; hovering a bar shows its tooltip and lights its row.
        assert.equal(await page.locator('.slurm-h-bar').count(), 5);
        // The window follows the records (two days here, cut at the oldest end because the list is truncated):
        // a date at each midnight and clock times in between, none of them outside the plot.
        const ticks = await page.locator('.slurm-h-ticks span').evaluateAll(spans => spans.map(span => [span.textContent, span.className]));
        assert.deepEqual(ticks.filter(([, cls]) => cls.includes('day')).map(([text]) => text), ['12-08', '12-09']);
        assert(ticks.length >= 6 && ticks.filter(([, cls]) => !cls.includes('day')).every(([text]) => /^\d\d:00$/.test(text)), JSON.stringify(ticks));
        assert(await page.locator('.slurm-h-ticks').evaluate(box => [...box.children].every(span =>
          span.getBoundingClientRect().right <= box.getBoundingClientRect().right + 1)));
        // The oldest record started before the window (which begins where it ended), so its bar is cut at the left edge.
        assert.deepEqual(await page.locator('.slurm-h-bar.cut').evaluateAll(bars => bars.map(bar => bar.dataset.hjob)), ['a700-0']);
        await page.locator('.slurm-h-bar[data-hjob="a790"]').hover();
        await page.waitForTimeout(250);
        assert.equal(await page.locator('.slurm-h-tip').isVisible(), true);
        assert.notEqual(await list.locator('tr[data-hjobs="|a790|"] td').first().evaluate(td => getComputedStyle(td).backgroundColor), 'rgba(0, 0, 0, 0)');
        await page.mouse.move(0, 0);
      } else assert.equal(await page.locator('.slurm-h-timeline').isVisible(), false);
      // Filtering by end state keeps the full total next to the filtered count.
      await page.locator('.slurm-h-seg button[data-focus="state:FAILED"]').click();
      assert.match(await page.locator('.slurm-h-figs .kpi').first().locator('.v').textContent(), /^1 \/ 5$/);
      await page.locator('.slurm-h-seg button[data-focus="state:"]').click();
      // Without a timezone from the server the page uses the browser's own and says so.
      await page.evaluate(() => { delete window.finished.timezone; return window.draw('history'); });
      assert.match(await page.locator('.slurm-h-scope').textContent(), /Europe\/Berlin/);
      assert.deepEqual(await page.locator('.slurm-h-date').allTextContents(), ['12-08', '12-06']);
      assert.equal(await page.locator('.slurm-h-table tbody tr[data-hjobs]').first().locator('td').last().textContent(), '16:20–16:30');

      // Ranking: a bar per user, one decimal, distinct rows even for repeated names, the basis behind the accounting link.
      await page.evaluate(() => window.draw('ranking'));
      const users = page.locator('.slurm-rank-board.users .slurm-rank-row');
      assert.equal(await users.count(), 2);
      assert.deepEqual(await users.locator('.slurm-rank-hours').allTextContents(), ['5.4', '1.5']);
      const rankKeys = await users.evaluateAll(rows => rows.map(row => row.dataset.refreshKey));
      assert.notEqual(rankKeys[0], rankKeys[1]);
      assert.match(await page.locator('.slurm-rank .pai-rank-range').textContent(), locale === 'zh' ? /北京时间/ : /Asia\/Shanghai/);
      assert.match(await page.locator('.slurm-rank-notes').textContent(), locale === 'zh' ? /3 条分配记录未计入/ : /3 allocation records omitted/);
      assert.match(await page.locator('.slurm-rank .slurm-note').textContent(), locale === 'zh' ? /截断.*省略 7 条.*1 条可能占卡/ : /Truncated.*omitted 7 rows.*among them: 1/);
      assert.match(await page.locator('.slurm-rank .pai-rank-range').textContent(), /记账截至|Accounting through/);
      assert.equal(await page.locator('.slurm-rank-notes a.slurm-doc[href="./help/cluster.html#accounting"]').count(), 1);
      assert.equal(await page.locator('.slurm-rank .pai-seg.period button[aria-pressed="true"]').getAttribute('data-refresh-key'), 'win:week');
      await page.locator('.slurm-rank .pai-seg.period button[data-refresh-key="win:last_week"]').click();
      await page.waitForFunction(() => window.calls.at(-1)?.[2] === 'last_week');
      await page.waitForFunction(() => document.querySelector('.slurm-rank .pai-seg.period button[aria-pressed="true"]')?.dataset.refreshKey === 'win:last_week');
      await page.evaluate(() => {
        window.rankBefore = API.slurmRanking;
        API.slurmRanking = async () => ({ users: [], accounts: [], coverage: { state: 'unknown' } });
        return window.draw('ranking');
      });
      assert.match(await page.locator('.slurm-rank .pai-rank-stat.total b').textContent(), /^—$/);
      assert.match(await page.locator('.slurm-rank > .slurm-note').textContent(), /无法确认|unknown/);
      await page.evaluate(() => { API.slurmRanking = window.rankBefore; });

      // Documentation links: only https:// or same-site paths are drawn; anything else, or no docs at all, draws nothing.
      const docLinks = () => page.locator('.slurm-scope .slurm-doc').evaluateAll(links => links.map(link => [link.dataset.refreshKey, link.getAttribute('href'), link.target, link.rel]));
      await page.evaluate(() => window.draw('overview'));
      assert.deepEqual((await docLinks()).filter(([key]) => key === 'doc:queue').length, 2, 'queue link next to the queued lane and in the footer');
      assert.equal(await page.locator('.slurm-lane[data-refresh-key="pending"] .slurm-doc').getAttribute('href'), './help/cluster.html#queue');
      assert.deepEqual((await page.locator('.slurm-docs .slurm-doc').evaluateAll(links => links.map(link => link.dataset.refreshKey))), ['doc:guide', 'doc:queue', 'doc:idle', 'doc:accounting']);
      assert(((await docLinks())).every(([, , target, rel]) => target === '_blank' && rel === 'noopener noreferrer'));
      const good = ['./help/cluster.html#guide', '/docs/slurm', 'https://docs.example.org/slurm#queue'];
      const bad = ['//evil.example/x', '/\\evil.example', 'http://docs.example.org/', 'javascript:alert(1)', 'data:text/html,x', 'https://',
        ' ./help/cluster.html', './help/cluster.html ', './a b', './a\tb', './a\u0007', 'help/cluster.html', '#guide', 'HTTPS:/x'];
      const drawn = await page.evaluate(async ([good, bad]) => {
        const result = {};
        for (const url of [...good, ...bad]) {
          window.sample.docs = { guide: url };
          await window.draw('jobs');
          result[url] = [...document.querySelectorAll('.slurm-scope .slurm-doc')].map(link => link.getAttribute('href'));
        }
        return result;
      }, [good, bad]);
      for (const url of good) assert.equal(drawn[url].length, 1, `drawn: ${url}`);
      for (const url of bad) assert.deepEqual(drawn[url], [], `not drawn: ${JSON.stringify(url)}`);
      for (const docs of [undefined, null, 'https://docs.example.org/', ['https://docs.example.org/'], { guide: 42, queue: '' }]) {
        await page.evaluate(docs => { if (docs === undefined) delete window.sample.docs; else window.sample.docs = docs; return window.draw('overview'); }, docs);
        assert.equal(await page.locator('.slurm-scope .slurm-doc, .slurm-docs').count(), 0, `no links for docs=${JSON.stringify(docs)}`);
      }
      // Without an accounting link the basis is a quiet hint you can still focus.
      await page.evaluate(() => window.draw('ranking'));
      assert.equal(await page.locator('.slurm-rank-notes .slurm-basis-hint[tabindex="0"]').count(), 1);
      await page.evaluate(() => { window.sample.docs = { guide: './help/cluster.html#guide', queue: './help/cluster.html#queue', idle: './help/cluster.html#idle', accounting: './help/cluster.html#accounting' }; });

      // No Slurm page scrolls sideways on a phone.
      if (width < 760) {
        for (const [tab, id] of [['overview'], ['nodes'], ['jobs'], ['node', 'accelerator-execution-node-0'], ['job', 'job-ppu'], ['history'], ['ranking']]) {
          await page.evaluate(([tab, id]) => window.draw(tab, id), [tab, id]);
          await settle();
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tab} overflows at ${width}px`);
        }
      }

      // Wide screens: while the job column is longer than the heatmap (and does not fit the window), the heatmap is pinned while scrolling,
      // so a hovered job and its cards are on screen together. A heatmap that fits the window sits under the top; a taller one scrolls
      // until its bottom reaches the window bottom and holds there. It keeps its own height either way. Never in the stacked layout.
      if (width >= 1180) {
        const PIN_GAP = 12;  // slurm.js; this page has no top bar, so "under the top" is PIN_GAP
        const pinned = () => page.locator('.slurm-stage').evaluate(stage => stage.classList.contains('pinned'));
        const geometry = () => page.evaluate(() => {
          const stage = document.querySelector('#view .slurm-stage');
          const map = document.querySelector('#view .slurm-map'), head = map.querySelector(':scope > .pai-panel-head');
          return { top: parseFloat(stage.style.getPropertyValue('--slurm-pin-top')), inner: innerHeight, scroll: scrollY,
            map: map.getBoundingClientRect().toJSON(), board: document.getElementById('slurmJobs').getBoundingClientRect().toJSON(),
            head: head.getBoundingClientRect().bottom, row: head.nextElementSibling.getBoundingClientRect().top };
        });
        // Scrolls so the job column's bottom meets the window bottom (or stops `before` px short of that).
        const toBoardEnd = (before = 0) => page.evaluate(before => scrollBy({ top: document.getElementById('slurmJobs').getBoundingClientRect().bottom - innerHeight - before, behavior: 'instant' }), before);
        // Past the job column the heatmap leaves with it and never slides over the trend below.
        const pastEnd = async () => {
          for (const step of [200, 400, 800]) {
            const past = await page.evaluate(step => {
              scrollBy({ top: step, behavior: 'instant' });
              const map = document.querySelector('.slurm-map').getBoundingClientRect(), board = document.getElementById('slurmJobs').getBoundingClientRect();
              const trend = document.querySelector('.slurm-trend')?.getBoundingClientRect();
              return { map: map.bottom, board: board.bottom, trend: trend?.top ?? Infinity };
            }, step);
            assert(past.map <= past.board + 0.5 && past.map <= past.trend, JSON.stringify(past));
          }
        };
        // The allocation trend always runs full width below both columns, compact or not, pinned or not, whatever the window height.
        const trendBelow = async state => {
          await page.waitForSelector('#view .slurm-stage > .slurm-trend', { state: 'attached' });
          const box = await page.locator('#view .slurm-stage').evaluate(stage => {
            const rect = node => node.getBoundingClientRect().toJSON();
            return { compact: stage.classList.contains('compact'), stage: rect(stage), map: rect(stage.querySelector('.slurm-map')),
              board: rect(stage.querySelector('.slurm-board')), trend: rect(stage.querySelector(':scope > .slurm-trend')) };
          });
          assert(box.compact && box.trend.top >= Math.max(box.map.bottom, box.board.bottom) - 0.5
            && Math.abs(box.trend.left - box.stage.left) < 1 && Math.abs(box.trend.right - box.stage.right) < 1, `trend below, ${state}: ${JSON.stringify(box)}`);
        };
        // This fixture's heatmap is about 1,280px tall (long group names), so the window is made tall enough to hold it.
        const tall = 1400;
        await page.setViewportSize({ width, height: tall });
        await page.evaluate(() => window.draw('overview'));
        await settle();
        assert.equal(await pinned(), false, 'a heatmap taller than the job column is not pinned');
        await trendBelow('not pinned, tall window');
        await page.evaluate(() => {
          window.few = window.sample.jobs;
          const extra = window.sample.nodes.slice(8, 64).map((node, n) => ({ id: `job-x${n}`, name: `Extra job ${n}`, state: 'RUNNING', user: `user${n}`,
            partition: 'training', requested_gpus: 1, allocated_gpus: 1, nodes: [node.name], assigned_cards: [{ node: node.name, index: 3 }] }));
          const queued = Array.from({ length: 24 }, (_, n) => ({ id: `job-q${n}`, name: `Queued job ${n}`, state: 'PENDING', user: `user${n}`,
            partition: 'training', reason: 'Priority', requested_gpus: 2, nodes: [] }));
          window.sample.jobs = [...window.few, ...extra, ...queued];
          return window.draw('overview');
        });
        await settle();
        assert.equal(await pinned(), true);
        assert.equal(await page.locator('.slurm-map').evaluate(map => getComputedStyle(map).position), 'sticky');
        await trendBelow('pinned');
        // With the trend below both columns, the heatmap can follow the job column to its end.
        const [mapBox, boardBox] = await page.locator('.slurm-pair > .slurm-map, .slurm-pair > .slurm-board').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
        assert(mapBox < boardBox);
        const last = page.locator('#slurmJobs .slurm-lane[data-refresh-key="running"] .slurm-job').last();
        const lastId = await last.getAttribute('data-job');
        await last.evaluate(tile => tile.scrollIntoView({ block: 'end', behavior: 'instant' }));
        await last.hover();
        await page.waitForTimeout(250);
        const view = await page.evaluate(id => ({ scroll: scrollY, cells: [...document.querySelectorAll(`.slurm-cell[data-job="${CSS.escape(id)}"]`)].map(cell => cell.getBoundingClientRect().toJSON()),
          map: document.querySelector('.slurm-map').getBoundingClientRect().toJSON() }), lastId);
        assert(view.cells.length === 1 && view.cells.every(cell => cell.top >= 0 && cell.bottom <= tall && cell.left >= 0 && cell.right <= width), JSON.stringify(view));
        await page.mouse.move(0, 0);
        // Down at the end of the job column the heatmap is still whole on screen.
        const end = await page.evaluate(() => {
          const board = document.getElementById('slurmJobs');
          scrollBy({ top: board.getBoundingClientRect().bottom - innerHeight, behavior: 'instant' });
          const map = document.querySelector('.slurm-map').getBoundingClientRect();
          return { scroll: scrollY, board: board.getBoundingClientRect().bottom, top: map.top, bottom: map.bottom };
        });
        assert(end.scroll > 200 && Math.abs(end.board - tall) < 2 && end.top >= 0 && end.bottom <= tall, JSON.stringify(end));
        await pastEnd();
        await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
        // A background refresh keeps it pinned; the stacked layout does not pin.
        await page.evaluate(() => window.draw('overview', null, true));
        await settle();
        assert.equal(await pinned(), true);
        const natural = (await geometry()).map.height;
        assert.equal((await geometry()).top, PIN_GAP, 'a heatmap that fits sits under the top');
        // A window lower than the heatmap still pins it, at its own height (no empty stretched panel):
        // it starts in its natural place, scrolls until its bottom reaches the window bottom, and holds there to the end of the job column.
        await page.setViewportSize({ width, height: 700 });
        await settle();
        assert.equal(await pinned(), true, 'a heatmap taller than the window is pinned by its bottom');
        await trendBelow('pinned, low window');
        let low = await geometry();
        assert(Math.abs(low.map.top - low.board.top) < 1 && Math.abs(low.map.height - natural) < 1 && low.map.height < low.board.height - 1, JSON.stringify(low));
        assert(Math.abs(low.top - (700 - natural - PIN_GAP)) < 1, JSON.stringify(low));
        await toBoardEnd();
        low = await geometry();
        assert(Math.abs(low.board.bottom - 700) < 2 && low.map.bottom <= 700 && Math.abs(low.map.bottom - (700 - PIN_GAP)) < 2
          && low.map.bottom <= low.board.bottom + 0.5, JSON.stringify(low));
        await pastEnd();
        await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
        // Around the height where the heatmap fits. Its empty bottom padding may fall off screen, so up to that it still sits under the top.
        // A bit taller, holding it by its bottom would show half of its head (title and legend): it is pulled up until the head is hidden
        // and the first row is PIN_GAP under the top. Much taller, it is held by its bottom. The panel height never changes.
        const { pad, body } = await page.locator('#view .slurm-map').evaluate(map => {
          const style = getComputedStyle(map), top = map.getBoundingClientRect().top;
          return { pad: parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth),
            body: map.querySelector(':scope > .pai-panel-head').nextElementSibling.getBoundingClientRect().top - top };
        });
        const h = Math.round(natural);
        assert(pad > 4 && body > pad + 30, JSON.stringify({ pad, body }));
        const bands = [[h + 60, PIN_GAP], [h + PIN_GAP - Math.floor(pad / 2), PIN_GAP], [h + PIN_GAP - pad - 10, Math.floor(PIN_GAP - body)],
          [h - 200, h - 200 - natural - PIN_GAP]];
        const fit = [];
        for (const [height, top] of bands) {
          await page.setViewportSize({ width, height });
          await settle();
          assert.equal(await pinned(), true, `pinned at ${height}px high`);
          const at = await geometry();
          assert(Math.abs(at.top - top) < 1, `offset at ${height}px high: ${JSON.stringify({ at, top, pad, body })}`);
          // While held (a little before the end of the job column, which may push it up by the bottom gap), the head is either
          // whole on screen or hidden; unless it is held by its bottom, the first row is on screen.
          await toBoardEnd(30);
          const held = await geometry();
          assert(Math.abs(held.map.top - top) < 1 && (held.head <= 0 || held.map.top >= 0) && (height === h - 200 || held.row >= 0),
            `held at ${height}px high: ${JSON.stringify(held)}`);
          await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
          fit.push(at.map.height);
        }
        assert(fit.every(height => Math.abs(height - fit[0]) < 0.5), JSON.stringify(fit));
        await page.setViewportSize({ width: 1100, height: tall });
        await settle();
        assert.equal(await pinned(), false, 'no pinning in the stacked layout');
        await page.setViewportSize({ width, height: tall });
        await settle();
        assert.equal(await pinned(), true);
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => { scrollTo({ top: 0, behavior: 'instant' }); window.sample.jobs = window.few; return window.draw('overview'); });
      }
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
      // Long real-world figures shrink together (one size for every column) and stay inside their cells.
      await page.evaluate(() => Object.assign(window.sample.summary, { allocated_gpus: 1024, total_gpus: 2048, running: 12345, pending: 6789 }));
      card = await home();
      const figures = await card.locator('.home-stats .mini-metric').evaluateAll(cells => cells.map(cell => {
        const figure = cell.querySelector('b'), box = cell.getBoundingClientRect();
        return { over: figure.getBoundingClientRect().left + figure.scrollWidth - box.right, size: getComputedStyle(figure).fontSize };
      }));
      assert(figures.every(item => item.over <= 0), JSON.stringify(figures));
      assert.equal(new Set(figures.map(item => item.size)).size, 1);
      await page.evaluate(() => Object.assign(window.sample.summary, { allocated_gpus: 192, total_gpus: 512, running: 2, pending: 2 }));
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
      // One cluster reads like the PAI and bare-metal cards: four figures in a row (2×2 on a phone), at their size,
      // with the same space down to the strip; long figures shrink instead of leaving their cells.
      const single = () => card.locator('.slurm-home-cluster').evaluate(cluster => {
        const cells = [...cluster.querySelectorAll('.home-stats .mini-metric')], stats = cluster.querySelector('.home-stats');
        const figure = getComputedStyle(cells[0].querySelector('b'));
        return { rows: new Set(cells.map(cell => Math.round(cell.getBoundingClientRect().top))).size, size: figure.fontSize, line: figure.lineHeight,
          gap: Math.round(cluster.querySelector('.slurm-home-strip').getBoundingClientRect().top - stats.getBoundingClientRect().bottom),
          over: Math.max(0, ...cells.map(cell => cell.querySelector('b').getBoundingClientRect().left + cell.querySelector('b').scrollWidth - cell.getBoundingClientRect().right)) };
      });
      assert.deepEqual(await single(), width > 760 ? { rows: 1, size: '32px', line: '36px', gap: 30, over: 0 } : { rows: 2, size: '26px', line: '30px', gap: 18, over: 0 });
      await page.evaluate(() => Object.assign(window.sample.summary, { allocated_gpus: 1024, total_gpus: 2048, running: 12345, pending: 6789 }));
      card = await home();
      assert.equal((await single()).over, 0);
      await page.evaluate(() => Object.assign(window.sample.summary, { allocated_gpus: 192, total_gpus: 512, running: 2, pending: 2 }));
      card = await home();
      // Nothing stray under the strip (an empty slot once came out as the word "null").
      assert.doesNotMatch(await card.textContent(), /null|undefined/);
      assert.deepEqual(await card.locator('.home-body').evaluate(body => [...body.childNodes].filter(node => node.nodeType !== 1).map(node => node.textContent)), []);
      await page.evaluate(() => {
        SlurmUI.site.clusters = window.clusters;
        const real = API.slurmOverview;
        API.slurmOverview = async id => { if (id === 'two') throw new Error('offline'); return real(id); };
      });
      card = await home();
      assert.match(await card.locator('.slurm-home-cluster').last().textContent(), locale === 'zh' ? /快照读取失败/ : /Unable to read snapshot/);
      assert.equal(await card.locator('.slurm-home-cluster .pai-chip.bad').count(), 1);
      assert.equal(await card.locator('.home-strip').count(), 1);
      await page.evaluate(() => { API.slurmOverview = async () => { throw new Error('offline'); }; });
      await assert.rejects(home, /offline/);
      assert.deepEqual(errors, []);
      console.log(`PASS ${locale} ${theme} ${width}px: topology, job board, job filters, safe text, per-card history, finished jobs, ranking, doc links, pinned heatmap, optional tabs and selected cluster`);
      await page.close();
    }
    // The placeholder page the default doc links point at: four anchored sections, only same-site relative resources,
    // and it follows the site's theme (the saved choice, else the site default; the system preference when storage is blocked).
    for (const [stored, scheme, blocked, expected] of [['light', 'dark', false, 'light'], ['dark', 'light', false, 'dark'], [null, 'light', false, 'dark'],
      [null, 'light', true, 'light'], [null, 'dark', true, 'dark']]) {
      const help = await browser.newPage({ colorScheme: scheme });
      const errors = [];
      help.on('pageerror', error => errors.push(error.message));
      help.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
      const requested = [];
      await help.route('**/*', route => {
        const url = new URL(route.request().url());
        requested.push(url.href);
        if (url.origin !== 'http://site.test') return route.abort();
        const file = path.join(web, decodeURIComponent(url.pathname));
        return file.startsWith(web + path.sep) && require('node:fs').existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404, body: '' });
      });
      await help.addInitScript(([stored, blocked]) => {
        if (blocked) Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } });
        else if (stored) localStorage.setItem('gpumon.theme', stored); else localStorage.removeItem('gpumon.theme');
      }, [stored, blocked]);
      await help.goto('http://site.test/help/cluster.html#idle');
      assert.equal(await help.evaluate(() => document.body.dataset.theme), expected, `stored=${stored} scheme=${scheme} blocked=${blocked}`);
      assert.deepEqual(await help.locator('section[id]').evaluateAll(nodes => nodes.map(node => node.id)), ['guide', 'queue', 'idle', 'accounting']);
      assert(requested.every(url => url.startsWith('http://site.test/')), requested.join(' '));
      assert(requested.some(url => url.endsWith('/help/theme.js')) && requested.some(url => url.endsWith('/css/slurm.css')));
      assert.deepEqual(errors, []);
      await help.close();
    }
    console.log('PASS placeholder doc page: anchors, same-site resources, follows the site theme');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
