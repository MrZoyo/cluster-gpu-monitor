// Closed allocations, reporting time zone, timeline and weekly card-hour ranking.
window.SlurmUI.accounting = (() => {
  const { el } = UI;
  const {
    t, dash, note, number, value, count, instant, clock, doc, plural, stateTone, chip, panel, select, serviceLabel, serviceTag, idleText,
  } = window.SlurmUI.common;

  // ── 已完成作业 ─────────────────────────────────────────────────────
  // 接口只给最近 N 条（默认 200，按结束时间倒序，带 truncated）。汇总、时间线、明细都在前端按这 N 条算，
  // 页面上写明"最近 N 条"，不说成全部。筛选（搜索、分区、结束状态）对三部分同时生效。
  const END_STATES = {
    COMPLETED: ["正常结束", "Completed"], FAILED: ["失败", "Failed"], TIMEOUT: ["超时", "Timed out"],
    CANCELLED: ["取消", "Cancelled"], OUT_OF_MEMORY: ["内存不足", "Out of memory"], NODE_FAIL: ["节点故障", "Node failure"],
    PREEMPTED: ["被抢占", "Preempted"], BOOT_FAIL: ["启动失败", "Boot failure"], DEADLINE: ["超过截止时间", "Deadline"],
  };
  const END_ORDER = Object.keys(END_STATES);
  // sacct 的状态可能带尾巴（"CANCELLED by 1234"），只取第一个词。
  const endState = job => String(job?.state || "UNKNOWN").trim().split(/[\s+]/)[0].toUpperCase() || "UNKNOWN";
  const endLabel = state => Object.hasOwn(END_STATES, state) ? t(...END_STATES[state]) : state;
  // 颜色：正常结束是安静的中性墨色，其余沿用 stateTone 的色调（失败红、取消灰、抢占琥珀）；超时是浅一档的红，和失败分得开。
  const endSwatch = state => state === "COMPLETED" ? "done" : state === "TIMEOUT" ? "timeout" : stateTone(state)[2];
  const endRank = state => { const at = END_ORDER.indexOf(state); return at < 0 ? END_ORDER.length : at; };
  const SWATCH_ORDER = ["done", "bad", "timeout", "warn", "muted", "ok"];
  const stateMatch = (filter, state) => !filter || state === filter;
  const elapsedOf = job => {
    const seconds = number(job.elapsed_s);
    if (seconds != null) return Math.max(0, seconds);
    return number(job.started_at) != null && number(job.ended_at) != null ? Math.max(0, job.ended_at - job.started_at) : 0;
  };
  // 卡时 = 卡数 × 运行时长
  const cardHours = job => (number(job.allocated_gpus) ?? 0) * elapsedOf(job) / 3600;
  const sumHours = jobs => jobs.reduce((sum, job) => sum + cardHours(job), 0);
  const hoursText = hours => number(hours) == null ? dash
    : hours.toLocaleString(I18n.getLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const idleHoursText = hours => t(`其中闲时 ${hoursText(hours)}`, `Idle-time ${hoursText(hours)}`);
  const idleHours = hours => hours > 0 ? idleText(idleHoursText(hours)) : null;
  const pad = n => String(n).padStart(2, "0");
  const spanText = seconds => {
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    return hours < 24 ? `${hours}h ${pad(minutes % 60)}m` : `${Math.floor(hours / 24)}d ${pad(hours % 24)}h`;
  };
  // 报表时区：按天分组、时间线刻度和"时:分"都按接口给的 timezone（与排行同一个设置），
  // 这样分组日期和排行的周界一致；接口没给或浏览器不认识时用浏览器本地时区。每次画已完成作业页时设置。
  let reportZone = null;
  const knownZone = zone => {
    if (typeof zone !== "string" || !zone) return null;
    try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return zone; } catch { return null; }
  };
  const localZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; } };
  const zoneFormats = new Map();
  function zoneParts(ts) {
    const at = instant(ts);
    if (!at) return null;
    const key = reportZone || "";
    if (!zoneFormats.has(key)) zoneFormats.set(key, new Intl.DateTimeFormat("en-US", { timeZone: reportZone || undefined, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }));
    return Object.fromEntries(zoneFormats.get(key).formatToParts(at).map(part => [part.type, part.value]));
  }
  // 报表时区比 UTC 快多少秒；用来找某一天在报表时区里的零点
  const zoneOffset = ts => {
    const p = zoneParts(ts);
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute) / 1000 - Math.floor(ts / 60) * 60;
  };
  const zoneMidnight = ts => {
    const day = Math.floor((ts + zoneOffset(ts)) / 86400) * 86400;
    return day - zoneOffset(day - zoneOffset(ts));
  };
  const hhmm = ts => { const p = zoneParts(ts); return p ? `${p.hour}:${p.minute}`.replace(/^24/, "00") : dash; };
  const mmdd = ts => { const p = zoneParts(ts); return p ? `${p.month}-${p.day}` : dash; };
  const dayKey = ts => { const p = zoneParts(ts); return p ? `${p.year}-${p.month}-${p.day}` : "?"; };
  const zoneClock = ts => {
    const at = instant(ts);
    if (!at) return dash;
    try { return at.toLocaleString(I18n.getLocale(), reportZone ? { timeZone: reportZone } : undefined); } catch { return clock(ts); }
  };
  const WEEKDAYS = { Sun: ["周日", "Sun"], Mon: ["周一", "Mon"], Tue: ["周二", "Tue"], Wed: ["周三", "Wed"], Thu: ["周四", "Thu"], Fri: ["周五", "Fri"], Sat: ["周六", "Sat"] };
  const weekday = ts => { const p = zoneParts(ts); return p && Object.hasOwn(WEEKDAYS, p.weekday) ? t(...WEEKDAYS[p.weekday]) : ""; };
  // 一批作业：名字只差末尾编号（"扫描 #01"、"扫描 #02"），去掉编号后相同
  const batchBase = name => String(name ?? "").replace(/[\s_.#-]+\d+$/, "").trim();
  const H_PAGE = 20;
  // 一次取多少条已结束的作业（接口上限）。短作业多的集群一天就有几百条，取少了只够看几个小时。
  const H_LIMIT = 1000;
  const H_LANES = 8;
  const H_SUBROWS = 4;

  // 时间线细条与明细行互相高亮：做法和总览页的 spotlight 一样，规则放在页面之外的样式表里。
  // 其余细条只退到一半（浅色下仍看得出形状）；一批作业时不给每根细条描边，改成整簇一块淡底。
  function sheetSpot(build) {
    let sheet, current = null;
    return ids => {
      const key = ids?.length ? ids.join("|") : null;
      if (key === current || !window.CSSStyleSheet || !document.adoptedStyleSheets) return false;
      current = key;
      if (!sheet) { sheet = new CSSStyleSheet(); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; }
      sheet.replaceSync(key == null ? "" : build(ids));
      return true;
    };
  }
  const historySpot = (() => {
    const rules = sheetSpot(ids => {
      const bars = ids.map(id => `[data-hjob="${CSS.escape(id)}"]`).join(",");
      const rows = ids.map(id => `[data-hjobs*="|${CSS.escape(id)}|"]`).join(",");
      return [
        `.slurm-h-lanes .slurm-h-bar:not(:is(${bars})) { opacity: .5; --hs: var(--slurm-h-dim) !important; }`,
        ids.length === 1 ? `.slurm-h-lanes .slurm-h-bar:is(${bars}) { z-index: 2; box-shadow: 0 0 0 1px var(--panel), 0 0 0 2px var(--slurm-h-mark); }`
          : `.slurm-h-lanes .slurm-h-bar:is(${bars}) { z-index: 2; }`,
        `.slurm-h-table tbody tr:is(${rows}) > td { background-color: var(--surface-low); color: var(--ink); }`,
      ].join("\n");
    });
    return ids => {
      if (!rules(ids)) return;
      for (const box of document.querySelectorAll(".slurm-h-cluster")) box.remove();
      if (!ids || ids.length < 2) return;
      // 一批作业：每条泳道里这一批的细条外面画一块淡底，整簇读成一个东西
      const want = new Set(ids);
      const tracks = new Map();
      for (const bar of document.querySelectorAll(".slurm-h-lanes .slurm-h-bar[data-hjob]")) {
        if (!want.has(bar.dataset.hjob)) continue;
        if (!tracks.has(bar.parentElement)) tracks.set(bar.parentElement, []);
        tracks.get(bar.parentElement).push(bar);
      }
      for (const [track, bars] of tracks) {
        const left = Math.min(...bars.map(bar => bar.offsetLeft)), right = Math.max(...bars.map(bar => bar.offsetLeft + bar.offsetWidth));
        const top = Math.min(...bars.map(bar => bar.offsetTop)), bottom = Math.max(...bars.map(bar => bar.offsetTop + bar.offsetHeight));
        track.prepend(el("i", { class: "slurm-h-cluster", "aria-hidden": "true",
          style: `left:${left - 4}px;top:${top - 4}px;width:${right - left + 8}px;height:${bottom - top + 8}px` }));
      }
    };
  })();
  // 一行、一根细条对应一次分配：同一个作业 ID 重新排队后会有几次分配，用 allocation_id 区分（显示的仍是作业 ID）
  const hid = job => String(job.allocation_id ?? job.id);
  const spotIds = node => node?.dataset?.hjobs ? node.dataset.hjobs.split("|").filter(Boolean) : node?.dataset?.hjob ? [node.dataset.hjob] : null;

  // 结束状态：列表、分段条、时间线、图例用同一套颜色（s-done / s-bad / s-timeout / s-muted / s-warn）
  const endChip = (state, text) => el("span", { class: `pai-chip slurm-h-state s-${endSwatch(state)}` }, [text ?? endLabel(state)]);
  const cardsText = n => t(`${count(n)} 卡`, `${count(n)} ${n === 1 ? "card" : "cards"}`);

  // 细条的提示框：和折线图提示框同一套样子；鼠标悬停和键盘聚焦都出现，不用原生 title（免得两个提示叠在一起）。
  function barTip(job) {
    const state = endState(job);
    const row = (label, ...value) => [el("span", { class: "k" }, [label]), el("span", { class: "v" }, value)];
    return [
      el("b", {}, [job.name || job.id]),
      el("div", { class: "slurm-h-tip-grid" }, [
        ...row(t("用户", "User"), value(job.user)),
        ...(job.service ? row(t("服务类型", "Service"), serviceTag(job)) : []),
        ...row(t("卡数", "Cards"), count(number(job.allocated_gpus) ?? 0)),
        ...row(t("时长", "Run time"), spanText(elapsedOf(job))),
        ...row(t("结束状态", "End state"), endChip(state)),
        ...row(t("结束时间", "Ended"), `${mmdd(job.ended_at)} ${hhmm(job.ended_at)}`),
      ]),
    ];
  }
  function showTip(bar, jobs, clientX) {
    const chart = bar.closest(".slurm-h-chart");
    const tip = chart?.querySelector(".slurm-h-tip");
    const job = jobs.get(bar.dataset.hjob);
    if (!tip || !job) return;
    tip.replaceChildren(...barTip(job));
    tip.hidden = false;
    const box = chart.getBoundingClientRect(), at = bar.getBoundingClientRect();
    const x = clientX != null ? Math.min(Math.max(clientX, at.left), at.right) : at.left + at.width / 2;
    const width = tip.offsetWidth, height = tip.offsetHeight;
    const left = Math.max(0, Math.min(box.width - width, x - box.left - width / 2));
    const above = at.top - box.top - height - 10;
    tip.style.left = `${left}px`;
    tip.style.top = `${above >= 0 ? above : at.bottom - box.top + 10}px`;
  }
  const hideTip = node => { const tip = node?.closest?.(".slurm-h-chart")?.querySelector(".slurm-h-tip"); if (tip) tip.hidden = true; };

  // 时间线：每个用户一条泳道（按卡时取前 8 位），作业从开始画到结束。其余用户并成"其他 N 人"一条，
  // 不再画单个作业，画按时段分桶的卡时密度柱（中性色，不参与悬停联动）。
  // 时间窗按全部记录定（筛选时不跳）：最近 7 天，数据跨度不足就按实际跨度，至少 1 小时。
  // 短作业多的集群，取到的记录可能只覆盖几个小时：窗口跟着数据走，不固定撑到一天（否则所有细条挤在右边一小段）。
  // truncated：接口只给了最新的一批，更早结束的作业不在里面。这时窗口从这批里最早的结束时间起，
  // 更早开始的作业在左边截断；否则左边会空出一段，看着像没人用，其实只是没取到。
  const H_BUCKETS = 84;
  const H_MIN_SPAN = 3600;
  // 刻度间隔跟着窗口长短走：一屏 4 到 10 道。不足一天的间隔从零点起算，标"时:分"；零点那道标日期。
  const tickStep = span => [[1.5, 0.25], [3, 0.5], [6, 1], [14, 2], [30, 3], [60, 6], [96, 12]].find(([hours]) => span <= hours * 3600)?.[1] * 3600 || 86400;
  function historyTimeline(jobs, all, truncated) {
    const ends = all.map(job => number(job.ended_at)).filter(ts => ts != null);
    const begins = all.map(job => number(job.started_at) ?? number(job.ended_at)).filter(ts => ts != null);
    if (!ends.length) return { body: note(t("暂无记录", "No records")), legend: null };
    const end = Math.ceil(Math.max(...ends) / 3600) * 3600;
    const span = Math.min(7 * 86400, Math.max(H_MIN_SPAN, end - Math.min(...(truncated ? ends : begins))));
    const start = end - span;
    const x = ts => Math.max(0, Math.min(100, (ts - start) / span * 100));
    const inside = jobs.filter(job => number(job.ended_at) != null && job.ended_at >= start);
    const byId = new Map(inside.map(job => [hid(job), job]));
    const byUser = new Map();
    for (const job of inside) {
      const user = job.user || dash;
      if (!byUser.has(user)) byUser.set(user, []);
      byUser.get(user).push(job);
    }
    const ranked = [...byUser].map(([user, list]) => ({ user, jobs: list, hours: sumHours(list) }))
      .sort((a, b) => b.hours - a.hours || b.jobs.length - a.jobs.length || a.user.localeCompare(b.user));
    const lanes = ranked.slice(0, H_LANES);
    const rest = ranked.slice(H_LANES);
    if (rest.length) lanes.push({ user: null, others: rest.map(entry => entry.user), jobs: rest.flatMap(entry => entry.jobs), hours: rest.reduce((sum, entry) => sum + entry.hours, 0) });
    const swatches = new Map();
    // 同一泳道里时间重叠的作业往下排子行（最多 4 行，再多就叠在最后一行）；按 0.4% 宽度留缝，最窄 2px 的条也不会撞上。
    const gap = span * 0.004;
    const barsOf = lane => {
      const rows = [];
      const bars = [...lane.jobs].sort((a, b) => (number(a.started_at) ?? a.ended_at) - (number(b.started_at) ?? b.ended_at)).map((job, at) => {
        const from = Math.max(start, number(job.started_at) ?? job.ended_at);
        let row = rows.findIndex(last => last + gap <= from);
        if (row < 0) { row = rows.length < H_SUBROWS ? rows.length : H_SUBROWS - 1; rows[row] ??= -Infinity; }
        rows[row] = Math.max(rows[row], job.ended_at, from + gap);
        const state = endState(job);
        const swatch = endSwatch(state);
        if (!swatches.has(swatch)) swatches.set(swatch, new Set());
        swatches.get(swatch).add(state);
        const facts = [job.name || job.id, job.user, ...(job.service ? [serviceLabel(job)] : []),
          cardsText(number(job.allocated_gpus) ?? 0), spanText(elapsedOf(job)), endLabel(state),
          t(`结束于 ${mmdd(job.ended_at)} ${hhmm(job.ended_at)}`, `ended ${mmdd(job.ended_at)} ${hhmm(job.ended_at)}`)].join(" · ");
        // 每条泳道只有第一根细条进 Tab 顺序，泳道内用左右方向键、泳道之间用上下方向键移动（roving tabindex）
        return el("i", {
          class: `slurm-h-bar s-${swatch}${job.service === "idle_time" ? " idle-time" : ""}${number(job.started_at) != null && job.started_at < start ? " cut" : ""}`, "data-hjob": hid(job),
          role: "img", "aria-label": facts, tabindex: at === 0 ? "0" : "-1",
          style: `left:${x(from).toFixed(3)}%;width:${Math.max(0, x(job.ended_at) - x(from)).toFixed(3)}%;--row:${row}`,
        });
      });
      return { bars, rows: Math.max(1, rows.length) };
    };
    const density = lane => {
      const size = span / H_BUCKETS;
      const load = new Array(H_BUCKETS).fill(0);
      for (const job of lane.jobs) {
        const from = Math.max(start, number(job.started_at) ?? job.ended_at), to = job.ended_at;
        const gpus = number(job.allocated_gpus) ?? 0;
        for (let b = Math.max(0, Math.floor((from - start) / size)); b < H_BUCKETS && start + b * size < to; b++) {
          const overlap = Math.min(to, start + (b + 1) * size) - Math.max(from, start + b * size);
          if (overlap > 0) load[b] += gpus * overlap / 3600;
        }
      }
      const peak = Math.max(...load);
      return load.map((hours, b) => hours > 0 ? el("i", { class: "slurm-h-dens",
        style: `left:${(b / H_BUCKETS * 100).toFixed(3)}%;width:calc(${(100 / H_BUCKETS).toFixed(3)}% - 1px);height:${Math.max(2, hours / peak * 24).toFixed(1)}px` }) : null).filter(Boolean);
    };
    const laneNode = lane => {
      const others = lane.user == null;
      const drawn = others ? null : barsOf(lane);
      const label = others ? t(`其他 ${lane.others.length} 人`, `${lane.others.length} ${lane.others.length === 1 ? "other" : "others"}`) : lane.user;
      return el("div", { class: `slurm-h-lane${others ? " others" : ""}`, style: `--rows:${drawn ? drawn.rows : 1}`, "data-refresh-key": `lane:${lane.user ?? "*"}` }, [
        el("div", { class: "slurm-h-who", title: others ? `${lane.others.join(", ")} · ${t("按时段的卡时密度", "card-hours per period")}` : null }, [
          el("span", {}, [label]), el("b", {}, [hoursText(lane.hours)]),
        ]),
        el("div", { class: "slurm-h-track", "aria-hidden": others ? "true" : null }, others ? density(lane) : drawn.bars),
      ]);
    };
    // 报表时区里的细刻度：每天零点一道，标等宽日期；窗口不长时中间再按整点加几道，标"时:分"。
    // 每天从零点重新起算，夏令时换日那天刻度也落在整点上。靠近右端的日期写在刻度左边，不伸出图外；
    // 靠近右端的"时:分"只留刻度线不写字（写在左边会压住前一个标签）。
    const step = tickStep(span);
    const ticks = [];
    for (let midnight = zoneMidnight(start), next; midnight < end; midnight = next) {
      next = zoneMidnight(midnight + 86400 + 7200);
      for (let ts = midnight; ts < next && (step < 86400 || ts === midnight); ts += step) {
        if (ts > start && ts < end) ticks.push({ ts, day: ts === midnight });
      }
    }
    const atEnd = tick => x(tick.ts) > 94;
    const tickClass = tick => [tick.day ? "day" : "", atEnd(tick) ? "end" : ""].filter(Boolean).join(" ");
    const scale = el("div", { class: "slurm-h-scale", "aria-hidden": "true" }, [
      el("span", { class: "slurm-h-who" }, [t("用户 · 卡时", "User · card-h")]),
      el("div", { class: "slurm-h-ticks" }, ticks.map(tick => el("span", { class: tickClass(tick), style: `left:${x(tick.ts).toFixed(3)}%` },
        [tick.day ? mmdd(tick.ts) : atEnd(tick) ? "" : hhmm(tick.ts)]))),
    ]);
    const grid = el("div", { class: "slurm-h-grid", "aria-hidden": "true" }, ticks.map(tick =>
      el("i", { class: tick.day ? "day" : "", style: `left:${x(tick.ts).toFixed(3)}%` })));
    const move = event => {
      const bar = event.target.closest?.(".slurm-h-bar");
      if (!bar) return;
      const tracks = [...event.currentTarget.querySelectorAll(".slurm-h-track")].filter(track => track.querySelector(".slurm-h-bar"));
      const bars = [...bar.parentElement.querySelectorAll(".slurm-h-bar")];
      const at = bars.indexOf(bar), lane = tracks.indexOf(bar.parentElement);
      const first = track => track?.querySelector(".slurm-h-bar");
      const next = { ArrowRight: bars[at + 1], ArrowLeft: bars[at - 1], Home: bars[0], End: bars.at(-1),
        ArrowDown: first(tracks[lane + 1]), ArrowUp: first(tracks[lane - 1]) }[event.key];
      if (!next) return;
      event.preventDefault();
      bar.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
    };
    const body = lanes.length ? el("div", { class: "slurm-h-chart" }, [
      scale,
      el("div", {
        class: "slurm-h-lanes", role: "group", "aria-label": t("时间线：方向键在作业之间移动", "Timeline: use arrow keys to move between jobs"),
        onmouseover: event => {
          const bar = event.target.closest?.(".slurm-h-bar");
          historySpot(spotIds(bar));
          if (bar) showTip(bar, byId, event.clientX); else hideTip(event.currentTarget);
        },
        onmouseleave: event => { historySpot(null); hideTip(event.currentTarget); },
        onfocusin: event => { const bar = event.target.closest?.(".slurm-h-bar"); if (bar) { historySpot(spotIds(bar)); showTip(bar, byId); } },
        onfocusout: event => { historySpot(null); hideTip(event.currentTarget); },
        onkeydown: move,
      }, [grid, ...lanes.map(laneNode)]),
      el("div", { class: "slurm-h-tip", role: "tooltip", hidden: "" }),
    ]) : note(t("这段时间内没有符合条件的作业", "No matching jobs in this window"));
    // 图例只列画出来的颜色；两个状态共用一种颜色时写在同一项里；画了"其他"泳道的密度柱时补一项
    const items = SWATCH_ORDER.filter(key => swatches.has(key)).map(key =>
      el("span", {}, [el("i", { class: `slurm-h-key s-${key}`, "aria-hidden": "true" }),
        [...swatches.get(key)].sort((a, b) => endRank(a) - endRank(b)).map(endLabel).join(t("、", ", "))]));
    if (body.querySelector(".slurm-h-bar.idle-time")) items.push(el("span", {}, [
      el("i", { class: "slurm-h-key s-done idle-time", "aria-hidden": "true" }), idleText(t("闲时", "Idle-time"))]));
    if (rest.length) items.push(el("span", { title: t("其他用户的作业不单独画，按时段汇总卡时", "Other users' jobs are summed per period, not drawn one by one") }, [
      el("i", { class: "slurm-h-dens-key", "aria-hidden": "true" }, [el("b"), el("b"), el("b")]), t("其他用户 · 卡时密度", "Others · card-hour density")]));
    const legend = items.length ? el("div", { class: "pai-legend slurm-h-legend" }, items) : null;
    return { body, legend, start, end };
  }

  // 明细：按结束日期分组；同一天里同一用户接连跑的同名作业（或只差末尾编号的一批）折成一行"名称 ×N"。
  function historyRows(jobs) {
    const days = [];
    for (const job of jobs) {
      const key = dayKey(job.ended_at);
      if (days.at(-1)?.key !== key) days.push({ key, ts: job.ended_at, jobs: [] });
      days.at(-1).jobs.push(job);
    }
    for (const day of days) {
      day.items = [];
      // 每个用户最近的一项：下一条同一用户的作业和它同一批，就并进去；中间夹着这个用户的别的作业就断开
      const open = new Map();
      for (const job of day.jobs) {
        const user = job.user || dash;
        const key = batchBase(job.name || job.id);
        const last = open.get(user);
        if (last && last.base === key) { last.jobs.push(job); continue; }
        const item = { base: key, jobs: [job] };
        day.items.push(item);
        open.set(user, item);
      }
      for (const item of day.items) item.key = item.jobs.length > 1 ? `batch:${day.key}:${item.jobs[0].user}:${item.base}:${hid(item.jobs.at(-1))}` : `job:${hid(item.jobs[0])}`;
    }
    return days;
  }

  // 列宽固定（table-layout: fixed），筛选前后不跳
  const H_COLS = ["27%", "16%", "6%", "19%", "6%", "9%", "8%", "9%"];
  function historyTable(days, ui, redraw) {
    const cols = [[t("作业", "Job")], [t("用户", "User")], [t("分区", "Partition")], [t("结束状态", "End state")],
      [t("卡数", "Cards"), "num"], [t("运行时长", "Run time"), "num"], [t("卡时", "Card-h"), "num"], [t("结束", "Ended"), "num"]];
    const td = (index, children, extra = {}) => el("td", { "data-label": cols[index][0], class: [cols[index][1], extra.class].filter(Boolean).join(" ") || null, title: extra.title || null }, children);
    // 一格里两样东西（名称 + 调暗的 ID，用户 + 调暗的 Account）包成一段，窄屏卡片化时仍是一格
    const who = (user, account) => [el("span", { class: "slurm-h-cell" }, [value(user), account ? el("small", { class: "slurm-h-sub" }, [account]) : null])];
    const idleTime = jobs => {
      const n = jobs.filter(job => job.service === "idle_time").length;
      return n ? el("small", { class: "slurm-idle-time" }, [t("闲时", "Idle-time"), jobs.length > 1 ? ` ×${n}` : ""]) : null;
    };
    const jobRow = (job, child) => el("tr", { class: child ? "slurm-h-child" : null, "data-refresh-key": `job:${hid(job)}`, "data-hjobs": `|${hid(job)}|` }, [
      td(0, [el("span", { class: "slurm-h-cell" }, [el("span", { class: "slurm-h-name" }, [job.name || job.id]), el("small", { class: "slurm-h-sub mono" }, [job.id])])]),
      td(1, who(job.user, job.account)),
      td(2, [value(job.partition)]),
      td(3, [el("span", { class: "slurm-h-mix" }, [endChip(endState(job)), idleTime([job])])]),
      td(4, [count(number(job.allocated_gpus))]),
      td(5, [spanText(elapsedOf(job))]),
      td(6, [hoursText(cardHours(job))]),
      td(7, [hhmm(job.ended_at)], { title: zoneClock(job.ended_at) }),
    ]);
    const batchRows = item => {
      const list = item.jobs;
      const open = ui.hOpen.has(item.key);
      const ids = list.map(hid);
      const names = new Set(list.map(job => job.name || job.id));
      const gpus = [...new Set(list.map(job => number(job.allocated_gpus) ?? 0))].sort((a, b) => a - b);
      const parts = [...new Set(list.map(job => job.partition).filter(Boolean))];
      const states = new Map();
      for (const job of list) states.set(endState(job), (states.get(endState(job)) || 0) + 1);
      const endsAt = list.map(job => job.ended_at).filter(ts => number(ts) != null);
      const first = Math.min(...endsAt), last = Math.max(...endsAt);
      const title = names.size === 1 ? [...names][0] : item.base;
      return [el("tr", { class: "slurm-h-batch", "data-refresh-key": item.key, "data-hjobs": `|${ids.join("|")}|` }, [
        // ID 不连续，不写区间；展开后每一行带自己的 ID
        td(0, [el("span", { class: "slurm-h-cell" }, [
          el("button", {
            type: "button", class: "slurm-h-toggle", "aria-expanded": String(open), "data-focus": item.key,
            title: open ? t("收起这一批", "Collapse this batch") : t("展开这一批", "Expand this batch"),
            onclick: () => { open ? ui.hOpen.delete(item.key) : ui.hOpen.add(item.key); redraw(item.key); },
          }, [el("span", { class: "slurm-h-name" }, [title]), el("span", { class: "slurm-h-times" }, [` ×${list.length}`])]),
        ])]),
        td(1, who(list[0].user, list[0].account)),
        td(2, [parts.join(", ") || dash]),
        td(3, [el("span", { class: "slurm-h-mix" }, [...states].sort((a, b) => endRank(a[0]) - endRank(b[0])).map(([state, n]) =>
          endChip(state, `${endLabel(state)} ${n}`)).concat(idleTime(list)))]),
        td(4, [gpus.length > 1 ? `${gpus[0]}–${gpus.at(-1)}` : count(gpus[0])]),
        td(5, [spanText(list.reduce((sum, job) => sum + elapsedOf(job), 0))], { title: t("合计", "Total") }),
        td(6, [hoursText(sumHours(list))], { title: t("合计", "Total") }),
        td(7, [first === last ? hhmm(last) : `${hhmm(first)}–${hhmm(last)}`]),
      ]), ...(open ? list.map(job => jobRow(job, true)) : [])];
    };
    const colgroup = el("colgroup", {}, H_COLS.map(width => el("col", { style: `width:${width}` })));
    const head = el("thead", {}, [el("tr", {}, cols.map(([label, cls]) => el("th", { scope: "col", class: cls || null }, [label])))]);
    const bodies = days.map(day => el("tbody", { "data-refresh-key": `day:${day.key}` }, [
      el("tr", { class: "slurm-h-day" }, [el("th", { colspan: String(cols.length), scope: "rowgroup" }, [
        el("span", { class: "slurm-h-date" }, [mmdd(day.ts)]), el("span", { class: "slurm-h-wd" }, [weekday(day.ts)]),
        el("span", { class: "slurm-h-daymeta" }, [`${plural(day.all.length, "个", "job", "jobs")} · ${hoursText(sumHours(day.all))} ${t("卡时", "card-h")}`]),
      ])]),
      ...day.items.flatMap(item => item.jobs.length > 1 ? batchRows(item) : [jobRow(item.jobs[0])]),
    ]));
    const spot = event => historySpot(spotIds(event.target.closest?.("tr[data-hjobs]")));
    return el("div", { class: "pai-table-scroll", onmouseover: spot, onfocusin: spot, onmouseleave: () => historySpot(null), onfocusout: () => historySpot(null) }, [
      el("table", { class: "pai-table compact slurm-table slurm-h-table" }, [colgroup, head, ...bodies]),
    ]);
  }

  async function historyPanel(root, cluster, ui) {
    const data = await API.slurmHistory(cluster, H_LIMIT);
    if (!root.isConnected) return;
    reportZone = knownZone(data.timezone);
    const all = (data.jobs || []).filter(job => job && job.id != null)
      .sort((a, b) => (number(b.ended_at) ?? 0) - (number(a.ended_at) ?? 0));
    const headState = data.state && data.state !== "ok" ? chip(data.state) : null;
    if (!all.length) {
      root.appendChild(panel(t("已完成作业", "Finished jobs"), [note(t("暂无已结束的作业", "No finished jobs yet"))], headState));
      return;
    }
    const partitions = [...new Set(all.flatMap(job => String(job.partition || "").split(",")).filter(Boolean))].sort();
    if (ui.hPartition && !partitions.includes(ui.hPartition)) ui.hPartition = "";
    // 页头一行：接口截断时写"仅显示最新 N 条"（总数只在"结束作业"读数里出现一次），再写一次时区（写法同排行页）
    const zone = zoneName(reportZone || localZone());
    // 这批记录覆盖的时间段（最早和最新的结束时间），写法同排行页的时间范围
    const reach = all.map(job => number(job.ended_at)).filter(ts => ts != null);
    const scope = el("div", { class: "pai-rank-range slurm-h-scope" }, [
      reach.length ? el("span", { class: "mono", title: t("这批记录里最早和最新的结束时间", "Earliest and latest end time among these records") },
        [`${mmdd(Math.min(...reach))} ${hhmm(Math.min(...reach))} → ${mmdd(Math.max(...reach))} ${hhmm(Math.max(...reach))}`]) : null,
      data.truncated ? el("span", {}, [t(`仅显示最新 ${count(all.length)} 条`, `Showing the latest ${count(all.length)} only`)]) : null,
      el("span", { title: reportZone ? null : t("接口没有给出时区，按浏览器本地时区显示", "No timezone from the server; using this browser's") },
        [t(`按${/^[\u4e00-\u9fff]/.test(zone) ? zone : ` ${zone} `}显示`, `Times in ${zone}`)]),
    ]);
    const summaryHost = el("div", { class: "slurm-h-summary" });
    const timeHost = el("div", { class: "slurm-h-time" });
    const legendHost = el("div", { class: "slurm-h-legend-host" });
    const listHost = el("div", { class: "slurm-h-list" });
    const searchLabel = t("搜索作业、用户或 Account", "Search job, user or account");
    const update = (key, next, focus) => { ui[key] = next; ui.hPage = 0; redraw(focus); };
    const filters = el("div", { class: "slurm-toolbar slurm-filters slurm-h-filters" }, [
      el("input", { class: "pai-search", type: "search", value: ui.hQuery, placeholder: searchLabel, "aria-label": searchLabel,
        oninput: event => update("hQuery", event.currentTarget.value) }),
      partitions.length > 1 ? select(t("分区", "Partition"), [["", t("全部分区", "All partitions")], ...partitions.map(p => [p, p])],
        ui.hPartition, next => update("hPartition", next)) : null,
    ]);

    function redraw(focus) {
      const q = ui.hQuery.trim().toLocaleLowerCase();
      const pool = all.filter(job => (!ui.hPartition || String(job.partition || "").split(",").includes(ui.hPartition))
        && (!q || [job.id, job.name, job.user, job.account].some(text => String(text ?? "").toLocaleLowerCase().includes(q))));
      const visible = pool.filter(job => stateMatch(ui.hState, endState(job)));
      const narrowed = visible.length !== all.length;

      // 汇总：结束作业数、卡时合计；结束状态占比按搜索和分区筛过、但没按状态筛的那一批算，点一段就按该状态筛
      const counts = new Map();
      for (const job of pool) counts.set(endState(job), (counts.get(endState(job)) || 0) + 1);
      const states = [...counts.keys()].sort((a, b) => endRank(a) - endRank(b) || a.localeCompare(b));
      const share = n => { const p = n / Math.max(1, pool.length) * 100; return p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`; };
      const pick = state => update("hState", ui.hState === state ? "" : state, `state:${ui.hState === state ? "" : state}`);
      const segButton = (key, label, n, swatch) => el("button", {
        type: "button", class: ui.hState === key ? "active" : null, "aria-pressed": String(ui.hState === key), "data-focus": `state:${key}`,
        title: key ? `${label} ${count(n)} · ${share(n)}` : null,
        onclick: () => key ? pick(key) : update("hState", "", "state:"),
      }, [swatch ? el("i", { class: `slurm-h-key s-${swatch}`, "aria-hidden": "true" }) : null, label,
        key ? el("span", { class: "count" }, [count(n)]) : null]);
      const figure = (label, amount, hint, sub) => el("div", { class: "kpi", title: hint || null }, [
        el("div", { class: "v" }, UI.figure(amount)), el("div", { class: "k" }, [label]),
        sub ? el("div", { class: "hint" }, [sub]) : null,
      ]);
      UI.live(summaryHost).replaceChildren(
        el("div", { class: "slurm-h-figs" }, [
          figure(t("结束作业", "Finished jobs"), narrowed ? `${count(visible.length)} / ${count(all.length)}` : count(all.length),
            narrowed ? t("筛选后 / 最近记录", "Filtered / latest records") : null),
          figure(t("卡时合计", "Card-hours"), hoursText(sumHours(visible)), t("卡数 × 运行时长", "Cards × run time"),
            idleHours(sumHours(visible.filter(job => job.service === "idle_time")))),
        ]),
        el("div", { class: "slurm-h-mixbox" }, [
          el("div", { class: "slurm-h-mixlabel" }, [t("结束状态", "End state")]),
          el("div", { class: "slurm-h-mixbar", "aria-hidden": "true" }, states.map(state => el("i", {
            class: `s-${endSwatch(state)}${stateMatch(ui.hState, state) ? "" : " off"}`, style: `flex-grow:${counts.get(state)}`,
            title: `${endLabel(state)} ${counts.get(state)} · ${share(counts.get(state))}`, onclick: () => pick(state),
          }))),
          el("div", { class: "pai-seg slurm-h-seg", role: "group", "aria-label": t("按结束状态筛选", "Filter by end state") }, [
            segButton("", t("全部", "All"), pool.length),
            ...states.map(state => segButton(state, endLabel(state), counts.get(state), endSwatch(state))),
          ]),
        ]),
      );

      const line = historyTimeline(visible, all, data.truncated === true);
      UI.live(timeHost).replaceChildren(line.body);
      UI.live(legendHost).replaceChildren(...(line.legend ? [line.legend] : []));

      const days = historyRows(visible);
      const flat = days.flatMap(day => day.items.map(item => ({ day, item })));
      const last = Math.max(0, Math.ceil(flat.length / H_PAGE) - 1);
      ui.hPage = Math.min(ui.hPage, last);
      const from = ui.hPage * H_PAGE;
      const shown = [];
      for (const { day, item } of flat.slice(from, from + H_PAGE)) {
        if (shown.at(-1)?.key !== day.key) shown.push({ key: day.key, ts: day.ts, all: day.jobs, items: [] });
        shown.at(-1).items.push(item);
      }
      const page = (label, offset, disabled) => el("button", {
        type: "button", "data-offset": offset, disabled: disabled ? "" : null, onclick: () => {
          ui.hPage += offset;
          redraw();
          const pagination = UI.live(listHost).querySelector(".slurm-pagination");
          (pagination?.querySelector(`[data-offset="${offset}"]:enabled`) || pagination?.querySelector("button:enabled"))?.focus();
        },
      }, [label]);
      UI.live(listHost).replaceChildren(
        visible.length ? historyTable(shown, ui, redraw) : note(t("没有符合条件的作业", "No matching jobs")),
        last ? el("div", { class: "slurm-pagination" }, [
          page(t("上一页", "Previous"), -1, ui.hPage === 0),
          el("span", { "aria-live": "polite" }, [`${from + 1}–${Math.min(from + H_PAGE, flat.length)} / ${flat.length}`]),
          page(t("下一页", "Next"), 1, ui.hPage === last),
        ]) : el("span", { hidden: "" }),
      );
      if (focus != null) document.querySelector(`.slurm-scope [data-focus="${CSS.escape(focus)}"]`)?.focus();
    }
    redraw();

    const summary = el("section", { class: "panel slurm-panel slurm-h-head" }, [
      el("div", { class: "pai-panel-head pai-rank-head" }, [
        el("div", { class: "pai-rank-heading" }, [el("div", { class: "pai-rank-title" }, [el("h3", {}, [t("已完成作业", "Finished jobs")]), headState]), scope]),
        filters,
      ]),
      summaryHost,
    ]);
    const timeline = panel(t("时间线", "Timeline"), [timeHost], legendHost);
    timeline.classList.add("slurm-h-timeline");
    const list = panel(t("明细", "Details"), [listHost]);
    list.classList.add("slurm-h-listpanel");
    root.append(summary, timeline, list);
  }

  // ── 卡时排行 ───────────────────────────────────────────────────────
  // 和 PAI 排行同一家族：页头读数、时间范围、本周 / 上周分段按钮；用户、Account 两个榜，每行一根按本榜最大值归一的横条
  // （颜色同 PAI 排行条的默认色）。
  const RANK_TOP = 10;
  const reportClock = (ts, zone) => {
    if (number(ts) == null) return dash;
    try { return new Date(ts * 1000).toLocaleString("sv-SE", { timeZone: zone || "Asia/Shanghai" }).slice(0, 16); } catch { return clock(ts); }
  };
  const zoneName = zone => !zone || zone === "Asia/Shanghai" ? t("北京时间", "Asia/Shanghai") : zone;
  const rankShare = (part, total) => { if (!(total > 0) || number(part) == null) return dash; const p = part / total * 100; return p > 0 && p < 0.1 ? "<0.1%" : `${p.toFixed(1)}%`; };

  function rankBoard(key, title, unitText, items, expanded, toggle) {
    const rows = (items || []).filter(item => item && item.name != null)
      .map(item => ({ name: String(item.name), hours: number(item.gpu_hours), idle: number(item.idle_time_gpu_hours) }))
      .sort((a, b) => (b.hours ?? -1) - (a.hours ?? -1) || a.name.localeCompare(b.name));
    const total = rows.reduce((sum, row) => sum + (row.hours ?? 0), 0);
    const max = Math.max(0, ...rows.map(row => row.hours ?? 0)) || 1;
    const shown = expanded || rows.length <= RANK_TOP ? rows : rows.slice(0, RANK_TOP);
    const bar = row => {
      const width = row.hours > 0 ? Math.max(0.8, row.hours / max * 100).toFixed(2) : 0;
      const segment = row.idle != null && row.hours > 0 ? el("span", { class: "slurm-rank-idle",
        style: `width:${(row.idle / row.hours * 100).toFixed(2)}%` }) : null;
      return el("span", { class: "slurm-rank-bar", "aria-hidden": "true", title: hoursTitle(row) },
        [el("i", { style: `width:${width}%` }, [segment])]);
    };
    const hoursTitle = row => [t(`${hoursText(row.hours)} 卡时`, `${hoursText(row.hours)} card-hours`),
      row.idle > 0 ? idleHoursText(row.idle) : null].filter(Boolean).join(" · ");
    return el("section", { class: `slurm-rank-board ${key}`, "data-refresh-key": `board:${key}` }, [
      el("div", { class: "slurm-rank-board-head" }, [
        el("h4", {}, [title]), el("span", { class: "slurm-muted" }, [unitText(rows.length)]),
        rows.length ? el("span", { class: "slurm-rank-cols", "aria-hidden": "true" }, [el("span", {}, [t("卡时", "Card-h")]), el("span", {}, [t("占比", "Share")])]) : null,
      ]),
      rows.length ? el("ol", { class: "slurm-rank-list" }, shown.map((row, index) => el("li", { class: "slurm-rank-row", "data-refresh-key": `${index}:${row.name}` }, [
        el("span", { class: `pai-rank-no${index < 3 && row.hours > 0 ? " top" : ""}` }, [String(index + 1)]),
        el("span", { class: "slurm-rank-name", title: row.name }, [row.name]),
        bar(row),
        el("span", { class: "slurm-rank-hours", title: hoursTitle(row) }, [hoursText(row.hours)]),
        el("span", { class: "slurm-rank-share", title: t("占本榜合计", "Share of this board's total") }, [rankShare(row.hours, total)]),
      ]))) : note(t("这段时间内还没有记录。", "No records in this window yet.")),
      toggle && rows.length > RANK_TOP ? el("button", { type: "button", class: "pai-rank-more", "data-focus": `more:${key}`, "aria-expanded": String(!!expanded), onclick: toggle },
        [expanded ? t(`只看前 ${RANK_TOP} 位`, `Show top ${RANK_TOP} only`) : t(`显示全部 ${rows.length} 位用户`, `Show all ${rows.length} users`)]) : null,
    ]);
  }

  function coverageNote(data) {
    const coverage = data.coverage, latest = data.latest_query;
    const messages = [];
    if (coverage?.state === "unknown") {
      messages.push(t("无法确认本统计周期的采集覆盖范围，榜单可能不完整。", "Coverage for this period is unknown. The ranking may be incomplete."));
    } else if (coverage?.state === "partial") {
      messages.push(coverage.truncated
        ? t("统计周期内的记账查询有截断，卡时可能少计。", "Truncated accounting queries in this period may leave out card-hours.")
        : t("统计周期内有采集缺口，卡时可能少计。", "Gaps in this period may leave out card-hours."));
    }
    // A rolling query can span two reporting weeks and may repeat allocations already saved.
    if (latest?.omitted > 0) {
      messages.push(t(`最近一次记账查询省略 ${count(latest.omitted)} 条记录。`,
        `The latest accounting query omitted ${count(latest.omitted)} ${latest.omitted === 1 ? "row" : "rows"}.`));
      messages.push(latest.card_rows_omitted == null
        ? t("其中是否有占卡记录未知。", "Device usage in those rows is unknown.")
        : latest.card_rows_omitted > 0
          ? t(`其中 ${count(latest.card_rows_omitted)} 条可能占卡。`, `Possible device allocations among them: ${count(latest.card_rows_omitted)}.`)
          : t("省略的记录均未占卡。", "None of those rows held devices."));
    }
    return messages.length ? note(messages.join(" ")) : null;
  }

  async function rankingPanel(root, cluster, ui) {
    const win = ui.lastWeek ? "last_week" : "week";
    const data = await API.slurmRanking(cluster, win);
    if (!root.isConnected) return;
    const segButton = (key, label) => el("button", {
      type: "button", class: win === key ? "active" : null, "aria-pressed": String(win === key), "data-refresh-key": `win:${key}`,
      onclick: () => { if (win === key) return; ui.lastWeek = key === "last_week"; ui.rankAll = false; GM.render({ soft: true }); },
    }, [label]);
    const controls = el("div", { class: "pai-tools pai-rank-controls" }, [
      data.state && data.state !== "ok" ? chip(data.state) : null,
      el("div", { class: "pai-seg period", role: "group", "aria-label": t("统计周", "Reporting week") }, [
        segButton("week", t("本周", "This week")), segButton("last_week", t("上周", "Last week"))]),
    ]);
    const range = el("div", { class: "pai-rank-range" }, [
      el("span", { class: "mono" }, [`${reportClock(data.since, data.timezone)} → ${reportClock(data.until, data.timezone)}`]),
      el("span", {}, [zoneName(data.timezone) + (win === "week" ? t(" · 进行中", " · in progress") : "")]),
      win === "week" && data.coverage?.through ? el("span", {}, [
        t("记账截至 ", "Accounting through ") + reportClock(data.coverage.through, data.timezone)]) : null,
    ]);
    // 排行按整个统计周算，不能从已完成页有限的最近记录扣减，也不能按脱敏后的用户名合并。
    const users = data.users || [], accounts = data.accounts || [];
    const measured = users.filter(item => number(item?.gpu_hours) != null);
    const idle = measured.every(item => number(item.idle_time_gpu_hours) != null)
      ? measured.reduce((sum, item) => sum + item.idle_time_gpu_hours, 0) : null;
    const incomplete = data.coverage && data.coverage.state !== "complete";
    const total = incomplete && !measured.length ? null : measured.reduce((sum, item) => sum + item.gpu_hours, 0);
    const excluded = (number(data.omitted) ?? 0) + (number(data.conflicts) ?? 0);
    // 口径收进提示：配置了文档时是"卡时口径 ↗"链接，没配置时是一个低调的"口径"提示，悬停 / 聚焦时都能看到那句话
    const basis = data.completed_only === false ? t("卡时 = 卡数 × 运行时长。", "Card-hours = cards × run time.")
      : t("只计已结束的分配，卡时 = 卡数 × 运行时长。", "Closed allocations only; card-hours = cards × run time.");
    const basisNode = doc("accounting", null, basis) || el("span", { class: "slurm-basis-hint slurm-tip", tabindex: "0", "data-tip": basis },
      [t("口径", "Basis"), el("span", { class: "slurm-sr" }, [`（${basis}）`])]);
    const boards = el("div", { class: "slurm-rank-boards" });
    const drawBoards = focus => {
      UI.live(boards).replaceChildren(
        rankBoard("users", t("用户", "Users"), n => t(`${count(n)} 位`, `${count(n)}`), users, ui.rankAll,
          () => { ui.rankAll = !ui.rankAll; drawBoards("more:users"); }),
        rankBoard("accounts", "Account", n => t(`${count(n)} 个`, `${count(n)}`), accounts, true, null),
      );
      if (focus) UI.live(boards).querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus();
    };
    drawBoards();
    root.appendChild(el("section", { class: "panel slurm-panel slurm-rank" }, [
      el("div", { class: "pai-panel-head pai-rank-head" }, [
        el("div", { class: "pai-rank-heading" }, [el("h3", {}, [t("已结束分配卡时排行", "Closed-allocation card-hour ranking")]), range]),
        controls,
      ]),
      el("div", { class: "slurm-rank-summary" }, [
        el("div", { class: "pai-rank-stat total" }, [
          el("span", {}, [incomplete ? t("已统计卡时", "Recorded card-hours") : t("卡时合计", "Total card-hours")]),
          el("b", {}, [hoursText(total)])]),
        el("div", { class: "slurm-rank-notes" }, [
          idleHours(idle),
          data.unknown_service ? el("span", {}, [t("服务未知的卡时仍计入合计", "Totals include card-hours with unknown service")]) : null,
          excluded > 0 ? el("span", {}, [t(`${count(excluded)} 条分配记录未计入`, `${count(excluded)} allocation ${excluded === 1 ? "record" : "records"} omitted`)]) : null,
          basisNode,
        ]),
      ]),
      coverageNote(data), boards,
    ]));
  }

  return { historyPanel, historySpot, rankingPanel };
})();
