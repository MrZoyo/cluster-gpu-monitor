// PAI 平台视图：只读本地快照；云凭证与云 API 请求从不进入浏览器。
// 口径约束：分配卡数、任务申请卡数、计算利用率、显存百分比分开展示；缺测保持未知，不计为 0%。
window.Views = window.Views || {};

// ── 模块登记：地址、首页卡片、状态灯来源和排行入口 ─────────────────
// 共享工具与各面板由 index.html 按顺序加载到 PaiUI。独立测试没有登记表时跳过登记。
window.Modules?.register({
  key: "pai",
  enabled: false,
  order: 10,
  interactive: ".pai-seg, .sortable, .pai-rank-more, .pai-link-btn",
  label: () => "PAI",
  path: () => "/pai",
  // 只有接口明确返回 enabled=true，或返回 503（已启用但快照暂不可用）时才显示 PAI；其余一律按未启用处理。
  async init() {
    try {
      const status = await API.paiStatus();
      this.enabled = status.enabled === true;
      // 裸金属页面顶部的提示由 PAI 配置下发，随这次探测一并取回，裸金属模块从 GM.state 读取。
      GM.state.baremetalNotice = status.baremetal_notice;
    } catch (error) {
      this.enabled = error?.status === 503;
      GM.state.baremetalNotice = "";
    }
  },
  route: (seg) => ({ view: "pai", params: { tab: seg[0] || "overview", id: seg.slice(1).map(decodeURIComponent).join("/") } }),
  refresh: () => 120,
  health: { source: "pai", label: "PAI", sourcesId: "paiSources",
    title: () => PaiUI.t("PAI 采集状态；裸金属状态见裸金属页面", "PAI collection status; bare-metal status is on its own page") },
  // 排行使用独立的周报时间窗，不用顶栏时间窗。
  ranking: { label: () => PaiUI.t("排行", "Ranking"), path: "/pai/ranking", active: (view, params) => params.tab === "ranking" },
  homeCard(root) {
    const { el, t, note, chip, meanPct, ago, nouns } = PaiUI;
    const { stat, strip } = Home;
    const pai = Home.card("pai-scope", "PAI", t("PAI 平台", "PAI platform"), t("配额 · 节点与单卡 · DSW / DLC 任务 · 用户", "Quotas · nodes & GPUs · DSW / DLC · users"), "/pai", t("进入 PAI →", "Open PAI →"));
    const loaded = API.paiOverview().then((raw) => {
      if (!root.isConnected) return;
      if (!raw.nodes && ["waiting", "disabled"].includes(raw.state)) {
        GM.setSourceHealth("pai", raw.state, null, root);
        pai.status.replaceChildren(chip(raw.state));
        pai.body.replaceChildren(note(t("暂无快照", "No snapshot yet")));
        return;
      }
      const m = PaiUI.prepare(raw), s = m.sx;
      pai.status.replaceChildren(...[chip(m.state), el("small", {}, [ago(m.updatedAt)]),
        s.unschedulable.length ? el("span", { class: "pai-chip bad" },
          [t(`${s.unschedulable.length} 个任务可能排不上`, `${s.unschedulable.length} at risk`)]) : null].filter(Boolean));
      GM.setSourceHealth("pai", m.state, m.updatedAt, root);
      pai.body.replaceChildren(
        el("div", { class: "home-stats" }, [
          stat(t("GPU 分配率", "GPU allocation"), UI.allocationPct(m.summary.pool_scheduled_gpus, m.summary.physical_gpus),
            PaiUI.allocationHint(), PaiUI.allocatedCount(m)),
          stat(t("任务计算均值", "Task compute"), meanPct(m.summary.task_compute_mean), PaiUI.taskMeanHint(m.summary), PaiUI.estimateMetric(m, "home")),
          stat(t("运行任务", "Running"), String(s.running)),
          stat(t("排队任务", "Queued"), String(s.queued.length)),
        ]),
        strip(m.cardsFlat.map((c) => c.state === "free" ? "free" : c.compute ? c.compute.value : null)),
        note([t(`每格一张物理卡（${s.physical}）。`, `One square per physical GPU (${s.physical}). `),
          s.oversoldGpu ? t(`闲时任务占用 ${s.oversoldGpu} 卡，已确认物理映射 ${s.borrowedMapped} 卡；属于图中自有池容量，不额外增加卡数。`, `Idle-time tasks occupy ${nouns(s.oversoldGpu, "GPU")}; ${s.borrowedMapped} ${Number(s.borrowedMapped) === 1 ? "has" : "have"} confirmed physical mappings. They belong to the owned pool and add no capacity. `) : "",
          s.unmapped.length ? t(`${s.unmapped.length} 个配额内任务未关联到节点。`, `${nouns(s.unmapped.length, "in-quota workload lacks", "in-quota workloads lack")} node mapping.`) : ""].join("")),
      );
    });
    return { node: pai.node, loaded };
  },
});

