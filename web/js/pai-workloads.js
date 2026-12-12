// PAI 排队提示、任务与用户表，以及任务详情曲线。
(() => {
  "use strict";
  const { el, t, LOW, isLow, ui, num, pct, pct1, gpus, href, link, note, nouns, dur, chip, typeChip, doc,
    strategyText, specText, OVERSOLD_TIP, oversoldChip, colClass, bar, panel, rangeText, relChip } = window.PaiUI;

  // ── 任务 ───────────────────────────────────────────────
  function nodeCell(w) {
    if (w.nodes.length) return el("div", { class: "pai-node-links" }, w.nodes.map((n) => el("div", {}, [
      link(n.short, href("node", n.name), "mono"),
      el("small", {}, [" · GPU " + rangeText(n.indices)]),
    ])));
    if (w.oversold) return oversoldChip(t("闲时 · 映射待确认", "Idle-time · unmapped"));
    if (w.metrics.length) return el("span", { class: "pai-chip muted", title: t("有单卡指标，但没有可信的物理节点关联", "Has GPU metrics but no trusted node mapping") }, [t("未关联", "Unmapped")]);
    return el("span", { class: "pai-dash" }, ["—"]);
  }

  function strip(w) {
    if (!w.gpus.length) return el("span", { class: "pai-dash" }, ["—"]);
    return el("span", { class: "pai-strip" }, w.gpus.map((g) => {
      const v = g.compute ? g.compute.value : null;
      return el("i", {
        class: (v == null ? "none" : isLow(g.compute) ? "low" : "") + (g.compute && !g.compute.fresh ? " stale" : ""),
        style: v == null ? "" : `--c:${UI.utilColor(v).bg}`,
        title: `${g.pod} / GPU ${g.gpu}\n${t("计算 ", "Compute ")}${pct1(g.compute?.value)}${g.compute?.recent_mean != null ? t(`（近 10 分钟 ${pct1(g.compute.recent_mean)}）`, ` (10-min ${pct1(g.compute.recent_mean)})`) : ""} · ${t("显存 ", "Memory ")}${pct1(g.memory?.value)}`,
      });
    }));
  }

  function stateCell(w) {
    if (w.queued) return el("span", { class: "pai-inline", title: w.blockers.map((b) => b.text).join("\n") || t("排队顺序见调度策略", "See scheduling policies for queue order") }, [
      w.blocked ? el("span", { class: "pai-chip bad strong" }, [t("当前配置放不下", "Cannot fit now")])
        : w.unschedulable ? el("span", { class: "pai-chip bad" }, [t("可能排不上", "May not fit")]) : chip(w.WorkloadStatus === "Pending" ? "Pending" : "Queuing"),
      num(w.queue_position) ? el("small", { class: "pai-muted" }, [t(`第 ${w.queue_position} 位`, `#${w.queue_position}`)]) : null,
      w.queuedFor != null ? el("small", { class: w.longWait ? "pai-low" : "pai-muted" }, [t("已等 ", "waited ") + dur(w.queuedFor)]) : null]);
    return chip(w.WorkloadStatus);
  }

  // 排队列表默认折叠，摘要始终保留总数与配置风险；展开后可查看全部任务。
  function queueBanner(m) {
    const list = m.sx.queued;
    if (!list.length) return null;
    const bad = m.sx.unschedulable.length, hard = m.sx.blocked.length;
    const preview = list.slice(0, 2).map((w) => w.WorkloadName || w.WorkloadId).join(" · ");
    const longest = list.reduce((a, w) => (w.queuedFor != null && (a == null || w.queuedFor > a) ? w.queuedFor : a), null);
    const details = el("details", { id: "paiQueue", class: "pai-queue" + (bad ? " bad" : "") }, [
      el("summary", { class: "pai-queue-head", title: t("展开或收起排队列表", "Show or hide the queue") }, [
        el("div", { class: "pai-queue-summary" }, [
          el("div", { class: "pai-queue-line" }, [el("strong", {}, [t(`排队中的任务 ${list.length} 个`, `${list.length} queued workloads`)]),
            hard ? el("span", { class: "pai-chip bad" }, [t(`${hard} 个当前配置放不下`, `${hard} cannot fit now`)]) : null,
            bad - hard ? el("span", { class: "pai-chip warn" }, [t(`${bad - hard} 个可能排不上`, `${bad - hard} may never fit`)]) : null,
            longest != null ? el("span", { class: "pai-muted" }, [t(`最长已等 ${dur(longest)}`, `longest wait ${dur(longest)}`)]) : null]),
          el("small", { class: "pai-queue-preview", title: preview }, [
            el("span", { class: "pai-queue-preview-names" }, [preview]),
            list.length > 2 ? el("span", { class: "pai-queue-preview-more" }, [t(`· 另 ${list.length - 2} 个`, `· ${list.length - 2} more`)]) : null])]),
        el("span", { class: "pai-queue-toggle", "aria-hidden": "true" }, [el("span", { class: "chevron" }, ["▾"])]),
      ]),
      el("div", { class: "pai-queue-docs pai-tools" }, [doc("schedule"), doc("idle", t("闲时资源", "Idle-time"))]),
      el("div", { class: "pai-queue-list", tabindex: "0", role: "region", "aria-label": t("排队任务列表，可滚动", "Scrollable queued workload list"),
        "aria-describedby": list.length > 3 ? "paiQueueScrollHint" : null }, list.map((w) => el("div", { "data-refresh-key": w.WorkloadId, class: "pai-queue-item" + (w.unschedulable ? " bad" : w.longWait ? " long" : "") }, [
        el("div", { class: "pai-queue-main" }, [
          typeChip(w.WorkloadType), link(w.WorkloadName, href("workload", w.WorkloadId), "pai-wl-name"),
          el("span", { class: "pai-muted" }, [`${w.UserName || "—"} · ${w.quota} · ${gpus(w.requested_gpu)} GPU`]),
          stateCell(w),
          w.strategy ? el("span", { class: "pai-chip muted" }, [strategyText(w.strategy)]) : null,
          w.specs.length ? el("span", { class: "pai-muted" }, [w.specs.map(specText).join("；")]) : null,
        ]),
        ...w.blockers.map((b) => el("div", { class: "pai-queue-reason " + b.level, title: b.raw || "" }, [b.kind === "platform" && b.raw ? t("平台原因：", "Scheduler: ") : "", b.text,
          b.raw && b.raw !== b.text ? el("span", { class: "mono pai-muted" }, [" (" + b.raw + ")"]) : null])),
        !w.blockers.length ? el("div", { class: "pai-queue-reason info" }, [t("平台未给出原因；页面没有发现配置风险，可能只是资源暂时不足。", "No reason from the scheduler and no configuration risk found; capacity may simply be busy.")]) : null,
      ]))),
      list.length > 3 ? el("small", { id: "paiQueueScrollHint", class: "pai-queue-scroll-hint" }, [t(`↕ 列表可滚动，查看全部 ${list.length} 项`, `↕ Scroll the list to see all ${list.length} workloads`)]) : null,
    ]);
    if (ui.queueOpen) details.open = true;
    const remember = e => { if (!window.LiveDOM?.draft(e.currentTarget)) ui.queueOpen = e.currentTarget.open; };
    details._uiEvents = { toggle: remember };
    details.addEventListener("toggle", remember);
    return details;
  }

  const SORTS = {
    name: (w) => w.WorkloadName || "", owner: (w) => w.UserName || "", gpu: (w) => num(w.requested_gpu) ?? -1,
    compute: (w) => w.compute ?? -1, memory: (w) => w.memory ?? -1, cpu: (w) => w.cpu ?? -1,
    // 从页头“计算 <5%”跳转时使用：低负载卡多的在前，同数时利用率低的在前。
    low: (w) => w.low * 1000 + (100 - (w.compute ?? 100)),
  };

  // CPU / 内存：利用率（占 Pod limit 的百分比）+ 申请量；缺测显示 —，不计 0。
  function hostCell(w) {
    const line = (label, v, req) => el("div", { class: "pai-host-line" }, [el("span", { class: "pai-muted" }, [label]),
      el("b", { class: v == null ? "pai-dash" : "" }, [pct(v)]), req ? el("small", { class: "pai-muted" }, [req]) : null]);
    return el("div", { class: "pai-host" + (w.hostStale ? " stale" : ""), title: t("利用率为 Pod 内 CPU / 内存占其 limit 的百分比；括号外为申请量", "Utilization is percent of the pod limit; requested amounts shown alongside") }, [
      line("CPU", w.cpu, w.requested_cpu != null ? t(`${gpus(w.requested_cpu)} 核`, `${gpus(w.requested_cpu)} cores`) : ""),
      line(t("内存", "RAM"), w.ram, w.requested_mem_gib != null ? `${gpus(Math.round(w.requested_mem_gib))} GiB` : ""),
    ]);
  }

  function workloadsTable(list, opts) {
    opts = opts || {};
    const sortable = !opts.static;
    const rows = list.slice();
    if (sortable) {
      const key = SORTS[ui.sort] || SORTS.gpu;
      rows.sort((a, b) => {
        const x = key(a), y = key(b);
        const r = typeof x === "string" ? x.localeCompare(y) : x - y;
        return (ui.desc ? -r : r) || (b.compute ?? -1) - (a.compute ?? -1);
      });
    }
    // 排队任务固定置顶，硬性不满足的最前。
    rows.sort((a, b) => (b.unschedulable - a.unschedulable) || (b.queued - a.queued));
    const cols = [["name", t("任务", "Workload")], ["owner", "Owner"], ["gpu", "GPU", "num"], ["compute", t("计算均值", "Compute"), "c-bar"],
      ["memory", t("显存均值", "Memory"), "c-sec c-bar"], [null, t("单卡计算", "Per GPU"), "c-sec"], ["cpu", t("CPU · 内存", "CPU · RAM"), "c-sec"], [null, t("节点", "Node")], [null, t("状态", "State")]]
      .filter(([k]) => !(opts.hideOwner && k === "owner"));
    const label = (k) => (cols.find((c) => c[0] === k) || [])[1];
    const head = el("tr", {}, cols.map(([k, label, cls]) => el("th", {
      class: (cls || "") + (k && sortable ? " sortable" : "") + (k && ui.sort === k && sortable ? " sorted" : ""),
      onclick: k && sortable ? () => { ui.desc = ui.sort === k ? !ui.desc : !["name", "owner"].includes(k); ui.sort = k; opts.redraw && opts.redraw(); } : null,
    }, [label, k && sortable && ui.sort === k ? (ui.desc ? " ↓" : " ↑") : ""])));
    const body = rows.map((w) => {
      const scheduled = num(w.scheduled_gpu), requested = num(w.requested_gpu);
      const tip = w.measured ? t(`最新计算值 ${w.measured} 卡；近 10 分钟均值 <${LOW}% 的 ${w.low} 卡`, `${nouns(w.measured, "GPU")} with recent compute; ${w.low} with 10-min mean under ${LOW}%`) : "";
      return el("tr", { "data-refresh-key": w.WorkloadId, class: w.unschedulable ? "pai-row-bad" : w.queued ? "pai-row-queued" : null }, [
        el("td", { "data-label": label("name") }, [el("div", { class: "pai-wl" }, [
          link(w.WorkloadName, href("workload", w.WorkloadId), "pai-wl-name"),
          el("div", { class: "pai-wl-sub" }, [typeChip(w.WorkloadType), w.QuotaId ? link(w.quota, href("quota", w.QuotaId), "pai-wl-quota") : el("span", {}, [w.quota]),
            w.oversold ? oversoldChip() : null, opts.relation ? relChip(opts.relation.get(w.WorkloadId)) : null]),
        ])]),
        opts.hideOwner ? null : el("td", { "data-label": "Owner" }, [link(w.UserName, href("user", w.UserId))]),
        el("td", { class: "num", "data-label": "GPU", title: t("任务申请卡数（逻辑量）", "Requested GPUs (logical)") }, [gpus(requested),
          scheduled != null && scheduled !== requested ? el("small", { class: "pai-muted" }, [t(` · 调度 ${gpus(scheduled)}`, ` · sched ${gpus(scheduled)}`)]) : null]),
        el("td", { "data-label": label("compute"), class: "c-bar" }, [el("span", { class: "pai-inline" }, [bar(w.compute, { title: tip, stale: w.stale }),
          w.low ? el("small", { class: "pai-low" }, [t(`${w.low} 卡<${LOW}%`, `${w.low} <${LOW}%`)]) : null])]),
        el("td", { "data-label": label("memory"), class: "c-sec c-bar" }, [bar(w.memory, { memory: true, stale: w.stale })]),
        el("td", { "data-label": t("单卡计算", "Per GPU"), class: "c-sec" }, [strip(w)]),
        el("td", { "data-label": t("CPU · 内存", "CPU · RAM"), class: "c-sec" }, [hostCell(w)]),
        el("td", { "data-label": t("节点", "Node") }, [nodeCell(w)]),
        el("td", { "data-label": t("状态", "State") }, [el("span", { class: "pai-inline" }, [stateCell(w), w.stale ? el("small", { class: "pai-low" }, [t("陈旧", "stale")]) : null])]),
      ]);
    });
    return el("div", { class: "pai-table-scroll" }, [el("table", { class: "pai-table pai-wl-table" }, [
      el("thead", {}, [head]),
      el("tbody", {}, body.length ? body : [el("tr", {}, [el("td", { colspan: cols.length, class: "pai-empty" }, [t("没有符合条件的任务", "No matching workloads")])])]),
    ])]);
  }

  function workloadsPanel(m, opts) {
    opts = opts || {};
    const host = el("div");
    const types = [["all", t("全部", "All"), m.workloads.length], ["dsw", "DSW", m.workloads.filter((w) => w.WorkloadType === "dsw").length],
      ["dlc", "DLC", m.workloads.filter((w) => w.WorkloadType === "dlc").length]];
    if (m.workloads.some((w) => w.oversold)) types.push(["oversold", t("闲时", "Idle-time"), m.workloads.filter((w) => w.oversold).length]);
    if (!types.some(([k]) => k === ui.type)) ui.type = "all";
    const seg = el("div", { class: "pai-seg" }, types.map(([k, label, n]) => el("button", {
      "data-k": k, onclick: () => { ui.type = k; draw(); } }, [label, el("span", { class: "count" }, [String(n)])])));
    const search = el("input", { type: "search", class: "pai-search", value: ui.q, placeholder: t("搜索任务 / 用户 / 节点", "Search workload / user / node"),
      "aria-label": t("搜索任务", "Search workloads"), oninput: (e) => { ui.q = e.target.value; draw(); } });
    function draw() {
      const q = ui.q.trim().toLowerCase();
      let list = m.workloads.filter((w) => ui.type === "all" || (ui.type === "oversold" ? w.oversold : w.WorkloadType === ui.type));
      if (q) list = list.filter((w) => [w.WorkloadName, w.WorkloadId, w.UserName, w.quota, ...w.nodes.map((n) => n.name)]
        .some((s) => String(s || "").toLowerCase().includes(q)));
      const total = list.length;
      if (opts.limit && !q && ui.type === "all") list = list.slice().sort((a, b) => (num(b.requested_gpu) ?? 0) - (num(a.requested_gpu) ?? 0)).slice(0, opts.limit);
      const sortNote = ui.sort === "low" ? el("div", { class: "pai-sort-note" }, [
        t(`按“近 10 分钟计算 <${LOW}%”的卡数排序`, `Sorted by GPUs with 10-min compute under ${LOW}%`),
        el("button", { type: "button", class: "pai-link-btn", onclick: () => { ui.sort = "gpu"; ui.desc = true; draw(); } }, [t("恢复默认排序", "Reset sort")])]) : null;
      UI.live(host).replaceChildren(...[sortNote, workloadsTable(list, { redraw: draw }),
        opts.limit && total > list.length ? el("a", { class: "pai-more", href: href("workloads") }, [t(`查看全部 ${total} 个任务 →`, `All ${total} workloads →`)]) : null].filter(Boolean));
      UI.live(seg).querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.k === ui.type));
    }
    draw();
    const unmapped = m.sx.unmapped.length, borrowedUnmapped = m.sx.borrowedUnmapped.length;
    return panel(opts.title || t("运行任务", "Workloads"), [
      borrowedUnmapped ? el("div", { class: "pai-note oversold" }, [t(
        `${borrowedUnmapped} 个闲时借用任务的物理映射尚未完整确认；已有映射显示在节点列，缺失部分保持未知。借用计入团队占用，不增加物理容量。GPU 列为任务申请量。`,
        `${borrowedUnmapped} borrowing workloads have incomplete physical mappings. Confirmed mappings appear in the node column; missing mappings stay unknown. Borrowing is included in team allocation without adding capacity. GPU is the requested amount. `), doc("idle")]) : null,
      unmapped ? el("div", { class: "pai-note" }, [t(
        `${unmapped} 个配额内任务有单卡指标，但没有可信的物理节点关联（节点列显示"未关联"）；它们的卡不计入上方物理卡统计。`,
        `${unmapped} in-quota workloads have GPU metrics without trusted node mapping ("Unmapped"); they are not counted as physical cards.`)]) : null,
      host,
    ], { tools: el("div", { class: "pai-tools" }, [search, seg]) });
  }

  // ── 用户与配额 ─────────────────────────────────────────
  function conflictFlag(u) {
    if (u.conflict) return el("span", { class: "pai-flag", title: t("配额统计用量为 0，但该用户仍有配额内申请 GPU 的运行任务；来源口径不一致，不视为未使用", "Quota-counted usage is 0 while in-quota GPU workloads are running; sources disagree, not treated as unused") },
      [t("口径冲突", "Mismatch")]);
    const queued = u.workloads.filter((w) => w.queued);
    if (queued.length) return el("span", { class: "pai-chip " + (queued.some((w) => w.unschedulable) ? "bad" : "warn") },
      [t(`排队 ${queued.length}`, `${queued.length} queued`)]);
    if (u.oversoldGpu) return oversoldChip(t(`闲时 ${gpus(u.oversoldGpu)}`, `Idle-time ${gpus(u.oversoldGpu)}`));
    return el("span", { class: "pai-dash" }, ["—"]);
  }

  function quotaChips(u) {
    if (!u.quotaUse.length) return el("span", { class: "pai-dash" }, ["—"]);
    return el("span", { class: "pai-inline" }, u.quotaUse.map((q) => el("a", { class: "pai-user-chip" + (q.oversold ? " oversold" : ""), href: href("quota", q.id),
      title: q.oversold ? OVERSOLD_TIP() : t("常规运行任务卡数（优先调度量，缺失时用申请量）", "Running GPUs (scheduled, requested as fallback)") },
      [q.name, el("b", {}, [gpus(q.gpus)]), q.oversold ? t(" 闲时", " idle-time") : null])));
  }

  function usersTable(users, compact, limit) {
    let rows = users.slice().sort((a, b) => (num(b.submitted_gpu) ?? 0) - (num(a.submitted_gpu) ?? 0) || (a.Username || "").localeCompare(b.Username || ""));
    if (limit) rows = rows.slice(0, limit);
    const userCell = (u) => compact
      ? el("div", { class: "pai-user-cell" }, [link(u.Username, href("user", u.UserId)),
        u.quotaUse.length ? el("small", {}, [u.quotaUse.map((q) => q.name + (q.oversold ? t("（闲时）", " (idle-time)") : "")).join(" · ")]) : null])
      : link(u.Username, href("user", u.UserId));
    const lowCell = (u) => (u.low ? el("span", { class: "pai-low" }, [String(u.low)]) : "0");
    // [列名, 取值, 列的类别]：true 为数值列（等宽右对齐），"c-bar" 为均值条列（和左右的列多留一段空）
    const cols = (compact
      ? [[t("用户", "User"), userCell], [t("任务", "Jobs"), (u) => gpus(u.running_workloads), true], [t("申请 GPU", "Requested"), (u) => gpus(u.submitted_gpu), true],
        [t("计算均值", "Compute"), (u) => bar(u.compute, { stale: u.stale }), "c-bar"], [t("显存均值", "Memory"), (u) => bar(u.memory, { memory: true, stale: u.stale }), "c-bar"],
        [t("核对", "Check"), conflictFlag]]
      : [[t("用户", "User"), userCell], [t("运行任务", "Running"), (u) => gpus(u.running_workloads), true],
        [t("申请 GPU", "Requested GPU"), (u) => gpus(u.submitted_gpu), true], [t("所在配额", "Quotas"), quotaChips],
        [t("配额统计用量", "Quota-counted usage"), (u) => gpus(u.used_gpu), true], [t("已映射物理卡", "Mapped GPUs"), (u) => String(u.mapped), true],
        [t("计算均值", "Compute"), (u) => bar(u.compute, { stale: u.stale }), "c-bar"], [t("显存均值", "Memory"), (u) => bar(u.memory, { memory: true, stale: u.stale }), "c-bar"],
        [t(`计算<${LOW}%`, `<${LOW}%`), lowCell], [t("核对", "Check"), conflictFlag]]);
    const body = rows.map((u) => el("tr", { "data-refresh-key": u.UserId }, cols.map(([label, cell, kind]) => el("td", { "data-label": label, class: colClass(kind) }, [cell(u)]))));
    return el("div", { class: "pai-table-scroll" }, [el("table", { class: "pai-table" + (compact ? " compact" : "") }, [
      el("thead", {}, [el("tr", {}, cols.map(([label, , kind]) => el("th", { class: colClass(kind) }, [label])))]),
      el("tbody", {}, body.length ? body : [el("tr", {}, [el("td", { colspan: cols.length, class: "pai-empty" }, [t("当前无记录", "No records")])])]),
    ])]);
  }

  // ── 曲线 ───────────────────────────────────────────────
  function cssVar(name, fallback) {
    return getComputedStyle(document.body).getPropertyValue(name).trim() || fallback;
  }

  function seriesChart(dom, groups) {
    const text = cssVar("--chart-text", "#93a0b4"), ink = cssVar("--ink", "#eef2f8");
    const colors = UI.Palette.seriesColors(groups.filter((g) => !g.mean).length);
    const chart = window.LiveDOM ? LiveDOM.chart(dom) : echarts.init(dom);
    chart.setOption({
      backgroundColor: "transparent", color: colors, animation: false,
      textStyle: { fontFamily: cssVar("--mono", "monospace") },
      // richText 模式：Pod/GPU 维度来自云端，避免作为 HTML 渲染。
      tooltip: { trigger: "axis", renderMode: "richText", backgroundColor: cssVar("--tooltip-bg", "#141924"),
        borderColor: cssVar("--tooltip-border", "#2c3543"), textStyle: { color: ink },
        valueFormatter: (v) => (v == null ? "—" : Number(v).toFixed(1) + "%") },
      legend: { type: "scroll", top: 0, left: 0, right: 0, icon: "path://M0,0H14V2H0Z", itemWidth: 14, itemHeight: 2, itemGap: 18, textStyle: { color: text, fontSize: 11, fontFamily: cssVar("--mono", "monospace") } },
      grid: { left: 36, right: 8, top: 34, bottom: 24 },
      xAxis: { type: "time", axisLine: { lineStyle: { color: cssVar("--chart-axis", "#3a4453") } }, axisLabel: { color: text, hideOverlap: true, fontFamily: cssVar("--mono", "monospace"), fontSize: 11 }, splitLine: { show: false } },
      yAxis: { type: "value", min: 0, max: 100, splitNumber: 4, axisLabel: { color: text, fontFamily: cssVar("--mono", "monospace"), fontSize: 11 }, splitLine: { lineStyle: { color: cssVar("--chart-split", "#212836"), type: [2, 3] } } },
      series: groups.map((g) => ({ name: g.name, type: "line", showSymbol: false, connectNulls: false, data: g.values,
        lineStyle: g.mean ? { width: 2.5, color: ink } : { width: 1.2, opacity: 0.6 },
        itemStyle: g.mean ? { color: ink } : undefined, z: g.mean ? 5 : 2,
        emphasis: { focus: "series", lineStyle: { width: g.mean ? 3 : 2.5, opacity: 1 } } })),
    });
    GM.onResize(chart);
    return chart;
  }

  async function drawSeries(host, w) {
    const grid = el("div", { class: "grid2 pai-charts" });
    const boxes = {};
    const charts = [["compute", t("计算利用率 %", "Compute %"), ["compute"]], ["memory", t("显存使用率 %", "GPU memory %"), ["memory"]],
      ["host", t("CPU / 内存利用率 %（占 Pod limit）", "CPU / RAM % of pod limit"), ["cpu", "ram"]]];
    for (const [key, title] of charts) {
      boxes[key] = el("div", { class: "pai-chart-box" }, [el("h3", {}, [title]), el("div", { class: "pai-chart-slot" }, [note(t("加载中…", "Loading…"))])]);
      grid.appendChild(boxes[key]);
    }
    host.appendChild(panel(t("最近 1 小时", "Last hour"), [
      note(t("云监控 60 秒源点按 120 秒桶取均值；缺测留空，不连线。曲线保持任务 / Pod / GPU 原始维度，不回推物理节点。",
        "60s source points averaged into 120s buckets; gaps stay empty. Series keep workload / Pod / GPU dimensions.")),
      grid,
    ]));
    let data;
    try { data = await API.paiSeries(w.WorkloadId); } catch (e) {
      if (!host.isConnected) return;
      if (!GM.refreshFailed?.(host)) PageRecovery.show();
      Object.values(boxes).forEach((b) => b.lastChild.replaceChildren(note(t("曲线读取失败", "Failed to load series"))));
      return;
    }
    if (!host.isConnected) return;
    const pods = [...new Set(data.points.map((p) => p.pod))];
    for (const [key, , metrics] of charts) {
      const slot = boxes[key].lastChild;
      const rows = data.points.filter((p) => metrics.includes(p.metric));
      if (!rows.length) { slot.replaceChildren(note(t("暂无指标", "No metrics"))); continue; }
      const groups = new Map();
      rows.forEach((p) => { if (!groups.has(p.series_id)) groups.set(p.series_id, []); groups.get(p.series_id).push(p); });
      const series = [...groups.values()].sort((a, b) => a[0].pod.localeCompare(b[0].pod)
        || a[0].gpu.localeCompare(b[0].gpu, undefined, { numeric: true })).map((points) => {
        points.sort((a, b) => a.ts - b.ts);
        const values = [];
        points.forEach((p, i) => {
          if (i && p.ts - points[i - 1].ts > 120) values.push([(points[i - 1].ts + 120) * 1000, null]);
          values.push([p.ts * 1000, p.mean]);
        });
        const label = key === "host" ? (points[0].metric === "cpu" ? "CPU" : t("内存", "RAM")) : "GPU " + points[0].gpu;
        return { name: (pods.length > 1 ? `P${pods.indexOf(points[0].pod) + 1}·` : "") + label, values };
      });
      // 均值线：同一时间桶内有值的卡取平均，缺测卡不计 0；只有一张卡时不重复画。
      if (key !== "host" && series.length > 1) {
        const buckets = new Map();
        series.forEach((g) => g.values.forEach(([ts, v]) => {
          if (v == null) return;
          const b = buckets.get(ts) || []; b.push(v); buckets.set(ts, b);
        }));
        const values = [...buckets].sort((a, b) => a[0] - b[0]).map(([ts, vs]) => [ts, vs.reduce((a, v) => a + v, 0) / vs.length]);
        const gapped = [];
        values.forEach((v, i) => { if (i && v[0] - values[i - 1][0] > 120000) gapped.push([values[i - 1][0] + 120000, null]); gapped.push(v); });
        series.push({ name: t("均值", "Mean"), values: gapped, mean: true });
      }
      const dom = el("div", { class: "chart pai-chart" });
      slot.replaceChildren(dom);
      seriesChart(dom, series);
    }
    if (data.truncated) grid.after(note(t("结果达到上限，部分曲线未展示。", "Result limit reached; some series are omitted.")));
  }

  Object.assign(window.PaiUI, { workloadsPanel, workloadsTable, usersTable, queueBanner, stateCell, drawSeries, conflictFlag });
})();
