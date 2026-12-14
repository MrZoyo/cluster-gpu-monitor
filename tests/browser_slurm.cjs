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
            return { interval_s: window.interval ?? 120, truncated: filter.job != null, points: [120, 420].map(offset => ({
              ts: now + offset, index: 0, compute_pct: 65, memory_used_mib: 1024, memory_total_mib: 2048,
              allocated_gpus: 192, total_gpus: 512,
            })) };
          },
          slurmHistory: async () => structuredClone(window.finished),
          slurmRanking: async (id, window) => {
            globalThis.calls.push(['ranking', id, window]);
            return { state: 'partial', coverage: { state: 'partial', through: now - 60, truncated: true },
              latest_query: { omitted: 7, card_rows_omitted: 1 }, users: [
                { name: 'user1', gpu_hours: 5.4, idle_time_gpu_hours: 5, gpu_hours_excluding_idle_time: 0.4 },
                { name: 'user1', gpu_hours: 1.5, idle_time_gpu_hours: 0, gpu_hours_excluding_idle_time: 1.5 }],
              accounts: [{ name: 'acct-user1', gpu_hours: 6.9, idle_time_gpu_hours: 5, gpu_hours_excluding_idle_time: 1.9 }], omitted: 2, conflicts: 1, timezone: 'Asia/Shanghai', since: now - 86400, until: now };
          },
        };
      }, { locale, theme });
      for (const name of ['refresh.js', ...moduleScripts('components'), 'modules.js', 'home.js', ...moduleScripts('slurm')]) {
        await page.addScriptTag({ path: path.join(web, 'js', name) });
      }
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
      // In a dense heatmap each card's reading remains available in its tooltip.
      assert.equal(await page.locator('#view .slurm-cell[data-index="2"]').first().textContent(), '');
      assert.match(await page.locator('#view .slurm-cell[data-index="2"]').first().getAttribute('title'), /#2 · .*87%/);
      // Compact blocks drop the prefix the node names share; the full name stays in the tooltip.
      assert.equal(await page.locator('.slurm-node-name').first().textContent(), '0');
      assert.match(await page.locator('.slurm-node-name').first().getAttribute('title'), /^accelerator-execution-node-0 · .* 3 \/ 8$/);
      // Even if group names need shortening, each remains distinguishable and accessible.
      const names = Array.from({ length: 8 }, (_, i) => 'Physical node ' + (i + 1));
      const labels = await page.locator('.slurm-node-group h4').evaluateAll(headings => headings.map(h => ({
        visible: h.innerText, accessible: h.getAttribute('aria-label') || h.textContent, fits: h.scrollWidth <= h.clientWidth,
      })));
      assert.deepEqual(labels.map(h => h.accessible), names);
      assert.equal(new Set(labels.map(h => h.visible)).size, names.length);
      assert(labels.every(h => h.fits));
      await page.evaluate(() => { window.sample.nodes[5].state = 'IDLE+DRAIN'; return window.draw('overview'); });
      assert.equal(await page.locator('.slurm-map .pai-node-tile.alert-warn').count(), 1);
      assert.match(await page.locator('.pai-node-tile.alert-warn .slurm-node-name').getAttribute('title'), locale === 'zh' ? /停止调度（IDLE\+DRAIN）$/ : /Draining（IDLE\+DRAIN）$/);
      assert.match(await page.locator('.slurm-map .pai-legend i.slurm-alert-key.warn').locator('..').textContent(), locale === 'zh' ? /^停止调度$/ : /^Draining$/);
      await page.evaluate(() => { window.sample.nodes[5].state = 'MIXED'; return window.draw('overview'); });
      assert.equal(await page.locator('.slurm-map .pai-legend i.slurm-alert-key').count(), 0);
      // Cards of a job with an idle notice carry a ring, in the heatmap and in the job panel, and the legends say so.
      assert.equal(await page.locator('.slurm-map .slurm-cell.idle').count(), 2);
      assert.equal(await page.locator('.slurm-map .pai-legend i.slurm-idle-key').count(), 1);
      assert.match(await page.locator('.slurm-kpis').textContent(), /32 \/ 128 TiB/);
      // Scheduling, attributed job samples and all physical samples have independent denominators.
      const gpuLabels = locale === 'zh' ? ['GPU 分配率', '作业计算均值', '全池计算均值'] : ['GPU allocation', 'Job compute', 'Pool compute'];
      const pair = locale === 'zh' ? '192 / 512 卡' : '192 / 512 GPUs';
      assert.deepEqual((await page.locator('.slurm-kpis .kpi .k').allTextContents()).slice(0, 3), gpuLabels);
      assert.deepEqual((await page.locator('.slurm-kpis .kpi .v').allTextContents()).slice(0, 3), ['37.5%', '0%', '64%']);
      assert.equal(await page.locator('.slurm-kpis .kpi').first().locator('.hint').textContent(), pair);
      assert.match(await page.locator('.slurm-kpis .kpi').nth(2).getAttribute('title'), /448/);
      // Service, requeue eligibility and idle warnings vary independently, including on refresh.
      await page.evaluate(() => {
        window.noPolicy = structuredClone(window.sample);
        window.sample.features.card_memory = false;
        window.sample.summary.idle_time_gpus = 3;
        const [train, cpu, queued, either] = window.sample.jobs;
        Object.assign(train, { service: 'idle_time', qos: 'opportunistic', allocated_gpus: 3, requeue: false });
        Object.assign(cpu, { service: 'regular', requeue: true });
        Object.assign(queued, { service: 'idle_time', requeue: true });
        Object.assign(either, { service: 'either', qos: 'normal,opportunistic' });
        return window.draw('overview', null, true);
      });
      assert.equal(await page.locator('.slurm-kpis .kpi').count(), 7);
      assert.match(await page.locator('.slurm-kpis .kpi').first().locator('.hint').textContent(),
        /192 \/ 512.*(闲时\s*3|3\s*idle[-‑]time)/);
      assert.equal(await page.locator('.slurm-map .slurm-cell.idle.idle-time').count(), 2);
      assert.equal(await page.locator('.slurm-map .slurm-cell').evaluateAll(cells =>
        cells.every(cell => !cell.textContent && !/显存|Memory/.test(cell.title))), true);
      assert.equal(await page.locator('.slurm-map .pai-node-tile').evaluateAll(nodes =>
        nodes.every(node => getComputedStyle(node).borderTopColor === 'rgba(0, 0, 0, 0)')), true);
      assert.match(await page.locator('.slurm-map .slurm-cell.idle-time').first().getAttribute('title'),
        /opportunistic/);
      assert.match(await page.locator('.slurm-map .slurm-note').textContent(), /1/);
      assert.equal(await page.locator('.slurm-job.pending .idle-time').count(), 0);
      assert.match(await page.locator('.slurm-job[data-job="job-wait"]').textContent(), /常规或闲时|Regular or idle-time/);
      const icon = id => page.locator(`.slurm-job[data-job="${id}"] .slurm-requeue`);
      const onLabel = locale === 'zh' ? '自动重排' : 'Requeue on';
      assert.equal(await icon('job-cpu').getAttribute('aria-label'), onLabel);
      assert.equal(await icon('job-ppu').count(), 0);
      assert.equal(await icon('job-queued').getAttribute('title'), onLabel);
      await icon('job-wait').hover();
      const tip = await icon('job-wait').evaluate(el => getComputedStyle(el, '::after').content);
      assert.match(tip, /自动重排设置未知|no requeue setting/);
      assert.deepEqual(await page.locator('.slurm-board-tools .slurm-requeue').evaluateAll(icons =>
        icons.map(icon => icon.parentElement.textContent)), [onLabel]);
      const idleToggle = page.locator('.slurm-map .pai-legend .slurm-idle-toggle');
      assert.equal(await idleToggle.textContent(), locale === 'zh' ? '闲时' : 'Idle-time');
      const idleCount = page.locator('.slurm-kpis .slurm-idle-time');
      assert.equal(await idleCount.evaluate(n => getComputedStyle(n).color !== getComputedStyle(n.parentElement).color), true);
      const before = await page.locator('.slurm-kpis, #slurmJobs').allTextContents();
      const calls = await page.evaluate(() => window.calls.length);
      await idleToggle.click();
      assert.equal(await page.evaluate(() => window.calls.length), calls);
      assert.equal(await page.locator('.slurm-map .slurm-cell.free').count(), 2);
      await page.evaluate(() => window.draw('overview', null, true));
      assert.equal(await idleToggle.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await page.locator('.slurm-kpis, #slurmJobs').allTextContents(), before);
      assert.equal(await page.locator('.slurm-map .slurm-cell').count(), 512);
      assert.equal(await page.locator('.slurm-map .slurm-cell.free').count(), 2);
      assert.equal(await page.locator('.slurm-map .slurm-cell[data-job="job-ppu"], .slurm-stray').count(), 0);
      await page.evaluate(() => window.draw('node', 'accelerator-execution-node-0'));
      assert.equal(await page.locator('td a[href$="job/job-ppu"]').count(), 2);
      await page.evaluate(() => window.draw('jobs'));
      assert.equal(await page.locator('.slurm-job-results tbody tr').count(), 4);
      const jobCells = id => page.locator(`.slurm-job-results tr[data-refresh-key="${id}"] td`).allTextContents();
      assert.deepEqual((await jobCells('job-cpu')).slice(5, 7), ['0', '8']);
      assert.deepEqual((await jobCells('job-wait')).slice(5, 7), locale === 'zh' ? ['申请 4','申请 32'] : ['Req. 4','Req. 32']);
      assert.equal((await jobCells('job-ppu'))[5], '3');
      await page.evaluate(() => window.draw('overview'));
      await idleToggle.press('Enter');
      assert.equal(await idleToggle.getAttribute('aria-pressed'), 'false');
      assert.equal(await page.locator('.slurm-map .slurm-cell.idle-time').count(), 2);
      await page.evaluate(() => { window.sample.jobs[1].requeue = false; return window.draw('overview', null, true); });
      assert.equal(await icon('job-cpu').count(), 0);
      await page.evaluate(() => { window.sample.summary.idle_time_gpus = null; return window.draw('overview', null, true); });
      assert.match(await page.locator('.slurm-kpis .hint').first().textContent(), /闲时\s*—|—\s*idle[-‑]time/);
      await page.evaluate(() => window.draw('jobs'));
      const byService = page.getByRole('combobox', { name: locale === 'zh' ? '服务类型' : 'Service', exact: true });
      const byRequeue = page.getByRole('combobox', { name: locale === 'zh' ? '自动重排' : 'Automatic requeue' });
      await byService.selectOption('idle_time');
      assert.equal(await page.locator('.slurm-job-results tbody tr').count(), 2);
      await byRequeue.selectOption('off');
      await page.evaluate(() => window.draw('jobs', null, true));
      assert.equal(await page.locator('.slurm-job-results tbody tr').count(), 1);
      assert.equal(await page.locator('.slurm-job-results .slurm-requeue').count(), 0);
      assert.equal(await page.locator('td a[href$="job/job-ppu"]').count(), 1);
      await byService.selectOption('');
      await byRequeue.selectOption('unknown');
      assert.equal(await page.locator('td a[href$="job/job-wait"]').count(), 1);
      await byRequeue.selectOption('');
      await page.evaluate(() => window.draw('job', 'job-ppu'));
      assert.match(await page.locator('.slurm-meta .slurm-idle-time').first().textContent(), /闲时|Idle-time/);
      assert.match(await page.locator('.slurm-meta').first().textContent(), /3（申请 2）|3 \(Requested 2\)/);
      await page.evaluate(() => {
        const [full, mixed, partial] = window.sample.nodes;
        full.allocated_gpus = 8;
        window.sample.jobs[0].assigned_cards = [...full.cards.map(c => ({ node: full.name, index: c.index })), {node: mixed.name, index: 0}];
        partial.allocated_cpus = null;
        return window.draw('nodes');
      });
      const nodeCells = index => page.locator('.slurm-table tbody tr').nth(index).locator('td');
      assert.deepEqual((await nodeCells(0).allTextContents()).slice(-3), [locale === 'zh' ? '闲时 8' : '8 idle-time', '30', '512 GiB']);
      assert.match((await nodeCells(1).allTextContents()).at(-3), /3 · (闲时 1|1 idle-time)/);
      assert.deepEqual((await nodeCells(2).allTextContents()).slice(-3), ['3', '—', '512 GiB']);
      assert.match(await nodeCells(2).nth(-3).locator('span').getAttribute('title'), /8$/);
      await page.evaluate(() => { window.sample.nodes[0].allocated_gpus = 0; return window.draw('nodes', null, true); });
      assert.equal((await nodeCells(0).allTextContents()).at(-3), '—');
      await page.evaluate(() => window.draw('overview'));
      assert.match(await page.locator('.slurm-node-name').first().getAttribute('title'), /不同步|out of sync/);
      assert.equal(await page.locator('.pai-node-tile').first().locator('.slurm-cell.idle-time').count(), 8);
      await page.evaluate(() => { window.sample.nodes[0].allocated_gpus = 8; return window.draw('node', 'accelerator-execution-node-0'); });
      assert.match(await page.locator('.slurm-meta').first().textContent(), /30（总量 128）|30 \(Capacity 128\)/);
      await page.evaluate(() => { window.sample = window.noPolicy; return window.draw('overview'); });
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
      assert.equal(await running.locator('[data-job="job-ppu"] .slurm-squares i.idle').count(), 2);
      assert.match(await running.locator('[data-job="job-ppu"]').getAttribute('title'), locale === 'zh' ? /闲置告警/ : /Idle warning/);
      assert.match(await running.locator('[data-job="job-ppu"]').textContent(), /<img src=x onerror=alert\(1\)>/);
      // Lane captions count the listed rows; when a push left jobs out they lead with the true totals.
      const caption = lane => lane.locator('.slurm-lane-head .slurm-muted').textContent();
      await page.evaluate(() => {
        window.kept = structuredClone(window.sample);
        window.sample.jobs = window.sample.jobs.filter(job => job.state === 'RUNNING');
        window.sample.sources.jobs = { state: 'ok', at: window.sample.collected_at, omitted: 18010, running: 16010, pending: 2000 };
        return window.draw('overview');
      });
      assert.match(await caption(running), /16,010.*2/);
      assert.match(await caption(queued), /2,000.*0/);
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
      // Waiting time requires a known submission time.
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
      const waitForFade = active => page.waitForFunction(active =>
        ['.pai-node-tile:not([data-jobs])', '#slurmJobs [data-job="job-cpu"]'].every(selector =>
          (getComputedStyle(document.querySelector(selector)).opacity !== '1') === active), active);
      await running.locator('[data-job="job-ppu"]').hover();
      await waitForFade(true);
      assert.equal(await faded('.slurm-cell[data-job="job-ppu"]'), false);
      await page.evaluate(() => window.draw('overview', null, true));
      assert.equal(await faded('.pai-node-tile:not([data-jobs])'), true);
      await page.mouse.move(0, 0);
      await waitForFade(false);
      // After a background refresh, the new allocation appears and a finished job leaves the board.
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
      await page.waitForFunction(() => !document.querySelector('#slurmJobs [data-job="job-cpu"]'));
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
      assert.match(await tiles.nth(2).locator('.pai-chip.warn').textContent(), locale === 'zh' ? /^停止调度$/ : /^Draining$/);
      assert.equal(await tiles.nth(2).locator('.pai-chip').getAttribute('title'), 'IDLE+DRAIN');
      assert.equal(await page.locator('.slurm-node-name').first().textContent(), 'accelerator-execution-node-0');
      // A node with nothing allocated shows its unused cards as empty slots; a card that is busy anyway keeps its reading.
      assert.equal(await tiles.nth(3).locator('.slurm-cell.free').count(), 1);
      assert.equal(await tiles.nth(0).locator('.slurm-cell').nth(1).textContent(), '—');
      assert.equal(await tiles.nth(0).locator('.slurm-cell').first().textContent(), '0');
      assert.equal(await tiles.nth(3).locator('.slurm-cell').first().textContent(), '');
      assert.match(await tiles.nth(3).locator('.slurm-cell').first().getAttribute('title'), /0\.0\s?%|0%/);
      assert.equal(await tiles.nth(3).locator('.slurm-cell').nth(2).textContent(), '87');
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
      const readings = () => page.locator('.slurm-plot').first().evaluate(node =>
        echarts.getInstanceByDom(node).getOption().series[0].data.map(point => point[1]));
      assert.deepEqual(await readings(), [65, null, 65]);
      // Both per-card charts still fit their own cells after resizing and background refresh.
      const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 60)))));
      const chartsFit = async () => {
        await settle();
        const sizes = await page.locator('.slurm-plot').evaluateAll(plots => plots.map(plot => [
          plot.clientWidth, plot.querySelector('canvas')?.clientWidth,
        ]));
        assert(sizes.length === 2 && sizes.every(([box, canvas]) => box > 0 && Math.abs(box - canvas) <= 1), JSON.stringify(sizes));
      };
      await chartsFit();
      await page.evaluate(() => { window.interval = 300; return window.draw('node', 'accelerator-execution-node-0'); });
      assert.deepEqual(await readings(), [65, 65]); // A five-minute interval is normal on this series.
      // Rows of the per-card table carry the curve they light up, with a swatch in the curve's colour.
      assert.equal(await page.locator('tr.slurm-card-row[data-series="#0"][tabindex="0"] .slurm-card-swatch').count(), 1);
      if (width >= 1440) {
        await page.setViewportSize({ width: 700, height: 900 });
        await chartsFit();
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => window.draw('node', 'accelerator-execution-node-0', true));
        await chartsFit();
      }
      await page.evaluate(() => window.draw('job', 'job-ppu'));
      await page.locator('.slurm-panel select').selectOption('accelerator-execution-node-1');
      await page.waitForFunction(() => window.calls.at(-1)?.[2]?.node === 'accelerator-execution-node-1');
      await page.evaluate(() => {
        window.sample.features.history = true;
        window.sample.features.ranking = true;
        window.finished.jobs[0].service = 'idle_time';
      });

      // Finished jobs: summary, timeline and a list grouped by day in the server's reporting timezone.
      await page.evaluate(() => window.draw('history'));
      const list = page.locator('.slurm-h-table');
      assert.match(await page.locator('.slurm-h-scope').textContent(), locale === 'zh' ? /仅显示最新 5 条.*Asia\/Tokyo/ : /Showing the latest 5 only.*Asia\/Tokyo/);
      assert.equal(await page.locator('.slurm-h-head .pai-chip.warn[title="partial"]').count(), 1);
      assert.deepEqual(await list.locator('.slurm-h-date').allTextContents(), ['12-09', '12-08', '12-07']);
      assert.equal(await list.locator('tbody tr[data-hjobs]').first().locator('td').last().textContent(), '00:20–00:30');
      // Two runs of one sweep fold into a batch row that opens in place; the requeued job keeps one row per allocation.
      const batch = list.locator('tr.slurm-h-batch');
      assert.equal(await batch.count(), 1);
      assert.match(await batch.textContent(), /Sweep\s*×2/);
      assert.match(await batch.locator('.slurm-idle-time').textContent(), /×1/);
      await batch.locator('button.slurm-h-toggle').click();
      assert.equal(await list.locator('tr.slurm-h-child').count(), 2);
      assert.equal(await list.locator('tr.slurm-h-child .slurm-idle-time').count(), 1);
      assert.equal(await list.locator('button.slurm-h-toggle').getAttribute('aria-expanded'), 'true');
      assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('slurm-h-toggle')), true);
      assert.equal(await list.getByText('Requeued run', { exact: true }).count(), 2);
      assert.match(await list.textContent(), /<img src=x onerror=alert\(1\)>/);
      assert.equal(await page.locator('.slurm-h-list img, .slurm-h-time img').count(), 0);
      if (width >= 760) {
        // The timeline keeps one bar per allocation and exposes a tooltip on hover.
        assert.equal(await page.locator('.slurm-h-bar').count(), 5);
        assert(await page.locator('.slurm-h-ticks').evaluate(box => [...box.children].every(span =>
          span.getBoundingClientRect().right <= box.getBoundingClientRect().right + 1)));
        // The oldest record started before the window (which begins where it ended), so its bar is cut at the left edge.
        assert.deepEqual(await page.locator('.slurm-h-bar.cut').evaluateAll(bars => bars.map(bar => bar.dataset.hjob)), ['a700-0']);
        await page.locator('.slurm-h-bar[data-hjob="a790"]').hover();
        await page.locator('.slurm-h-tip').waitFor({ state: 'visible' });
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
      assert.match(await page.locator('.slurm-rank .pai-rank-range').textContent(), locale === 'zh' ? /北京时间/ : /Asia\/Shanghai/);
      assert.match(await page.locator('.slurm-rank-notes').textContent(), locale === 'zh' ? /3 条分配记录未计入/ : /3 allocation records omitted/);
      assert.match(await page.locator('.slurm-rank .slurm-note').textContent(), locale === 'zh' ? /截断.*省略 7 条.*1 条可能占卡/ : /Truncated.*omitted 7 rows.*among them: 1/);
      assert.match(await page.locator('.slurm-rank .pai-rank-range').textContent(), /记账截至|Accounting through/);
      assert.equal(await page.locator('.slurm-rank-notes a.slurm-doc[href="./help/cluster.html#accounting"]').count(), 1);
      assert.equal(await page.locator('.slurm-rank .pai-seg.period button[aria-pressed="true"]').getAttribute('data-refresh-key'), 'win:week');
      assert.match(await page.locator('.slurm-rank-summary .slurm-idle-time').textContent(), /5\.0/);
      assert.equal(await page.locator('.slurm-rank-summary b').first().textContent(), '6.9');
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

      // Check the destinations the user can actually follow, including mixed trusted and unsafe links.
      await page.evaluate(() => window.draw('overview'));
      assert.equal(await page.locator('.slurm-lane .slurm-doc').getAttribute('href'), './help/cluster.html#queue');
      await page.evaluate(() => {
        window.originalDocs = window.sample.docs;
        window.sample.docs = { guide: 'https://docs.example.org/slurm', queue: '//evil.example/x',
          idle: '/\\evil.example', accounting: 'javascript:alert(1)' };
        return window.draw('jobs');
      });
      const links = page.locator('.slurm-scope .slurm-doc');
      assert.deepEqual(await links.evaluateAll(items => items.map(link => [link.href, link.target, link.rel])),
        [['https://docs.example.org/slurm', '_blank', 'noopener noreferrer']]);
      await page.evaluate(() => { delete window.sample.docs; return window.draw('overview'); });
      assert.equal(await links.count(), 0);
      // Without an accounting link the basis is a quiet hint you can still focus.
      await page.evaluate(() => window.draw('ranking'));
      assert.equal(await page.locator('.slurm-rank-notes .slurm-basis-hint[tabindex="0"]').count(), 1);
      await page.evaluate(() => { window.sample.docs = window.originalDocs; });

      // No Slurm page scrolls sideways on a phone.
      if (width < 760) {
        for (const [tab, id] of [['overview'], ['nodes'], ['jobs'], ['node', 'accelerator-execution-node-0'], ['job', 'job-ppu'], ['history'], ['ranking']]) {
          await page.evaluate(([tab, id]) => window.draw(tab, id), [tab, id]);
          await settle();
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tab} overflows at ${width}px`);
        }
      }

      // At the bottom of a busy job board the heatmap must stay readable and never cover the trend.
      if (width >= 1180) {
        const tall = 1400;
        await page.setViewportSize({ width, height: tall });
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
        const last = page.locator('#slurmJobs .slurm-lane[data-refresh-key="running"] .slurm-job').last();
        const lastId = await last.getAttribute('data-job');
        await last.evaluate(tile => tile.scrollIntoView({ block: 'end', behavior: 'instant' }));
        const view = await page.evaluate(id => ({ scroll: scrollY, cells: [...document.querySelectorAll(`.slurm-cell[data-job="${CSS.escape(id)}"]`)].map(cell => cell.getBoundingClientRect().toJSON()),
          map: document.querySelector('.slurm-map').getBoundingClientRect().toJSON() }), lastId);
        assert(view.cells.length === 1 && view.cells.every(cell => cell.top >= 0 && cell.bottom <= tall && cell.left >= 0 && cell.right <= width), JSON.stringify(view));
        await page.evaluate(() => window.draw('overview', null, true));
        const checkEnd = async () => {
          await settle();
          assert(await page.evaluate(() => {
            const board = document.getElementById('slurmJobs');
            scrollBy({ top: board.getBoundingClientRect().bottom - innerHeight, behavior: 'instant' });
            const map = document.querySelector('.slurm-map').getBoundingClientRect();
            const trend = document.querySelector('.slurm-trend').getBoundingClientRect();
            return scrollY > 0 && map.bottom > innerHeight / 2 && map.bottom <= innerHeight + 1
              && (map.height > innerHeight || map.top >= 0)
              && trend.top >= Math.max(map.bottom, board.getBoundingClientRect().bottom) - 1;
          }));
        };
        await checkEnd();
        await page.setViewportSize({ width, height: 700 });
        await checkEnd();
        await page.setViewportSize({ width: 1100, height: tall });
        await settle();
        assert(await page.evaluate(() =>
          document.querySelector('.slurm-map').getBoundingClientRect().bottom <= document.getElementById('slurmJobs').getBoundingClientRect().top));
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
      const stats = card.locator('.home-stats').first();
      assert.deepEqual((await stats.locator('.mini-metric > span').allTextContents()).slice(0, 2), gpuLabels.slice(0, 2));
      assert.deepEqual(await stats.locator('b').allTextContents(), ['37.5%', '0%', '2', '2']);
      assert.deepEqual(await stats.locator('.home-metric-sub').allTextContents(), [pair, locale === 'zh' ? '全池均值 64%' : 'Pool 64%']);
      await page.evaluate(() => { window.sample.summary.idle_time_gpus = 44; });
      card = await home();
      const borrowed = stats.locator('.home-metric-sub .slurm-idle-time');
      assert.match(await borrowed.textContent(), /44/);
      assert(await borrowed.evaluate(n => getComputedStyle(n).color !== getComputedStyle(n.parentElement).color
        && getComputedStyle(n).display === 'inline'));
      await page.evaluate(() => { delete window.sample.summary.idle_time_gpus; });
      // No allocation data and no assigned samples must not become zeros or inherit the pool value.
      await page.evaluate(() => {
        window.sample.summary.allocated_gpus = null;
        window.sample.nodes[0].cards[0].job_sample = false;
        window.sample.nodes[1].cards[0].fresh = false;
      });
      card = await home();
      assert.deepEqual((await stats.locator('b').allTextContents()).slice(0, 2), ['—', '—']);
      assert.match(await stats.locator('.home-metric-sub').last().textContent(), /64%$/);
      // Long values stay inside each metric cell.
      await page.evaluate(() => {
        delete window.sample.nodes[0].cards[0].job_sample;
        delete window.sample.nodes[1].cards[0].fresh;
        Object.assign(window.sample.summary, { allocated_gpus: 1024, total_gpus: 2048, running: 12345, pending: 6789 });
      });
      card = await home();
      const figuresFit = () => card.locator('.home-stats .mini-metric').evaluateAll(cells => cells.every(cell =>
        [...cell.querySelectorAll('b, small')].every(figure =>
          figure.getBoundingClientRect().left + figure.scrollWidth <= cell.getBoundingClientRect().right + 1)));
      assert(await figuresFit());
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
      assert(await figuresFit());
      assert.doesNotMatch(await card.textContent(), /null|undefined/);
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
    for (const [stored, scheme, blocked, expected] of [['light', 'dark', false, 'light'], [null, 'light', false, 'dark'],
      [null, 'light', true, 'light']]) {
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
      assert.deepEqual(errors, []);
      await help.close();
    }
    console.log('PASS placeholder doc page: anchors, same-site resources, follows the site theme');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