// ── PAI 模块 ───────────────────────────────────────────────
Views.pai = { async render(root, params) {
  const P = PaiUI;
  const { el, t, note, chip, href } = P;
  const tabName = { overview: t("总览", "Overview"), quotas: t("配额", "Quotas"), nodes: t("节点", "Nodes"), workloads: t("任务", "Workloads"), users: t("用户", "Users"), ranking: t("排行", "Ranking") };
  GM.crumb(tabName[params.tab] || "PAI", root);
  const raw = await API.paiOverview();
  if (!root.isConnected) return;
  root.classList.add("pai-scope");
  if (!raw.nodes) {
    GM.refreshFailed?.(root);
    GM.setSourceHealth("pai", raw.state, null, root);
    root.appendChild(el("section", { class: "panel pai-empty-state" }, [el("h3", {}, ["PAI"]), chip(raw.state),
      note(raw.state === "waiting" ? t("采集器尚未完成首轮采集。", "The collector has not finished its first round.") : t("PAI 模块未启用。", "The PAI module is disabled."))]));
    return;
  }
  const m = P.prepare(raw);
  GM.setSourceHealth("pai", m.state, m.updatedAt, root);
  const tab = params.tab || "overview";
  const activeTab = { node: "nodes", workload: "workloads", user: "users", quota: "quotas" }[tab] || tab;
  // 排行页与裸金属排行一致：左上角“返回总览”。
  if (tab === "ranking") root.appendChild(P.back(t("返回总览", "Back to overview"), "#/pai"));
  if (tab === "overview") {
    root.appendChild(P.header(m, P.kpis(m)));
  } else root.appendChild(P.slimHeader(m));
  const queue = P.queueBanner(m);
  if (queue) root.appendChild(queue);
  if (m.state !== "ok") root.appendChild(el("div", { class: "pai-note warn" }, [t(
    "部分来源陈旧或采集失败。页面保留最近成功值并标注陈旧，请结合底部来源时间判断。",
    "Some sources are stale or failed. Last good values are kept and marked stale; check source times below.")]));
  root.appendChild(P.tabs(m, activeTab));

  if (tab === "overview") {
    // 窄屏总览只展示摘要：前 5 位用户与前 5 个任务，其余通过各自标签页查看。
    const narrow = !!window.matchMedia?.("(max-width: 760px)").matches;
    const userLimit = narrow ? 5 : null;
    root.appendChild(P.heatPanel(m));
    root.appendChild(el("div", { class: "grid2 pai-grid2" }, [
      P.panel(t("用户", "Users"), [P.usersTable(m.users, true, userLimit),
        userLimit && m.users.length > userLimit ? el("a", { class: "pai-more", href: href("users") }, [t(`查看全部 ${m.users.length} 位用户 →`, `All ${m.users.length} users →`)]) : null],
      { tools: P.link(t("详情 →", "Details →"), href("users"), "pai-more") }),
      P.quotasPanel(m),
    ]));
    root.appendChild(P.workloadsPanel(m, { limit: narrow ? 5 : 8 }));
  } else if (tab === "ranking") {
    await P.rankingPanel(root);
    if (!root.isConnected) return;
  } else if (tab === "quotas") {
    root.appendChild(P.quotasTab(m));
  } else if (tab === "quota") {
    const q = (m.quotas || []).find((x) => x.quota_id === params.id);
    if (!q) root.appendChild(P.panel(t("配额未找到", "Quota not found"), [note(t("该配额不在当前快照中。", "This quota is not in the current snapshot.")), P.back(t("配额列表", "Quotas"), href("quotas"))]));
    else {
      await P.quotaDetail(root, m, q);
      if (!root.isConnected) return;
    }
  } else if (tab === "nodes") {
    root.appendChild(P.nodesPanel(m));
  } else if (tab === "node") {
    const n = m.nodes.find((x) => x.NodeName === params.id);
    const avgOf = (cards, metric) => { const xs = cards.map((c) => c[metric]).filter((x) => x && x.fresh).map((x) => x.value); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; };
    if (!n) root.appendChild(P.panel(t("节点未找到", "Node not found"), [P.back(t("节点列表", "Nodes"), href("nodes"))]));
    else {
      GM.crumb(t("节点 › ", "Nodes › ") + n.short, root);
      const byId = Object.fromEntries(m.workloads.map((w) => [w.WorkloadId, w]));
      const rows = n.cards.flatMap((c) => (c.assignments.length ? c.assignments : [null]).map((a) => [c, a]));
      root.appendChild(P.back(t("节点列表", "Nodes"), href("nodes")));
      root.appendChild(el("section", { class: "panel pai-panel" }, [
        el("div", { class: "pai-detail-title" }, [el("h2", { class: "mono" }, [n.short]), ...P.nodeChips(n)]),
        P.metaList([[t("完整名称", "Full name"), el("span", { class: "mono" }, [n.NodeName])], [t("型号", "Model"), `${n.GPUType || "—"} · ${P.gpus(n.GPU)} GPU`],
          [t("所属配额", "Quota"), n.quotaIds.length ? el("span", { class: "pai-inline" }, n.quotaIds.map((id, i) => P.link(n.quotaNames[i], href("quota", id)))) : "—"],
          [t("可分配 / 普通请求", "Allocatable / regular requests"), el("span", {
            title: t("节点原始请求计数可能不包含闲时借用；全部已定位占用见下项。", "The node request counter may exclude idle borrowing; all mapped allocation is shown below.")
          }, [`${P.gpus(n.AllocatableGPU)} / ${P.gpus(n.RequestGPU)}`])],
          [t("已定位占用 / 其中借用", "Mapped allocation / borrowed subset"), el("span", {
            title: t("按物理 GPU 卡号去重，借用是已定位占用的子集；陈旧映射仅作上次关联展示。", "Deduplicated by physical GPU index; borrowing is a subset of mapped allocation. Stale mappings show the last known assignment.")
          }, [`${n.assigned} / ${n.cards.filter((c) => c.borrowed).length}`,
            n.cards.some((c) => c.assignments.some((a) => !a.fresh)) ? el("small", { class: "pai-low" }, [t(" · 含上次关联", " · includes last seen")]) : null])],
          [t("节点状态", "Node state"), el("span", { class: "pai-inline" }, [chip(n.NodeStatus),
            n.healthPct != null ? el("span", {}, [t("健康度 ", "Health ") + Math.round(n.healthPct) + "%"]) : null,
            n.ReasonCode ? el("span", { class: "mono" }, [n.ReasonCode + (n.ReasonMessage ? " · " + n.ReasonMessage : "")]) : null,
            n.unhealthy || n.NodeStatus !== "Ready" ? P.doc("manageQuota", t("节点状态说明", "Node states")) : null,
            n.unhealthy ? P.doc("selfHeal") : null])],
          [t("Pod 映射", "Pod mapping"), chip(n.mapping_state)], [t("未见占用的卡", "No visible allocation"), String(n.free)]], "cols2"),
        ...n.healTasks.map((w) => el("div", { class: "pai-note warn" }, [P.healText(n, w), " ", P.link(t("查看任务", "Open workload"), href("workload", w.WorkloadId)), " ", P.doc("selfHeal")])),
        P.legend({ memory: true, cards: n.cards }),
        // 单卡行右侧放节点摘要，利用宽屏空间；窄屏自然换行到下方。
        el("div", { class: "pai-node-detail-row" }, [
          el("div", { class: "cards pai-cards-lg" }, n.cards.map((c) => P.card(c, { href: c.assignments[0] ? href("workload", c.assignments[0].workload_id) : null }))),
          P.miniMetrics([[t("计算均值", "Compute"), P.pct(avgOf(n.cards, "compute"))], [t("显存均值", "Memory"), P.pct(avgOf(n.cards, "memory"))],
            [t("有近期值的卡", "GPUs with data"), `${n.cards.filter((c) => c.compute?.fresh).length} / ${n.cards.length}`],
            [t(`计算<${P.LOW}% 卡`, `GPUs <${P.LOW}%`), String(n.cards.filter((c) => c.low).length)],
            [t("借入卡", "Borrowed in"), String(n.cards.filter((c) => c.borrowed).length)], [t("原配额空闲", "Quota idle"), String(n.free)]]),
        ]),
      ]));
      root.appendChild(P.panel(t("单卡归属", "Card assignments"), [el("div", { class: "pai-table-scroll" }, [el("table", { class: "pai-table compact" }, [
        el("thead", {}, [el("tr", {}, ["GPU", t("任务", "Workload"), "Owner", t("计算", "Compute"), t("显存", "Memory"), t("源采样", "Sampled")].map((h) => el("th", {}, [h])))]),
        el("tbody", {}, rows.map(([c, a]) => {
          const w = a && byId[a.workload_id];
          return el("tr", {}, [
            el("td", { "data-label": "GPU", class: "mono" }, ["#" + c.index]),
            el("td", { "data-label": t("任务", "Workload") }, [a ? P.link(w?.WorkloadName || a.workload_id, href("workload", a.workload_id)) : el("span", { class: "pai-muted" }, [c.state === "free" ? t("未见占用", "No allocation seen") : t("未知", "Unknown")]),
              a?.borrowed === true ? P.oversoldChip(t("闲时借用", "Idle borrowing")) : null,
              a && !a.fresh ? el("small", { class: "pai-low" }, [t(" 上次关联", " last seen")]) : null]),
            el("td", { "data-label": "Owner" }, [a ? P.link(a.owner_name, href("user", a.owner_id)) : "—"]),
            el("td", { "data-label": t("计算", "Compute") }, [P.bar(c.compute?.value)]),
            el("td", { "data-label": t("显存", "Memory") }, [P.bar(c.memory?.value, { memory: true })]),
            el("td", { "data-label": t("源采样", "Sampled") }, [c.compute ? P.clock(c.compute.sampled_at) : "—"]),
          ]);
        })),
      ])])]));
    }
  } else if (tab === "users") {
    root.appendChild(P.panel(t("用户资源", "User resources"), [
      el("div", { class: "pai-note" }, [t("归属为 RAM Owner / 提交者，不代表共享容器内的逐进程使用人。申请 GPU 为任务逻辑量；Quota 用量来自配额接口，二者可能不一致。",
        "Attribution is the RAM owner / submitter, not processes inside shared containers. Requested GPU is logical; quota usage comes from the quota API and may differ.")]),
      P.usersTable(m.users, false)]));
  } else if (tab === "user") {
    const u = m.users.find((x) => x.UserId === params.id);
    root.appendChild(P.back(t("用户列表", "Users"), href("users")));
    if (!u) root.appendChild(P.panel(t("用户未找到", "User not found"), [note(t("该用户不在当前快照中。", "This user is not in the current snapshot."))]));
    else {
      GM.crumb(t("用户 › ", "Users › ") + u.Username, root);
      root.appendChild(el("section", { class: "panel pai-panel" }, [
        el("div", { class: "pai-detail-title" }, [el("h2", {}, [u.Username]), P.conflictFlag(u)]),
        P.miniMetrics([[t("运行任务", "Running"), P.gpus(u.running_workloads)], [t("申请 GPU", "Requested GPU"), P.gpus(u.submitted_gpu)],
          [t("配额统计用量", "Quota-counted usage"), P.gpus(u.used_gpu)], [t("已映射物理卡", "Mapped GPUs"), String(u.mapped)],
          [t("当前占用 GPU", "Occupied GPUs"), P.gpus(u.occupiedGpu)],
          [t("其中：池内借用 GPU", "Of which: borrowed GPUs"), P.gpus(u.oversoldGpu)],
          [t("计算均值", "Compute"), P.pct(u.compute)], [t("显存均值", "Memory"), P.pct(u.memory)], [t(`计算<${P.LOW}% 卡`, `GPUs <${P.LOW}%`), String(u.low)]]),
        u.oversoldGpu ? el("div", { class: "pai-note oversold" }, [t(
          `其中 ${P.gpus(u.oversoldGpu)} 卡为自有池内借用，已计入当前占用，不增加池容量。已确认的物理节点与 GPU 卡号见任务详情；配额记账可能不含借用，原 Quota 需要时任务暂停、释放资源并重新等待。`,
          `${P.gpus(u.oversoldGpu)} borrowed GPUs are included in occupied GPUs without adding pool capacity. Workload details show confirmed nodes and GPU indices. Quota counters may exclude borrowing; workloads pause, release GPUs and requeue when reclaimed. `), P.doc("idle")]) : null,
        u.conflict ? el("div", { class: "pai-note warn" }, [t("Quota 用量为 0，但该用户仍有申请 GPU 的运行任务。来源口径不一致，页面不把该用户视为未使用。",
          "Quota usage is 0 while this user has running GPU workloads. The sources disagree; the user is not treated as idle.")]) : null,
      ]));
      root.appendChild(P.panel(t("任务", "Workloads"), [P.workloadsTable(u.workloads, { static: true, hideOwner: true })]));
    }
  } else if (tab === "workload") {
    const w = m.workloads.find((x) => x.WorkloadId === params.id);
    root.appendChild(P.back(t("任务列表", "Workloads"), href("workloads")));
    if (!w) root.appendChild(P.panel(t("任务未找到", "Workload not found"), [note(t("任务不存在或已离开活跃列表。", "Missing or no longer active."))]));
    else {
      GM.crumb(t("任务 › ", "Workloads › ") + w.WorkloadName, root);
      const pods = [...new Set(w.gpus.map((g) => g.pod))];
      const dimCard = (g) => ({ index: g.gpu, assignments: [], physical: g.physical, state: g.compute ? "measured" : "assigned",
        compute: g.compute && { value: g.compute.value, sampled_at: g.compute.ts, fresh: g.compute.fresh, recent: g.compute.recent_mean, recent_n: g.compute.recent_n },
        memory: g.memory && { value: g.memory.value, sampled_at: g.memory.ts, fresh: g.memory.fresh },
        stale: !!(g.compute && !g.compute.fresh), low: P.isLow(g.compute) });
      const scheduled = P.num(w.scheduled_gpu), requested = P.num(w.requested_gpu);
      root.appendChild(el("section", { class: "panel pai-panel" }, [
        el("div", { class: "pai-detail-title" }, [P.typeChip(w.WorkloadType), el("h2", {}, [w.WorkloadName]), P.stateCell(w), w.oversold ? P.oversoldChip() : null]),
        P.metaList([
          ["Owner", P.link(w.UserName, href("user", w.UserId))], [t("配额", "Quota"), w.QuotaId ? P.link(w.quota, href("quota", w.QuotaId)) : w.quota],
          [t("申请 / 调度 GPU", "Requested / scheduled"), `${P.gpus(requested)} / ${P.gpus(scheduled)}`],
          [t("资源来源", "Capacity"), w.oversold
            ? el("span", { class: "pai-inline" }, [P.oversoldChip(t("闲时借用（自有资源）", "Borrowed (owned pool)")),
              el("span", { class: "pai-muted" }, [t("不新增容量/费用；原 Quota 需要时暂停、释放资源并重新等待", "No additional capacity/charges; paused and requeued when reclaimed")]), P.doc("idle")])
            : el("span", {}, [w.queued ? t("排队中，尚未分配", "Queued, not yet allocated") : t("配额内", "Inside the quota")])],
          [t("优先级", "Priority"), w.priority != null ? el("span", { class: "pai-inline" }, [String(w.priority), P.doc("preempt", t("抢占规则", "Preemption"))]) : "—"],
          w.WorkloadType === "dlc" ? [t("提交策略", "Idle-resource policy"), w.job
            ? el("span", { class: "pai-inline" }, [el("span", {}, [P.strategyText(w.strategy)]), P.doc("idle")])
            : el("span", { class: "pai-muted" }, [t("任务详情尚未取得", "Job detail not fetched yet")])] : null,
          w.WorkloadType === "dlc" && w.job ? [t("自动容错", "Fault tolerance"), el("span", { class: "pai-inline" }, [
            w.job.aimaster == null ? t("AIMaster 状态未知", "AIMaster unknown") : w.job.aimaster ? t("已开启 AIMaster", "AIMaster on") : t("未开启 AIMaster", "AIMaster off"),
            w.oversold && w.job.aimaster === false ? el("small", { class: "pai-low" }, [t("借用资源被收回时暂停并重新等待；业务恢复进度取决于作业配置", "Borrowing pauses and requeues after reclaim; workload recovery depends on its configuration")]) : null])] : null,
          w.specs.length ? [t("Pod 规格", "Pod spec"), w.specs.map(P.specText).join("；")] : null,
          [t("CPU / 内存申请", "Requested CPU / RAM"), [w.requested_cpu != null ? t(`${P.gpus(w.requested_cpu)} 核`, `${P.gpus(w.requested_cpu)} cores`) : "—",
            w.requested_mem_gib != null ? `${P.gpus(Math.round(w.requested_mem_gib))} GiB` : "—"].join(" / ")],
          [t("物理节点", "Node"), w.nodes.length ? el("span", {}, w.nodes.flatMap((n, i) => [i ? ", " : null,
            P.link(n.short, href("node", n.name), "mono"), " · GPU " + P.rangeText(n.indices)]))
            : el("span", { class: "pai-muted" }, [w.oversold ? t("闲时 Pod 映射尚未确认", "Borrowed Pod mapping not yet confirmed")
              : w.metrics.length ? t("未关联（有单卡指标）", "Unmapped (has GPU metrics)") : "—"])],
          [t("任务 ID", "Workload ID"), el("span", { class: "mono" }, [w.WorkloadId])],
        ], "cols2"),
        w.healNode ? el("div", { class: "pai-note warn" }, [P.healText(w.healNode, w), " ", P.doc("selfHeal")]) : null,
        w.queued ? el("div", { class: "pai-note " + (w.unschedulable ? "bad" : "warn") }, [
          t(`排队中${P.num(w.queue_position) ? `，第 ${w.queue_position} 位` : ""}${w.queuedFor != null ? `，已等 ${P.dur(w.queuedFor)}` : ""}。`,
            `Queued${P.num(w.queue_position) ? ` at #${w.queue_position}` : ""}${w.queuedFor != null ? `, waiting ${P.dur(w.queuedFor)}` : ""}. `),
          ...w.blockers.map((b) => el("div", {}, [b.text])), P.doc("schedule")]) : null,
        P.miniMetrics([...(w.gpus.length ? [[t("有近期值的卡", "GPUs with data"), `${w.measured} / ${w.gpus.length}`], [t("计算均值", "Compute"), P.pct(w.compute)],
          [t("显存均值", "GPU memory"), P.pct(w.memory)], [t(`计算<${P.LOW}%`, `<${P.LOW}%`), String(w.low)]] : []),
          [t("CPU 利用率", "CPU"), P.pct(w.cpu)], [t("内存利用率", "RAM"), P.pct(w.ram)]]),
      ]));
      if (w.gpus.length) {
        root.appendChild(P.panel(t("单卡当前值", "Current per-GPU values"), [
          ...pods.map((pod) => el("div", { class: "pai-pod" }, [
            pods.length > 1 || w.WorkloadType === "dlc" ? el("div", { class: "pai-pod-name mono" }, [`P${pods.indexOf(pod) + 1} · ${pod}`]) : null,
            el("div", { class: "cards pai-cards-lg" }, w.gpus.filter((g) => g.pod === pod).map((g) => P.card(dimCard(g), { index: g.gpu, label: `${pod} / GPU ${g.gpu}` }))),
          ])),
          note(t("卡号是云监控的 Pod 内编号（从 0 起）；能配对时悬停可看对应的物理卡，逐卡位置按升序推断。", "GPU numbers are CloudMonitor's in-Pod indexes (from 0); when they can be paired, hover for the physical card — per-card positions are inferred by ascending order.")),
        ], { tools: P.legend({ memory: true, cards: w.gpus.map(dimCard) }) }));
      } else {
        root.appendChild(P.panel(t("单卡指标", "GPU metrics"), [note(requested ? t("源未返回该任务的单卡指标；保持未知，不计为 0%。", "No GPU metrics returned; kept unknown, not 0%.") : t("该任务未申请 GPU。", "This workload requests no GPUs."))]));
      }
      if (w.gpus.length || w.hostMetrics.length) {
        await P.drawSeries(root, w);
        if (!root.isConnected) return;
      }
      root.appendChild(el("details", { class: "panel pai-sources" }, [
        el("summary", {}, [t("源维度明细", "Source dimensions")]),
        el("div", { class: "pai-table-scroll" }, [el("table", { class: "pai-table compact" }, [
          el("thead", {}, [el("tr", {}, ["Pod / GPU", t("指标", "Metric"), t("值", "Value"), t("源采样时间", "Sampled at")].map((h) => el("th", {}, [h])))]),
          el("tbody", {}, [...w.metrics, ...w.hostMetrics].map((x) => el("tr", {}, [
            el("td", { class: "mono", "data-label": "Pod / GPU" }, [x.pod + " / " + x.gpu]),
            el("td", { "data-label": t("指标", "Metric") }, [{ compute: t("计算", "Compute"), memory: t("显存", "GPU memory"), cpu: "CPU", ram: t("内存", "RAM") }[x.metric] || x.metric]),
            el("td", { "data-label": t("值", "Value") }, [P.pct1(x.value) + (x.fresh ? "" : t(" · 陈旧", " · stale"))]),
            el("td", { "data-label": t("源采样时间", "Sampled at") }, [P.clock(x.ts)]),
          ]))),
        ])]),
      ]));
    }
  } else {
    root.appendChild(P.workloadsPanel(m, { title: t("DSW / DLC 任务", "DSW / DLC workloads") }));
  }
  root.appendChild(P.docsPanel());
  root.appendChild(P.sourcesPanel(m));
}};
