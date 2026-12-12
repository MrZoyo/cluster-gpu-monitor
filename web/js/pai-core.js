// PAI 通用组件、格式化、交互状态与来源面板。
window.PaiUI = (() => {
  "use strict";
  const el = UI.el;
  const t = (zh, en) => (I18n.getLocale() === "zh" ? zh : en);
  // 已分配但计算 <5%：与裸金属"空闲"阈值一致，按近 10 分钟均值判断（至少 5 个分钟点），避免单分钟抖动。
  const LOW = 5;
  const RECENT_MIN_POINTS = 5;
  const isLow = (m) => !!(m && m.fresh && m.recent_n >= RECENT_MIN_POINTS && m.recent_mean != null && m.recent_mean < LOW);
  // 跨 120 秒自动刷新保留的交互状态，避免刷新后筛选、排序、展开被重置。
  const ui = { type: "all", q: "", sort: "gpu", desc: true, nodes: "all", quota: "all", sourcesOpen: false, queueOpen: false };

  const num = (v) => {
    const n = Number(v);
    return v == null || v === "" || !Number.isFinite(n) ? null : n;
  };
  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const pct = (v) => (v == null ? "—" : Math.round(v) + "%");
  const pct1 = (v) => (v == null ? "—" : Number(v).toFixed(1) + "%");
  const gpus = (v) => {
    const n = num(v);
    return n == null ? "—" : Number.isInteger(n) ? String(n) : n.toFixed(1);
  };
  // 快照时间是浮点秒；UI.ago 按整数秒格式化。
  const ago = (ts) => UI.ago(ts == null ? ts : Math.floor(ts));
  const clock = (ts) => (ts == null ? t("未知", "unknown") : new Date(ts * 1000).toLocaleString());
  const href = (...parts) => "#/pai/" + parts.map((p) => encodeURIComponent(p)).join("/");
  const link = (text, url, cls) => el("a", { href: url, class: cls || null }, [text || "—"]);
  const note = (text, cls) => el("p", { class: "note" + (cls ? " " + cls : "") }, [text]);
  // 口径说明：默认折叠、逐条保留原文；与排行页的统计说明同一视觉，不与状态数据争抢层级。
  function methodDetails(items, opts) {
    opts = opts || {};
    return el("details", { class: "pai-method" + (opts.cls ? " " + opts.cls : "") }, [
      el("summary", {}, [opts.title || t("统计口径", "How it is computed")]),
      el("ul", {}, items.filter(Boolean).map((x) => el("li", {}, Array.isArray(x) ? x : [x]))),
    ]);
  }
  const plural = (n, zh, en) => t(`${n} ${zh}`, `${n} ${en}${n === 1 ? "" : "s"}`);
  // 英文计数："1 GPU" / "2 GPUs"；n 可以是已格式化的字符串（"—" 按复数）
  const nouns = (n, one, many = one + "s") => `${n} ${Number(n) === 1 ? one : many}`;
  const dur = (sec) => {
    if (sec == null) return "—";
    const m = Math.floor(sec / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
    if (d) return t(`${d} 天 ${h % 24} 小时`, `${d}d ${h % 24}h`);
    if (h) return t(`${h} 小时 ${m % 60} 分`, `${h}h ${m % 60}m`);
    return t(`${m} 分钟`, `${m}m`);
  };
  const LONG_WAIT_S = 30 * 60;

  const STATE = {
    ok: ["正常", "Healthy", "ok"], partial: ["部分缺失", "Partial", "warn"], stale: ["数据陈旧", "Stale", "warn"],
    error: ["采集失败", "Failed", "bad"], no_data: ["源无指标", "No metrics", "muted"],
    disabled: ["未启用", "Disabled", "muted"], waiting: ["等待首轮采集", "Waiting", "muted"],
    unknown: ["未知", "Unknown", "muted"], Running: ["运行中", "Running", "ok"], Ready: ["就绪", "Ready", "ok"],
    SchedulingDisabled: ["禁止调度", "Cordoned", "warn"], NotReady: ["未就绪", "Not ready", "bad"],
    Queuing: ["排队中", "Queued", "warn"], Enqueued: ["排队中", "Queued", "warn"], Pending: ["待调度", "Pending", "warn"],
    // 管理资源配额文档把禁止调度中的该类情形称为“自愈中”。
    Recovering: ["自愈中（Recovering）", "Self-healing (Recovering)", "bad"],
  };
  const stateTone = (s) => (STATE[s] || [])[2] || "muted";
  const stateText = (s) => (STATE[s] ? t(STATE[s][0], STATE[s][1]) : s || t("未知", "Unknown"));
  const chip = (s) => el("span", { class: "pai-chip " + stateTone(s) }, [stateText(s)]);
  const typeChip = (type) => el("span", { class: "pai-chip type-" + (type === "dlc" ? "dlc" : "dsw") },
    [String(type || "?").toUpperCase()]);

  // 阿里云官方文档：页面上的 PAI 概念直接链接原文；英文界面用国际站的同名页面。
  const DOCS = {
    quota: ["resource-quota/", "资源配额（Quota）", "Resource quotas"],
    manageQuota: ["manage-resource-quotas", "管理资源配额", "Manage resource quotas"],
    idle: ["use-idle-resources-in-dlc-jobs", "使用闲时资源", "Idle-time resources"],
    preempt: ["resource-quota-quota-preemption-policy", "抢占策略", "Preemption policy"],
    schedule: ["scheduling-policies", "调度策略", "Scheduling policies"],
    dlc: ["create-a-training-task", "创建训练任务（DLC）", "Create a training job (DLC)"],
    dsw: ["create-and-manage-dsw-instances", "创建 DSW 实例", "Create a DSW instance"],
    selfHeal: ["configure-lingjun-node-self-healing-notification", "节点自愈", "Node self-healing"],
  };
  const docUrl = (key) => (I18n.getLocale() === "zh" ? "https://help.aliyun.com/zh/pai/" : "https://www.alibabacloud.com/help/en/pai/") + DOCS[key][0];
  function doc(key, label) {
    return el("a", { class: "pai-doc", href: docUrl(key), target: "_blank", rel: "noopener noreferrer",
      title: t("阿里云文档：", "Alibaba Cloud docs: ") + t(DOCS[key][1], DOCS[key][2]) }, [label || t(DOCS[key][1], DOCS[key][2]), " ↗"]);
  }
  // DLC 提交策略（官方枚举）：与实际是否落在闲时资源上是两回事。
  const STRATEGY = {
    ForceQuotaOverSold: ["只接受闲时资源", "Idle resources only"],
    AcceptQuotaOverSold: ["可接受闲时资源", "Accepts idle resources"],
    ForbiddenQuotaOverSold: ["不接受闲时资源", "No idle resources"],
  };
  const strategyText = (v) => (STRATEGY[v] ? t(...STRATEGY[v]) : v || t("未知", "Unknown"));
  const specText = (sp) => `${sp.type || "Pod"} ${gpus(sp.pods)}×` + [`${gpus(sp.gpu)} GPU`,
    sp.cpu != null ? t(`${gpus(sp.cpu)} 核`, `${gpus(sp.cpu)} cores`) : null, sp.mem_gib != null ? `${gpus(sp.mem_gib)} GiB` : null].filter(Boolean).join(" · ");
  // 只翻译已确认含义的调度器代码；原始 Code / CodeType / Reason 始终保留。
  const QUEUE_CODES = {
    CheckSelfQuotaFailed: ["配额资源检查未通过（可能为资源限制或碎片）", "Quota check failed (resource limits or fragmentation)"],
    QuotaCheckFail: ["配额资源检查未通过（可能为资源限制或碎片）", "Quota check failed (resource limits or fragmentation)"],
    roleMaximumResource: ["超过角色配置的资源上限", "Exceeds the role's configured resource limit"],
  };
  // 控制台称“闲时资源”，接口字段为 OverSold（UseOversoldResource / OversoldType）。
  const OVERSOLD_TIP = () => t("闲时借用：任务临时使用自有资源池内其他 Quota 暂不需要的节点，不增加物理容量。已取得可信 Pod 映射时可查看借用任务、用户和物理 GPU；映射未确认的卡保持未知。原 Quota 优先，需要资源时借用任务暂停、释放资源并重新等待。提交配额的用量计数可能不含借用，但占用 GPU 时间包含借用。",
    "Idle borrowing uses temporarily unused capacity of other quotas in the owned pool without adding physical capacity. Trusted Pod mappings identify the borrowing workload, owner and physical GPUs; unconfirmed mappings stay unknown. The original quota has priority, and borrowers pause, release resources and requeue when reclaimed. Submission-quota counters may exclude borrowing; occupied GPU time includes it.");
  const oversoldChip = (text) => el("span", { class: "pai-chip oversold", title: OVERSOLD_TIP() }, [text || t("闲时", "Idle-time")]);

  // 复用裸金属 .cellbar：计算用利用率热力色，显存固定用紫色（避免与"满载红"语义混淆）。
  // 表格列的类别 → class：true 为数值列，字符串原样用（如均值条列的 "c-bar"）
  const colClass = (kind) => (kind === true ? "num" : kind || "");
  function bar(v, opts) {
    opts = opts || {};
    if (v == null) return el("span", { class: "pai-dash", title: opts.title || t("无近期指标", "No recent metric") }, ["—"]);
    const color = opts.memory ? "var(--mem)" : UI.utilColor(v).bg;
    const w = Math.max(0, Math.min(100, Math.round(v)));
    const title = (opts.title || "") + (opts.stale ? (opts.title ? "\n" : "") + t("含陈旧值：最近一次成功采集的结果", "Includes stale values from the last successful fetch") : "");
    return el("span", { class: "cellbar" + (opts.stale ? " stale" : ""), style: `--util-color:${color};--util-pct:${w}%`, title }, [pct(v)]);
  }

  function tabs(m, active) {
    const items = [["overview", t("总览", "Overview"), null], ["quotas", t("配额", "Quotas"), (m.quotas || []).length], ["nodes", t("节点", "Nodes"), m.nodes.length],
      ["workloads", t("任务", "Workloads"), m.workloads.length], ["users", t("用户", "Users"), m.users.length], ["ranking", t("排行", "Ranking"), null]];
    return el("nav", { class: "pai-tabs", "aria-label": "PAI" }, items.map(([key, label, n]) =>
      el("a", { href: href(key), class: key === active ? "active" : "" }, [label, n == null ? null : el("span", { class: "count" }, [String(n)])])));
  }

  function panel(title, children, opts) {
    opts = opts || {};
    return el("section", { class: "panel pai-panel" + (opts.cls ? " " + opts.cls : ""), id: opts.id || null }, [
      el("div", { class: "pai-panel-head" }, [el("h3", {}, [title]), opts.tools || null]), ...children]);
  }

  function back(label, path) {
    return el("a", { class: "back", href: path }, ["‹ " + label]);
  }

  function rangeText(idx) {
    if (!idx.length) return "—";
    const contiguous = idx.every((v, i) => !i || v === idx[i - 1] + 1);
    return contiguous && idx.length > 2 ? `${idx[0]}–${idx[idx.length - 1]}` : idx.join(",");
  }

  // 任务按两种口径同时归入配额：提交到该配额（含子配额），或实际跑在该配额绑定的节点上。
  const REL = {
    direct: ["直接提交", "Submitted here"], child: ["子配额提交", "Subquota"],
    ancestor: ["父配额任务", "Parent-quota job"], borrowed: ["借出给闲时任务", "Lent to idle-time job"],
  };
  const relationText = (rel) => t(...REL[rel]);
  const relChip = (rel) => (!rel || rel === "direct" ? null : el("span", { class: "pai-chip rel-" + rel }, [relationText(rel)]));

  // 页面底部：相关概念的阿里云文档
  function docsPanel() {
    return el("section", { class: "pai-docs" }, [el("span", { class: "pai-quota-label" }, [t("阿里云文档", "Alibaba Cloud docs")]),
      ...Object.keys(DOCS).map((k) => doc(k))]);
  }

  // ── 采集来源 ───────────────────────────────────────────
  function sourcesPanel(m) {
    const names = Object.fromEntries(m.workloads.map((w) => [w.WorkloadId, w.WorkloadName]));
    const label = (name) => {
      const [kind, id, metric] = name.split(":");
      if (kind === "metric") return t("指标 · ", "Metric · ") + (names[id] || id) + " · " + ({ compute: t("计算", "compute"), memory: t("显存", "GPU memory"), cpu: "CPU", ram: t("内存", "RAM") }[metric] || metric);
      if (kind === "job") return t("任务详情 · ", "Job detail · ") + (names[id] || id);
      if (kind === "pods" || kind === "pods-borrowed") return (kind === "pods-borrowed" ? t("闲时 Pod 映射 · ", "Borrowed Pods · ") : t("Pod 映射 · ", "Pods · ")) + (m.nodes.find((n) => n.NodeName === id)?.short || id);
      return { identity: t("身份", "Identity"), nodes: t("节点目录", "Nodes"), workloads: t("任务列表", "Workloads"),
        users: t("用户统计", "Users"), quotas: t("配额", "Quotas"),
        feature_memberships: t("Feature 成员归属", "Feature memberships"), round: t("采集轮次", "Round") }[kind] || name;
    };
    const sources = (m.sources || []).slice().sort((a, b) => (a.state === "ok") - (b.state === "ok") || a.name.localeCompare(b.name));
    const bad = sources.filter((s) => s.state !== "ok").length;
    const r = m.round || {};
    const summary = [t(`采集来源 ${sources.length} 项`, `${nouns(sources.length, "source")}`),
      !sources.length ? t("等待来源，状态未知", "Waiting for sources; status unknown") : bad ? t(`${bad} 项异常`, `${bad} need attention`) : t("全部正常", "all healthy"),
      r.duration_s != null ? t(`上一轮 ${Number(r.duration_s).toFixed(1)} 秒 / ${r.calls} 次调用`, `last round ${Number(r.duration_s).toFixed(1)}s / ${r.calls} calls`) : null,
    ].filter(Boolean).join(" · ");
    const details = el("details", { id: "paiSources", class: "panel pai-sources" + (bad ? " has-bad" : "") }, [
      el("summary", {}, [el("span", { class: "dot" + (sources.length ? (bad ? " yellow" : " green") : "") }), summary]),
      note(t("页面只读本地快照，刷新页面不会请求云 API。", "This page reads local snapshots; refreshing never calls cloud APIs.")),
      el("div", { class: "pai-table-scroll" }, [el("table", { class: "pai-table compact" }, [
        el("thead", {}, [el("tr", {}, [t("来源", "Source"), t("状态", "State"), t("最近成功获取", "Last fetch"), t("最新源采样", "Latest sample"), t("记录", "Records")].map((h) => el("th", {}, [h])))]),
        el("tbody", {}, sources.map((s) => el("tr", {}, [
          el("td", { "data-label": t("来源", "Source"), title: s.name }, [label(s.name)]),
          el("td", { "data-label": t("状态", "State") }, [chip(s.state), s.error ? el("small", { class: "pai-low" }, [" " + s.error]) : null]),
          el("td", { "data-label": t("最近成功获取", "Last fetch") }, [s.fetched_at ? ago(s.fetched_at) : "—"]),
          el("td", { "data-label": t("最新源采样", "Latest sample") }, [s.sampled_at ? clock(s.sampled_at) : "—"]),
          el("td", { "data-label": t("记录", "Records"), class: "num" }, [String(s.point_count ?? s.total ?? "—")]),
        ]))),
      ])]),
    ]);
    if (ui.sourcesOpen) details.open = true;
    const remember = e => { if (!window.LiveDOM?.draft(e.currentTarget)) ui.sourcesOpen = e.currentTarget.open; };
    details._uiEvents = { toggle: remember };
    details.addEventListener("toggle", remember);
    return details;
  }

  function metaList(items, cls) {
    return el("dl", { class: "pai-meta" + (cls ? " " + cls : "") }, items.filter(Boolean).flatMap(([k, v]) => [el("dt", {}, [k]), el("dd", {}, [v])]));
  }

  function miniMetrics(items) {
    return el("div", { class: "pai-mini" }, items.map(([k, v]) => el("div", { class: "mini-metric" }, [el("span", {}, [k]), el("b", {}, [v])])));
  }

  return { el, t, ui, LOW, isLow, num, mean, pct, pct1, gpus, nouns, ago, clock, href, link, note, chip,
    typeChip, bar, tabs, panel, back, sourcesPanel, docsPanel, strategyText, specText, dur, doc,
    oversoldChip, OVERSOLD_TIP, metaList, miniMetrics, rangeText, methodDetails, plural, stateText,
    colClass, relChip, relationText, LONG_WAIT_S, STRATEGY, QUEUE_CODES };
})();
