// PAI 配额列表与详情。统计卡片复用排行的时间与数值格式。
(() => {
  "use strict";
  const { el, t, LOW, ui, num, pct, pct1, gpus, href, link, note, methodDetails, nouns, chip, doc,
    OVERSOLD_TIP, oversoldChip, colClass, bar, panel, back, metaList, miniMetrics, cardParts, cell,
    legend, healText, nodeTile, workloadsTable, minuteClock, reportZone, hrs, share, relationText } = window.PaiUI;

  // 总览里的配额面板：每行一个配额，名称进入配额详情；人名 chip 超过上限折叠，状态标记只在异常时出现。
  function quotasPanel(m) {
    const list = m.quotaTree || (m.quotas || []);
    const anyBreakdown = list.some((q) => q.hasBreakdown);
    const MAX_CHIPS = 6;
    const userChip = (u, cls, title, suffix) => el("a", { class: "pai-user-chip" + (cls ? " " + cls : ""), href: href("user", u.id), title },
      [u.name, el("b", {}, [gpus(u.gpus)]), suffix || null]);
    const fold = (chips, rest) => (rest.length ? [...chips, el("span", { class: "pai-user-chip more", title: rest.map((u) => `${u.name} ${gpus(u.gpus)}`).join("\n") }, ["+" + rest.length])] : chips);
    return panel(t("配额", "Quotas"), [
      anyBreakdown ? quotaLegend() : null,
      el("div", { class: "pai-quotas" }, list.map((q) => {
        const cap = num(q.gpu_capacity), used = num(q.gpu_used), shown = quotaShown(q), root = q.isRoot;
        const who = fold(q.direct.slice(0, MAX_CHIPS).map((u) => userChip(u, "", t(`${u.jobs} 个配额内任务直接提交到 ${q.quota_name}，共申请 ${gpus(u.gpus)} 卡`, `${nouns(u.jobs, "in-quota workload")}, ${nouns(gpus(u.gpus), "GPU")} requested`))), q.direct.slice(MAX_CHIPS));
        if (num(q.childUsed) > 0) who.push(el("span", { class: "pai-user-chip child", title: t("子配额的用量合计，已包含在本配额中", "Subquota usage, included in this quota") },
          [t("子配额", "Subquotas"), el("b", {}, [gpus(q.childUsed)])]));
        if (q.borrowedBy.length) {
          const lent = q.borrowedBy.slice(0, MAX_CHIPS).map((u) => userChip(u, "borrowed", t(`${u.quota} 配额的任务占用本配额节点上的 ${gpus(u.gpus)} 张卡`, `${u.quota} workloads use ${nouns(gpus(u.gpus), "GPU")} on this quota's nodes`),
            u.quota !== q.parent?.quota_name ? " · " + u.quota : null));
          who.push(el("span", { class: "pai-quota-label" }, [t("父配额占用", "Parent quota usage")]), ...fold(lent, q.borrowedBy.slice(MAX_CHIPS)));
        }
        if (q.oversoldUsers.length) who.push(el("span", { class: "pai-quota-label" }, [t("闲时借用", "Idle borrowing")]), ...q.oversoldUsers.map((u) => userChip(u, "oversold", OVERSOLD_TIP())));
        const flags = [];
        if (q.oversold_enabled === false) flags.push(el("span", { class: "pai-chip warn",
          title: t("控制台“闲时共享”已关闭：本级和子级的空闲资源不供闲时任务使用。它不决定本配额的任务能否借用别处资源，那由任务的提交策略决定。接口：OversoldUsageConfig.Disabled",
            "Console idle sharing is off: idle capacity here and below is not offered to idle-time workloads. It does not decide whether this quota's workloads may borrow elsewhere; the job's policy does. API: OversoldUsageConfig.Disabled") },
          [t("闲时共享关闭", "Idle sharing off")]));
        if (q.nodesTotal && q.nodesSchedulable < q.nodesTotal) flags.push(el("span", { class: "pai-chip " + (q.nodesSchedulable ? "warn" : "bad"),
          title: t("绑定节点中状态就绪且健康的数量；配置容量不等于健康可调度的卡", "Bound nodes that are ready and healthy; configured capacity is not schedulable capacity") },
          [t(`可调度节点 ${q.nodesSchedulable}/${q.nodesTotal}`, `Schedulable nodes ${q.nodesSchedulable}/${q.nodesTotal}`)]));
        if (q.mismatch) flags.push(el("span", { class: "pai-flag", title: q.hasBreakdown
          ? t("常规运行任务卡数（优先调度量，缺失时用申请量）与配额接口的“本配额分配”不一致；页面不推断原因，需在 PAI 控制台核实。", "Running GPUs (scheduled, requested as fallback) differ from the quota's own allocation; check the PAI console.")
          : t("常规运行任务卡数（含子配额用量）与配额用量不一致；页面不推断原因，需在 PAI 控制台核实。", "Running GPUs (plus subquota usage) differ from quota usage; check the PAI console.") },
          [t(`任务申请 ${gpus(q.expected)} ≠ ${q.hasBreakdown ? "分配" : "用量"} ${gpus(q.reported)}`, `Requested ${gpus(q.expected)} ≠ ${q.hasBreakdown ? "allocated" : "used"} ${gpus(q.reported)}`)]));
        return el("div", { "data-refresh-key": q.quota_id, class: "pai-quota" + (root ? " root" : "") }, [
          el("div", { class: "pai-quota-main" }, [
            el("span", { class: "pai-quota-name", title: q.quota_name }, [root ? null : el("span", { class: "pai-quota-branch", "aria-hidden": "true" }, ["└"]),
              link(q.quota_name || q.quota_id, href("quota", q.quota_id), "pai-quota-link"), root ? el("small", {}, [t(" 根", " root")]) : null]),
            quotaBar(q),
            el("span", { class: "pai-quota-num", title: q.hasBreakdown ? t(`已分配 ${gpus(shown)}（AllocatedQuota，含父配额任务占用）；旧 UsedQuota ${gpus(used)}（官方已标弃用）`, `Allocated ${gpus(shown)} (AllocatedQuota, incl. parent workloads); legacy UsedQuota ${gpus(used)} (deprecated)`) : "" },
              [`${gpus(shown)} / ${gpus(cap)}`]),
            q.status && q.status !== "Ready" ? chip(q.status) : null,
          ]),
          flags.length || who.length ? el("div", { class: "pai-quota-users" }, [...flags, root && q.direct.length ? el("span", { class: "pai-quota-label" }, [t("直接提交", "Direct")]) : null, ...who]) : null,
        ]);
      })),
      methodDetails([
        t("数字为配额资源上的实际分配 / 容量，来自配额接口；父配额包含子配额，容量不可相加。", "Numbers are allocation / capacity from the quota API; parents include subquotas and capacities never add up."),
        t("人名按任务的 QuotaId 归入其直接提交的配额，卡数优先使用调度量，缺失时使用申请量；父配额任务落在子配额节点上时，列在该子配额的“父配额占用”下。",
          "Users are listed under the quota their workloads were submitted to, with scheduled GPUs (requested as fallback); parent-quota workloads placed on a subquota's nodes appear under that subquota as parent quota usage."),
        t("闲时借用是团队占用的子集，不增加容量。控制台“闲时共享”默认开启，只在关闭时标注；可调度节点少于绑定节点时标注数量。",
          "Idle borrowing is a subset of team allocation and adds no capacity. Console idle sharing is on by default and only flagged when off; schedulable nodes are flagged when fewer than bound nodes."),
      ]),
    ], { tools: link(t("全部配额 →", "All quotas →"), href("quotas"), "pai-more"), id: "paiQuotas" });
  }

  // ── 配额标签页：根配额 + 子配额卡片；详情页汇总该配额的节点、任务、用户与本周统计 ─────

  const quotaShown = (q) => (q.hasBreakdown ? num(q.allocated_gpu) : num(q.gpu_used));

  function quotaSegments(q) {
    const segs = q.hasBreakdown
      ? [["", q.self_allocated_gpu, t("本配额任务", "This quota")], ["child", q.descendants_allocated_gpu, t("子配额", "Subquotas")],
        ["borrowed", q.ancestors_allocated_gpu, t("父配额占用", "Used by parent quota")]]
      : [["", q.gpu_used, t("配额用量", "Quota usage")]];
    return segs.filter(([, v]) => num(v)).map(([cls, v, label]) => ({ cls, v: num(v), label }));
  }
  function quotaBar(q) {
    const cap = num(q.gpu_capacity);
    const width = (v) => (cap ? Math.max(0, Math.min(100, v / cap * 100)) : 0);
    return el("span", { class: "pai-quota-bar" }, quotaSegments(q).map((s) => el("i", { class: s.cls || null, style: `width:${width(s.v)}%`, title: `${s.label} ${gpus(s.v)}` })));
  }

  // 每格一张物理卡，按绑定节点分组；颜色语义与热力图一致。
  function quotaStrip(q) {
    return el("div", { class: "pai-q-strip" }, q.boundNodes.map((n) => el("span", {
      class: "pai-q-strip-node" + (n.NodeStatus !== "Ready" || n.unhealthy ? " cordoned" : ""),
      title: n.NodeName + (n.quotaNames.length ? " · " + n.quotaNames.join(", ") : "") },
    n.cards.map((c) => { const p = cardParts(c); return el("i", { class: p.cls.trim(), style: p.style }); }))));
  }

  function quotaFlags(q) {
    const flags = [];
    if (q.queued.length) flags.push(el("span", { class: "pai-chip " + (q.queued.some((w) => w.unschedulable) ? "bad" : "warn") }, [t(`排队 ${q.queued.length}`, `${q.queued.length} queued`)]));
    if (q.unhealthyNodes.length) flags.push(el("span", { class: "pai-chip bad" }, [t(`节点异常 ${q.unhealthyNodes.length}`, `${q.unhealthyNodes.length} unhealthy`)]));
    if (q.lowDims) flags.push(el("span", { class: "pai-chip held", title: t(`已分配但近 10 分钟计算 <${LOW}% 的卡`, `Allocated GPUs with 10-min compute under ${LOW}%`) }, [t(`${q.lowDims} 卡计算<${LOW}%`, `${nouns(q.lowDims, "GPU")} <${LOW}%`)]));
    // 方向固定为“借入 / 借出”：借入 = 本配额任务使用别处闲时资源；借出 = 闲时任务使用本配额节点。
    // 根配额的借入与借出是同一笔池内借用，只标一次。
    if (q.isRoot && q.borrowingGpu) flags.push(oversoldChip(t(`池内闲时借用 ${gpus(q.borrowingGpu)} 卡`, `${gpus(q.borrowingGpu)} GPU${q.borrowingGpu === 1 ? "" : "s"} borrowed within the pool`)));
    else {
      if (q.borrowingGpu) flags.push(oversoldChip(t(`借入 ${gpus(q.borrowingGpu)} 卡`, `Borrowing in ${gpus(q.borrowingGpu)}`)));
      if (q.cards.lent) flags.push(el("span", { class: "pai-chip lent", title: OVERSOLD_TIP() }, [t(`借出 ${q.cards.lent} 卡`, `Lending out ${q.cards.lent}`)]));
    }
    if (q.mismatch) flags.push(el("span", { class: "pai-flag", title: t("常规运行任务卡数与配额接口的分配不一致，需在 PAI 控制台核实", "Running GPUs differ from the quota's own allocation; check the PAI console") }, [t("申请≠分配", "Mismatch")]));
    return flags;
  }

  function quotaCard(q) {
    const cap = num(q.gpu_capacity), shown = quotaShown(q);
    const stat = (v, k, tone) => el("div", { class: "pai-q-stat" + (tone ? " " + tone : "") }, [el("b", {}, [v]), el("span", {}, [k])]);
    return el("a", { class: "pai-q-card" + (q.isRoot ? " root" : ""), href: href("quota", q.quota_id), "data-refresh-key": q.quota_id }, [
      el("div", { class: "pai-q-head" }, [
        el("div", { class: "pai-q-title" }, [
          el("div", { class: "pai-q-name" }, [el("b", { title: q.quota_name }, [q.quota_name || q.quota_id]),
            el("small", {}, [q.isRoot ? t("根配额 · 全池去重视图；子配额的任务与用户可能重叠，不可相加", "Root quota · deduplicated pool view; subquota workloads and users may overlap and never add up") : t("子配额", "Subquota")])]),
          el("div", { class: "pai-q-flags" }, [q.status && q.status !== "Ready" ? chip(q.status) : null, ...quotaFlags(q)]),
        ]),
        el("div", { class: "pai-q-cap", title: t("已分配 / 容量，来自配额接口；父配额包含子配额", "Allocated / capacity from the quota API; parents include subquotas") }, [
          el("b", {}, [gpus(shown)]), el("span", {}, [" / " + gpus(cap)]),
          el("small", {}, [cap && shown != null ? Math.round(shown / cap * 100) + "%" : ""])]),
      ]),
      quotaBar(q),
      el("div", { class: "pai-q-stats" }, [
        stat(`${q.nodesSchedulable} / ${q.nodesTotal}`, t("可调度节点", "Schedulable nodes"), q.nodesTotal && q.nodesSchedulable < q.nodesTotal ? "warn" : ""),
        stat(String(q.running.length), q.isRoot ? t("运行任务 · 去重", "Running · deduplicated") : t("运行任务", "Running"), ""),
        stat(String(q.users.length), q.isRoot ? t("用户 · 去重", "Users · deduplicated") : t("用户", "Users"), ""),
        stat(pct(q.nodeComputeMean), t("节点计算均值", "Node compute"), ""),
      ]),
      quotaStrip(q),
    ]);
  }

  function quotaLegend() {
    return el("div", { class: "pai-quota-legend" }, [
      el("span", {}, [el("i"), t("本配额任务", "This quota")]), el("span", {}, [el("i", { class: "child" }), t("子配额", "Subquotas")]),
      el("span", {}, [el("i", { class: "borrowed" }), t("父配额占用", "Parent quota usage")]),
      el("span", {}, [el("i", { class: "oversold" }), t("闲时借用（计入团队总占用）", "Borrowing (included in team total)")]),
    ]);
  }

  function quotasTab(m) {
    const roots = m.quotaTree.filter((q) => q.isRoot), rest = m.quotaTree.filter((q) => !q.isRoot);
    return panel(t("配额", "Quotas"), [
      ...roots.map(quotaCard),
      rest.length ? el("div", { class: "pai-q-grid" }, rest.map(quotaCard)) : null,
      quotaLegend(),
      methodDetails([
        t("已分配 / 容量来自配额接口；父配额包含子配额，容量不可相加。小格为绑定节点上的物理卡，颜色为实测计算利用率。", "Allocation / capacity come from the quota API; parents include subquotas and capacities never add up. Squares are physical GPUs on bound nodes, coloured by measured compute."),
        t("运行任务与用户同时按提交配额和实际落点归入：父配额任务跑在子配额节点上时也计入该子配额，每个任务只计一次。", "Running workloads and users count by submission quota and by placement: a parent-quota workload running on a subquota's nodes also counts there, each workload once."),
        t("闲时借用是任务占用的子集，不增加容量。方向固定为“借入 / 借出”：借入 = 本配额任务使用其他配额的闲时资源；借出 = 闲时任务使用本配额节点。根配额只标池内借用。", "Idle borrowing is a subset of task allocation and adds no capacity. Direction is always “borrowing in / lending out”: in = this quota's workloads using idle capacity elsewhere; out = idle-time workloads using this quota's nodes. The root quota only shows pool-internal borrowing."),
      ]),
    ], { tools: el("div", { class: "pai-tools" }, [doc("quota", t("配额", "Quotas")), doc("preempt", t("抢占", "Preemption")), doc("idle", t("闲时资源", "Idle-time"))]), id: "paiQuotaList" });
  }

  function quotaUsersTable(q) {
    const relText = (u) => [...u.rels].filter((r) => r === "ancestor" || r === "borrowed").map(relationText).join(" · ");
    const cols = [[t("用户", "User"), (u) => el("div", { class: "pai-user-cell" }, [link(u.name, href("user", u.id)), relText(u) ? el("small", {}, [relText(u)]) : null])],
      [t("任务", "Jobs"), (u) => el("span", {}, [String(u.jobs), u.queued ? el("small", { class: "pai-low" }, [t(` · 排队 ${u.queued}`, ` · ${u.queued} queued`)]) : null]), true],
      [t("占用 GPU", "GPUs"), (u) => gpus(u.gpus), true],
      [t("其中闲时", "Idle-time"), (u) => (u.oversold ? oversoldChip(gpus(u.oversold)) : el("span", { class: "pai-dash" }, ["—"])), true],
      [t("计算均值", "Compute"), (u) => bar(u.compute), "c-bar"],
      [t(`计算<${LOW}%`, `<${LOW}%`), (u) => (u.low ? el("span", { class: "pai-low" }, [String(u.low)]) : "0"), true]];
    return el("div", { class: "pai-table-scroll" }, [el("table", { class: "pai-table compact" }, [
      el("thead", {}, [el("tr", {}, cols.map(([label, , kind]) => el("th", { class: colClass(kind) }, [label])))]),
      el("tbody", {}, q.users.length ? q.users.map((u) => el("tr", { "data-refresh-key": u.id }, cols.map(([label, cell, kind]) => el("td", { "data-label": label, class: colClass(kind) }, [cell(u)]))))
        : [el("tr", {}, [el("td", { colspan: cols.length, class: "pai-empty" }, [t("当前无任务", "No workloads")])])]),
    ])]);
  }

  function quotaWorkloadsPanel(q) {
    const count = (rel) => q.workloads.filter((w) => q.relation.get(w.WorkloadId) === rel).length;
    const filters = [["all", t("全部", "All"), q.workloads.length], ["direct", t("直接提交", "Submitted here"), count("direct")],
      ["child", t("子配额", "Subquotas"), count("child")], ["ancestor", t("父配额任务", "Parent-quota"), count("ancestor")],
      ["borrowed", t("借出", "Lent out"), count("borrowed")]].filter(([k, , n]) => k === "all" || n);
    if (!filters.some(([k]) => k === ui.quota)) ui.quota = "all";
    const host = el("div");
    const draw = () => {
      const list = q.workloads.filter((w) => ui.quota === "all" || q.relation.get(w.WorkloadId) === ui.quota);
      UI.live(host).replaceChildren(workloadsTable(list, { redraw: draw, relation: q.relation }));
      UI.live(seg).querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.k === ui.quota));
    };
    const seg = el("div", { class: "pai-seg" }, filters.map(([k, label, n]) => el("button", { "data-k": k, onclick: () => { ui.quota = k; draw(); } }, [label, el("span", { class: "count" }, [String(n)])])));
    draw();
    return panel(t("任务", "Workloads"), [host], { tools: filters.length > 2 ? seg : null });
  }

  // 配额详情页复用排行数据：同一时间窗 10 分钟内不重复请求，减轻小规格生产实例负担；排行页仍每次刷新。
  const rankCache = new Map();
  async function cachedRanking(window) {
    const hit = rankCache.get(window);
    if (hit && Date.now() - hit.at < 600000) return hit.data;
    const data = await API.paiRanking(window);
    rankCache.set(window, { at: Date.now(), data });
    return data;
  }

  // 本周配额统计：复用排行接口的 Feature 行；根配额用其单列行。失败时只提示，不影响其余区块。
  async function quotaWeekPanel(host, q) {
    const body = el("div", { class: "pai-q-week" }, [note(t("读取中…", "Loading…"))]);
    host.appendChild(panel(t("本周统计", "This week"), [body], { tools: link(t("查看排行 →", "Ranking →"), href("ranking"), "pai-more"), id: "paiQuotaWeek" }));
    let data, staleAt = null;
    try { data = await cachedRanking("week"); } catch (e) {
      if (!host.isConnected) return;
      // Weekly history is optional: its failure must not discard a fresh overview draft.
      const previous = rankCache.get("week");
      if (!previous) {
        UI.live(body).dataset.rankingState = "error";
        UI.live(body).replaceChildren(note(t("排行读取失败", "Failed to load ranking"), "pai-note warn"));
        return;
      }
      data = previous.data;
      staleAt = previous.at;
    }
    if (!host.isConnected) return;
    UI.live(body).dataset.rankingState = staleAt == null ? "ok" : "stale";
    const notices = [];
    if (staleAt != null) notices.push(note(t(
      `周统计更新失败，保留上次成功结果（${minuteClock(staleAt / 1000, data.timezone)}）；不影响其他数据刷新。`,
      `Weekly statistics could not refresh; showing the last successful result (${minuteClock(staleAt / 1000, data.timezone)}). Other sections can still refresh.`), "pai-note warn"));
    const attributionKnown = data.feature_attribution?.fresh === true;
    if (data.root_quota && !attributionKnown) {
      const state = data.feature_attribution?.state;
      const reason = state === "stale" ? t("成员归属已过期", "Member attribution is stale")
        : state === "error" ? t("成员归属读取失败", "Member attribution could not be read") : t("成员归属尚未就绪", "Member attribution is not ready");
      notices.push(note(reason + t("，目前仅统计直接提交。", "; currently includes direct submissions only."), "pai-note warn"));
    }
    const row = q.isRoot ? data.root_quota : (data.features || []).find((f) => String(f.quota_id) === String(q.quota_id));
    const range = el("div", { class: "pai-rank-range" }, [el("span", { class: "mono" }, [`${minuteClock(data.since, data.timezone)} → ${minuteClock(data.until, data.timezone)}`]),
      el("span", {}, [reportZone(data) + (staleAt == null ? t(" · 本周进行中", " · week in progress") : t(" · 上次成功结果", " · last successful result"))])]);
    if (!row) { UI.live(body).replaceChildren(...notices, range, note(t("该排行窗口没有此配额的记录。", "No record for this quota in this ranking window."))); return; }
    const known = row.gpu_hours != null;
    const stat = (label, value, subs, extra) => el("div", { class: "pai-rank-stat" }, [el("span", {}, [label]), el("b", {}, [value]), extra || null, ...subs.filter(Boolean)]);
    const small = (text, tone) => el("small", { class: tone || null }, [text]);
    const meter = (v) => (v == null ? null : el("span", { class: "meter" }, [el("i", { style: `width:${Math.max(0, Math.min(100, v))}%` })]));
    const direct = row.direct_gpu_hours ?? row.gpu_hours, via = attributionKnown ? (row.root_attributed_gpu_hours ?? 0) : null;
    const coverage = row.gpu_hours ? share((row.measured_gpu_hours || 0) / row.gpu_hours * 100) : "—";
    UI.live(body).replaceChildren(...notices, range, el("div", { class: "pai-rank-stats pai-q-week-stats" }, [
      stat(t("占用 GPU·小时", "Occupied GPU-hours"), hrs(row.gpu_hours), [
        !known ? small(t("该窗口无任务历史", "No task history in this window"))
          : q.isRoot ? small(attributionKnown ? t(`仅直接提交；其中 ${hrs(via)} 已归入 Feature`, `Direct submissions only; ${hrs(via)} attributed to features`)
            : t("仅直接提交；归入 Feature 的用量未知", "Direct submissions only; usage attributed to features is unknown"))
            : small(t(`直接提交 ${hrs(direct)} · 从根配额归入 ${hrs(via)}`, `${hrs(direct)} direct · ${hrs(via)} from the root quota`)),
        row.oversold_gpu_hours > 0 ? small(t(`其中借入 ${hrs(row.oversold_gpu_hours)}`, `${hrs(row.oversold_gpu_hours)} borrowed in`)) : null]),
      stat(t("配额记账占用率", "Quota-reported utilization"), share(row.occupancy_pct), [small(t(`时间覆盖 ${share(row.quota_coverage_pct)}`, `${share(row.quota_coverage_pct)} coverage`))], meter(row.occupancy_pct)),
      stat(t("占用期间计算效率", "Compute while occupied"), pct1(row.hardware_efficiency_pct), [small(t(`指标覆盖 ${coverage}`, `${coverage} measured`))], meter(row.hardware_efficiency_pct)),
      stat(t("任务数", "Jobs"), row.workloads == null ? "—" : String(row.workloads), [known ? small(t("本窗口内出现过的任务", "Workloads seen in this window")) : null]),
    ]), note(t("GPU·小时 = 调度卡数 × 观测运行时长，含借用一次；配额记账占用率来自平台计数，可能不含池内借用。完整口径见排行页的统计说明。",
      "GPU-hours = scheduled GPUs × observed running time, borrowing counted once; quota-reported utilization comes from platform counters and may exclude pool borrowing. The ranking page documents the full method.")));
  }

  async function quotaDetail(root, m, q) {
    GM.crumb(t("配额 › ", "Quotas › ") + (q.quota_name || q.quota_id), root);
    root.appendChild(back(t("配额列表", "Quotas"), href("quotas")));
    const cap = num(q.gpu_capacity), shown = quotaShown(q), cs = q.cards;
    const linkQuota = (x) => link(x.quota_name || x.quota_id, href("quota", x.quota_id));
    const parentName = q.parent?.quota_name || t("父配额", "the parent quota");
    root.appendChild(el("section", { class: "panel pai-panel pai-q-detail" }, [
      el("div", { class: "pai-detail-title" }, [el("h2", {}, [q.quota_name || q.quota_id]),
        el("span", { class: "pai-chip muted" }, [q.isRoot ? t("根配额", "Root quota") : t("子配额", "Subquota")]),
        q.status && q.status !== "Ready" ? chip(q.status) : null, ...quotaFlags(q)]),
      el("div", { class: "pai-q-detail-grid" }, [
        metaList([
          [t("配额 ID", "Quota ID"), el("span", { class: "mono" }, [q.quota_id])],
          q.parent ? [t("父配额", "Parent"), linkQuota(q.parent)] : null,
          q.children.length ? [t("子配额", "Subquotas"), el("span", { class: "pai-inline" }, q.children.map(linkQuota))] : null,
          [t("已分配 / 容量", "Allocated / capacity"), el("span", { class: "pai-q-cap-line" }, [el("b", { class: "mono" }, [`${gpus(shown)} / ${gpus(cap)}`]), quotaBar(q)])],
          q.hasBreakdown ? [t("分配构成（当前）", "Allocation (current)"), t(`本配额任务 ${gpus(q.self_allocated_gpu)} · 子配额 ${gpus(q.descendants_allocated_gpu)} · 父配额占用 ${gpus(q.ancestors_allocated_gpu)}`,
            `This quota ${gpus(q.self_allocated_gpu)} · subquotas ${gpus(q.descendants_allocated_gpu)} · parent-quota workloads ${gpus(q.ancestors_allocated_gpu)}`)] : null,
          [t("绑定节点", "Bound nodes"), t(`${q.nodesTotal} 个 · 可接新任务 ${q.nodesSchedulable} 个`, `${q.nodesTotal} · ${q.nodesSchedulable} schedulable`)],
          [t("物理卡", "Physical GPUs"), t(`${cs.total} 张 · 本配额任务 ${cs.self} · 父配额任务 ${cs.ancestor} · 借出 ${cs.lent} · 原配额空闲 ${cs.free} · 未知 ${cs.unknown}`,
            `${cs.total} · this quota ${cs.self} · parent-quota ${cs.ancestor} · lent out ${cs.lent} · quota-idle ${cs.free} · unknown ${cs.unknown}`)],
          q.oversold_enabled != null ? [t("闲时共享", "Idle sharing"), el("span", { class: "pai-inline" }, [
            q.oversold_enabled ? t("开启：本级和子级空闲资源可供闲时任务使用", "On: idle capacity here and below may be used by idle-time workloads") : t("关闭", "Off"), doc("idle")])] : null,
          q.mismatch ? [t("核对", "Check"), el("span", { class: "pai-flag" }, [t(`任务申请 ${gpus(q.expected)} ≠ ${q.hasBreakdown ? "分配" : "用量"} ${gpus(q.reported)}`,
            `Requested ${gpus(q.expected)} ≠ ${q.hasBreakdown ? "allocated" : "used"} ${gpus(q.reported)}`)])] : null,
        ]),
        el("div", { class: "pai-q-detail-side" }, [
          miniMetrics([
            [t("运行任务", "Running"), String(q.running.length)], [t("排队", "Queued"), String(q.queued.length)],
            [t("用户", "Users"), String(q.users.length)], [t("任务占用 GPU", "Task GPUs"), gpus(q.scheduledGpu)],
            [t("其中借入", "Borrowed in"), gpus(q.borrowingGpu)], [t("节点计算均值", "Node compute"), pct(q.nodeComputeMean)],
            [t(`计算<${LOW}% 卡`, `GPUs <${LOW}%`), String(q.lowDims)], [t("原配额空闲卡", "Quota-idle GPUs"), String(cs.free)],
          ]),
          quotaStrip(q),
        ]),
      ]),
      q.ancestorJobs.length ? note(t(`${q.ancestorJobs.length} 个父配额任务跑在本配额节点上，占 ${cs.ancestor} 卡；它们按提交配额计入 ${parentName} 的用量，这里按实际落点列出。`,
        `${nouns(q.ancestorJobs.length, "parent-quota workload runs", "parent-quota workloads run")} on this quota's nodes (${nouns(cs.ancestor, "GPU")}); they count toward ${parentName} by submission and are listed here by placement.`)) : null,
      q.lentJobs.length ? el("div", { class: "pai-note oversold" }, [t(`借出 ${cs.lent} 卡给 ${q.lentJobs.length} 个闲时任务；本配额需要时会被回收。`,
        `${nouns(cs.lent, "GPU")} lent out to ${nouns(q.lentJobs.length, "idle-time workload")}; reclaimed when this quota needs them. `), doc("idle")]) : null,
      q.borrowingJobs.length ? el("div", { class: "pai-note oversold" }, [t(`借入 ${gpus(q.borrowingGpu)} 卡：本配额 ${q.borrowingJobs.length} 个任务正使用其他配额的闲时资源；已计入任务占用，不增加本配额容量。`,
        `Borrowing in ${nouns(gpus(q.borrowingGpu), "GPU")}: ${q.borrowingJobs.length} of this quota's workloads ${q.borrowingJobs.length === 1 ? "uses" : "use"} idle capacity elsewhere; counted as task GPUs without adding capacity. `), doc("idle")]) : null,
    ]));
    await quotaWeekPanel(root, q);
    if (!root.isConnected) return;
    root.appendChild(panel(t("绑定节点", "Bound nodes"), [
      ...q.unhealthyNodes.flatMap((n) => n.healTasks.map((w) => el("div", { class: "pai-note warn" }, [healText(n, w), " ", link(t("查看任务", "Open workload"), href("workload", w.WorkloadId)), " ", doc("selfHeal")]))),
      q.boundNodes.length ? el("div", { class: "pai-node-grid" }, q.boundNodes.map(nodeTile)) : note(t("该配额没有绑定节点。", "No nodes are bound to this quota.")),
    ], { tools: legend({ cards: q.boundNodes.flatMap((n) => n.cards) }) }));
    root.appendChild(quotaWorkloadsPanel(q));
    root.appendChild(panel(t("用户", "Users"), [quotaUsersTable(q)]));
  }

  Object.assign(window.PaiUI, { quotasPanel, quotasTab, quotaDetail });
})();
