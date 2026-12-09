// Slurm views read local snapshots. Resource allocation and device measurements have separate fields.
window.Views = window.Views || {};
window.SlurmUI = (() => {
  const { el, fmtPct } = UI;
  const t = (zh, en) => I18n.getLocale() === "zh" ? zh : en;
  const dash = "—";
  // 启动时由状态接口填入：已配置的集群、采集间隔，以及最近打开的集群。
  const site = { clusters: [], pollInterval: null, selected: null };
  const href = (...parts) => "#/slurm/" + parts.map(encodeURIComponent).join("/");
  const link = (label, url, cls) => el("a", { href: url, class: cls }, [label]);
  const note = text => el("p", { class: "note slurm-note", role: "status" }, [text]);
  const number = value => Number.isFinite(value) ? value : null;
  const value = input => input == null || input === "" ? dash : input;
  const count = input => number(input) == null ? dash : input.toLocaleString(I18n.getLocale());
  const instant = ts => number(ts) != null && Math.abs(ts) <= 8_640_000_000_000 ? new Date(ts * 1000) : null;
  const clock = ts => instant(ts)?.toLocaleString(I18n.getLocale()) || dash;
  const age = ts => UI.ago(Math.floor(ts));
  const resourcePair = (used, total) => `${count(used)} / ${count(total)}`;
  const unknown = () => t("暂无读数", "No measurements");
  const groupLabel = info => I18n.localize(info?.group_label_i18n ?? info?.group_label) || t("硬件分组", "Hardware group");
  const GIB = 1024;
  const gib = mib => number(mib) == null ? dash : (mib / GIB).toFixed(1);
  // 主机内存：够 1 TiB 就用 TiB，否则用 GiB；成对显示时两个数共用一个单位。
  const memoryScale = mib => mib >= GIB * GIB ? [GIB * GIB, "TiB"] : [GIB, "GiB"];
  const memoryFigure = (mib, unit) => number(mib) == null ? dash
    : (mib / unit).toLocaleString(I18n.getLocale(), { maximumFractionDigits: mib / unit >= 100 ? 0 : 1 });
  const memory = mib => number(mib) == null ? dash : `${memoryFigure(mib, memoryScale(mib)[0])} ${memoryScale(mib)[1]}`;
  const memoryPair = (used, total) => {
    if (number(used) == null && number(total) == null) return dash;
    const [unit, name] = memoryScale(Math.max(used ?? 0, total ?? 0));
    return `${memoryFigure(used, unit)} / ${memoryFigure(total, unit)} ${name}`;
  };
  const STATES = {
    ok: ["正常", "Healthy", "ok"], waiting: ["等待采集", "Waiting", "muted"],
    partial: ["部分缺失", "Partial", "warn"], stale: ["数据陈旧", "Stale", "warn"],
    error: ["采集失败", "Failed", "bad"], disabled: ["未启用", "Disabled", "muted"],
    PENDING: ["排队中", "Pending", "warn"], RUNNING: ["运行中", "Running", "ok"],
    COMPLETING: ["清理中", "Completing", "muted"], CONFIGURING: ["启动中", "Configuring", "muted"],
    COMPLETED: ["已完成", "Completed", "ok"], SUSPENDED: ["已暂停", "Suspended", "warn"],
    FAILED: ["失败", "Failed", "bad"], CANCELLED: ["已取消", "Cancelled", "muted"],
    PREEMPTED: ["已抢占", "Preempted", "warn"], TIMEOUT: ["超时", "Timed out", "bad"],
    IDLE: ["空闲", "Idle", "muted"], ALLOCATED: ["已分配", "Allocated", "ok"],
    MIXED: ["部分分配", "Mixed", "ok"], DRAIN: ["停止调度", "Draining", "warn"],
    DRAINED: ["停止调度", "Drained", "warn"], DRAINING: ["停止调度", "Draining", "warn"],
    DOWN: ["离线", "Down", "bad"], FAIL: ["故障", "Fail", "bad"],
    unknown: ["未知", "Unknown", "muted"], in_use: ["有使用记录", "Usage observed", "ok"],
    observing: ["观察中", "Observing", "muted"], warning: ["闲置告警", "Idle warning", "warn"],
    would_cancel: ["达到取消阈值", "At cancellation threshold", "bad"],
  };
  const REASONS = {
    Priority: ["等待优先级", "Waiting for priority"], Resources: ["等待资源", "Waiting for resources"],
    Dependency: ["等待依赖作业", "Waiting for dependencies"],
    ReqNodeNotAvail: ["所需节点不可用", "Required nodes unavailable"],
    JobHeldUser: ["用户挂起", "Held by user"], JobHeldAdmin: ["管理员挂起", "Held by administrator"],
  };
  const uiByCluster = new Map();
  const PAGE_SIZE = 50;
  const COMPACT_NODES = 24;  // 加速卡节点多于这个数时，热力图改用紧凑格子

  function uiFor(cluster) {
    if (!uiByCluster.has(cluster)) {
      uiByCluster.set(cluster, {
        query: "", partition: "", kind: "", jobState: "", page: 0, lastWeek: false,
        chartJob: null, chartNode: null, cardNode: null, cardIndex: null,
      });
    }
    return uiByCluster.get(cluster);
  }

  function stateTone(state) {
    const raw = state || "unknown";
    const entry = Object.hasOwn(STATES, raw) ? STATES[raw] : null;
    const flags = raw.toUpperCase().split("+");
    return [raw, entry, entry?.[2] || (flags.some(flag => ["DOWN", "FAIL"].includes(flag)) ? "bad"
      : flags.some(flag => ["DRAIN", "DRAINING", "DRAINED", "NO_RESPOND"].includes(flag)) ? "warn" : "muted")];
  }

  function chip(state, title) {
    const [raw, entry, tone] = stateTone(state);
    return el("span", { class: `pai-chip ${tone}`, title: title || (entry ? raw : null) }, [entry ? t(entry[0], entry[1]) : raw]);
  }

  const reasonText = reason => !reason || reason === "None" || reason === "NONE" ? null
    : Object.hasOwn(REASONS, reason) ? t(...REASONS[reason]) : reason;

  function queueReason(reason) {
    const text = reasonText(reason);
    return text == null ? dash : el("span", { title: Object.hasOwn(REASONS, reason) ? reason : null }, [text]);
  }

  function panel(title, children, tools) {
    return el("section", { class: "panel slurm-panel" }, [
      el("div", { class: "pai-panel-head" }, [el("h3", {}, [title]), tools]),
      ...children,
    ]);
  }

  function select(label, options, selected, change) {
    return el("select", {
      class: "slurm-select", "aria-label": label, onchange: event => change(event.currentTarget.value),
    }, options.map(([key, text]) => el("option", {
      value: key, selected: key === selected ? "" : null, "data-refresh-key": `value:${key}`,
    }, [text])));
  }

  function header(cluster, raw, clusterList) {
    const heading = clusterList.length > 1 ? "Slurm" : `Slurm · ${cluster.name || cluster.id}`;
    const updated = instant(raw.collected_at);
    return el("header", { class: "slurm-header" }, [
      el("h1", {}, [heading]),
      el("div", { class: "slurm-toolbar" }, [
        clusterList.length > 1 ? select(t("切换 Slurm 集群", "Switch Slurm cluster"),
          clusterList.map(item => [item.id, item.name || item.id]), cluster.id,
          id => GM.go(href(id).slice(1))) : null,
        chip(raw.state),
        updated == null ? null : el("time", {
          datetime: updated.toISOString(), title: clock(raw.collected_at),
        }, [age(raw.collected_at)]),
      ]),
    ]);
  }

  function tabs(cluster, current, features) {
    const options = [["overview", t("总览", "Overview")], ["nodes", t("节点", "Nodes")], ["jobs", t("作业", "Jobs")]];
    if (features.history) options.push(["history", t("已完成作业", "Finished jobs")]);
    if (features.ranking) options.push(["ranking", t("排行", "Ranking")]);
    const active = { node: "nodes", job: "jobs" }[current] || current;
    return el("nav", { class: "pai-tabs slurm-tabs", "aria-label": t("Slurm 页面", "Slurm pages") }, options.map(([id, label]) =>
      el("a", {
        href: id === "overview" ? href(cluster) : href(cluster, id), class: active === id ? "active" : null,
        "aria-current": active === id ? "page" : null, "data-refresh-key": id,
      }, [label])));
  }

  function kpis(summary) {
    const { compute_pct: compute, compute_sampled: sampled } = summary;
    const coverage = number(sampled) == null ? null : t(`采到 ${sampled} 张卡`, `${sampled} cards sampled`);
    const fields = [
      [t("加速卡 已分配 / 总数", "Allocated / accelerators"), resourcePair(summary.allocated_gpus, summary.total_gpus),
        t("未分配的卡能否调度，还取决于节点状态和资源限制。", "Whether an unallocated card can be scheduled also depends on node state and resource limits.")],
      [t("实测计算均值", "Measured compute"), fmtPct(number(compute)), coverage],
      [t("CPU 已分配 / 总数", "Allocated / CPUs"), resourcePair(summary.allocated_cpus, summary.total_cpus)],
      [t("内存 已分配 / 总量", "Allocated / memory"), memoryPair(summary.allocated_memory_mib, summary.total_memory_mib)],
      [t("运行作业", "Running jobs"), count(summary.running)],
      [t("排队作业", "Queued jobs"), count(summary.pending)],
    ];
    // 六格共用一个字号，按最长的数值算，窄屏上“已分配 / 总数”也不折行。
    const chars = Math.max(...fields.map(([, amount]) => String(amount).length));
    return el("div", { class: "kpis slurm-kpis", style: `--slurm-kpi-chars:${chars}` }, fields.map(([label, amount, hint]) =>
      el("div", { class: "kpi", title: hint, tabindex: hint ? "0" : null,
        "aria-label": hint ? `${label} ${amount} · ${hint}` : null }, [
        el("div", { class: "v" }, [amount]), el("div", { class: "k" }, [label]),
      ])));
  }

  function computePct(card) {
    return card.fresh === false ? null : number(card.compute_pct);
  }

  function memoryPct(card) {
    const used = number(card.memory_used_mib);
    const total = number(card.memory_total_mib);
    return card.fresh !== false && used != null && total > 0 ? Math.min(100, 100 * used / total) : null;
  }

  function cardOwners(jobs) {
    const owners = new Map();
    for (const job of jobs) for (const { node, index } of job.assigned_cards || []) {
      const key = `${node}/${index}`;
      owners.set(key, owners.has(key) ? null : job);
    }
    return owners;
  }

  // 一批节点名共有的前缀（不拆开数字）。紧凑显示时省掉它，悬停提示里是全名。
  function sharedPrefix(names) {
    if (names.length < 2) return "";
    let prefix = names[0];
    for (const name of names) while (!name.startsWith(prefix)) prefix = prefix.slice(0, -1);
    return prefix.replace(/[0-9]+$/, "");
  }

  // 节点名压成 Slurm 的写法，如 node-[01-08,12]；压不了就列出前几个。
  function hostRange(names) {
    const prefix = sharedPrefix(names);
    const tails = names.map(name => name.slice(prefix.length));
    if (names.length < 2 || !tails.every(tail => /^[0-9]+$/.test(tail))) return names.slice(0, 4).join(", ") + (names.length > 4 ? " …" : "");
    const runs = [];
    for (const tail of [...tails].sort((a, b) => a - b)) {
      if (runs.length && Number(tail) === Number(runs.at(-1)[1]) + 1) runs.at(-1)[1] = tail;
      else runs.push([tail, tail]);
    }
    return `${prefix}[${runs.map(([from, to]) => from === to ? from : `${from}-${to}`).join(",")}]`;
  }

  // 一段文字大约多宽（em）：汉字等全角字符算 1，其余约 0.6。
  const textEm = text => [...text].reduce((sum, char) => sum + (char.codePointAt(0) > 0x2e7f ? 1 : 0.6), 0);

  const idleFlagged = job => ["warning", "would_cancel"].includes(job?.idle?.state);

  // 一张卡的格子。free：确定没有分给任何作业，画成空心（上面有明显读数时仍按读数上色）。
  // idle：所属作业有闲置提醒，加一圈提醒色。compact：节点很多时缩成小方块，不写数字。
  function heatCell(card, { owner, free, idle, compact } = {}) {
    const compute = computePct(card);
    const memory = memoryPct(card);
    const hollow = !!free && compute != null && compute < 10;
    const style = [compute == null || hollow ? null : `--util-color:${UI.utilColor(compute).bg}`,
      memory == null ? null : `--slurm-memory:${memory}%`].filter(Boolean).join(";");
    const readings = [`${t("计算", "Compute")} ${fmtPct(compute)}`, `${t("显存", "Memory")} ${fmtPct(memory)}`,
      owner ? owner.name || owner.id : free ? t("未分配", "Not allocated") : null].filter(Boolean);
    const kind = compute == null ? "unknown" : hollow ? "free" : compute < 10 ? "measured cold" : "measured";
    return el("span", {
      class: `pai-cell slurm-cell ${kind}${idle ? " idle" : ""}`,
      "data-index": card.index, "data-job": owner?.id, style,
      title: card.index == null ? unknown() : `#${card.index} · ${readings.join(" · ")}`, "aria-hidden": "true",
    }, [compact || hollow ? "" : compute == null ? dash : Math.round(compute)]);
  }

  const legendKey = (cls, label, title) => el("span", { title }, [el("i", { class: cls, "aria-hidden": "true" }), label]);
  const computeKey = () => legendKey("slurm-compute-key", t("计算 %", "Compute %"), "0–10 · 10–40 · 40–70 · 70–90 · 90–100");
  const idleKey = () => legendKey("slurm-idle-key", t("闲置提醒", "Idle notice"));
  const waitKey = () => legendKey("slurm-wait-key", t("申请的卡", "Requested"));
  const unknownKey = () => legendKey("unknown", t("未知", "Unknown"));

  // 节点块底部的分配条：已分配占总量的比例，数字在悬停提示里；快占满时换成提醒色。
  function meter(label, tip, used, total) {
    if (number(used) == null || !(total > 0)) return null;
    const share = Math.min(100, 100 * used / total);
    return el("span", { class: `slurm-meter${share >= 90 ? " hot" : ""}`, role: "img", title: tip, "aria-label": tip }, [
      el("span", { class: "slurm-meter-k", "aria-hidden": "true" }, [label]),
      // 有分配就至少画 4px，免得很小的比例看着像一个渲染出来的脏点。
      el("span", { class: "slurm-meter-bar", style: `--slurm-share:${share > 0 ? `max(${share.toFixed(1)}%, 4px)` : "0%"}` }),
    ]);
  }

  // 节点块上只标出需要留意的状态（停止调度、离线等）：文字取其中最要紧的一项，原始状态放在悬停提示里。
  function nodeAlert(node) {
    const [raw, , tone] = stateTone(node.state);
    if (!["warn", "bad"].includes(tone)) return null;
    const flags = raw.toUpperCase().split("+").filter(flag => Object.hasOwn(STATES, flag));
    const key = flags.find(flag => STATES[flag][2] === "bad") || flags.find(flag => STATES[flag][2] === "warn");
    return { tone, label: key ? t(STATES[key][0], STATES[key][1]) : raw, detail: [raw, node.reason].filter(Boolean).join(" · ") };
  }

  // drawn：记下这里的图例已经解释过哪些画法，下面的作业面板不再重复。
  function heatmap(cluster, raw, drawn = {}) {
    const nodes = raw.nodes || [];
    const jobs = raw.jobs || [];
    const groups = new Map();
    const owners = cardOwners(jobs);
    // 每个节点上有哪些作业，供作业面板联动时找到它所在的节点。
    const hosted = new Map();
    for (const job of jobs) if (!isPending(job)) for (const name of job.nodes || []) {
      if (!hosted.has(name)) hosted.set(name, []);
      hosted.get(name).push(job.id);
    }
    // 每个节点上对得上作业的卡数；它和已分配数一致时，剩下的卡才确定没有分出去。
    const owned = new Map();
    for (const [key, job] of owners) if (job) {
      const name = key.slice(0, key.lastIndexOf("/"));
      owned.set(name, (owned.get(name) || 0) + 1);
    }
    const shown = nodes.filter(node => node.total_gpus > 0 || node.cards?.length);
    for (const node of shown) {
      const group = node.group || "";
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(node);
    }
    const compact = shown.length > COMPACT_NODES;
    const prefix = compact ? sharedPrefix(shown.map(node => node.name)) : "";
    const short = node => node.name.slice(prefix.length) || node.name;
    // 短名够短时，紧凑节点块只占一行：短名在左，方格在右。
    const nameWidth = Math.max(0, ...shown.map(node => short(node).length));
    const inline = compact && nameWidth <= 4;
    // 各分组一样大（常见的一柜 8 台）时，宽屏上一行正好排一个分组。
    const sizes = new Set([...groups.values()].map(members => members.length));
    const rack = compact && sizes.size === 1 && [...sizes][0] >= 5 && [...sizes][0] <= 8 ? [...sizes][0] : null;
    const seen = { free: false, idle: false, unknown: false, meters: false, alerts: { bad: new Set(), warn: new Set() } };
    const nodeTile = node => {
      const cards = node.cards || [];
      const absent = Math.max(0, Math.min(512, node.total_gpus || 0) - cards.length);
      const settled = number(node.allocated_gpus) != null && (owned.get(node.name) || 0) === node.allocated_gpus;
      const cells = cards.map(card => {
        const owner = owners.get(`${node.name}/${card.index}`);
        return heatCell(card, { owner, free: settled && !owner, idle: !!raw.features?.idle && idleFlagged(owner), compact });
      });
      for (let i = 0; i < absent; i++) cells.push(heatCell({}, { compact }));
      for (const cell of cells) for (const key of ["free", "idle", "unknown"]) if (cell.classList.contains(key)) seen[key] = true;
      // 节点上没有分配时不画条。两条的位置固定：左 CPU，右内存。
      const busy = node.allocated_cpus > 0 || node.allocated_memory_mib > 0;
      const pair = busy ? [
        meter("CPU", `CPU ${resourcePair(node.allocated_cpus, node.total_cpus)}`, node.allocated_cpus, node.total_cpus),
        meter(t("内存", "Mem"), `${t("主机内存", "Host memory")} ${memoryPair(node.allocated_memory_mib, node.total_memory_mib)}`,
          node.allocated_memory_mib, node.total_memory_mib),
      ] : [];
      const meters = pair.some(Boolean) ? pair.map(item => item || el("span", { "aria-hidden": "true" })) : [];
      if (meters.length) seen.meters = true;
      const alert = nodeAlert(node);
      if (alert && compact) seen.alerts[alert.tone].add(alert.label);
      const tally = `${t("加速卡已分配", "Cards allocated")} ${resourcePair(node.allocated_gpus, node.total_gpus)}`;
      // 紧凑显示时方格本身就是计数，数字和需要留意的状态都在悬停提示里；有状态的节点块换一个边框色，所有块一样高。
      const about = [node.name, tally, alert ? `${alert.label}（${alert.detail}）` : null].filter(Boolean).join(" · ");
      return el("a", {
        class: `pai-node-tile${alert && compact ? ` alert-${alert.tone}` : ""}`, href: href(cluster, "node", node.name), "data-refresh-key": node.name,
        "data-jobs": hosted.has(node.name) ? `|${hosted.get(node.name).join("|")}|` : null,
        "aria-label": compact ? about : null,
      }, [
        el("div", { class: "pai-node-tile-head" }, [
          el("span", { class: "pai-node-name slurm-node-name", title: compact ? about : node.name }, [short(node)]),
          alert && !compact ? el("span", { class: `pai-chip ${alert.tone}`, title: alert.detail }, [alert.label]) : null,
          compact ? null : el("span", { class: "slurm-node-count", title: t("已分配 / 总卡数", "Allocated / total cards") },
            [resourcePair(node.allocated_gpus, node.total_gpus)]),
        ]),
        el("div", { class: "pai-cells", style: `--slurm-cols:${Math.max(1, Math.min(8, cells.length))}` }, cells),
        meters.length ? el("div", { class: "slurm-meters" }, meters) : null,
      ]);
    };
    const content = [...groups].map(([group, members]) => el("section", { class: "slurm-node-group", "data-refresh-key": `group:${group}` }, [
      groups.size > 1 || group ? el("h4", { title: group || null }, [group || t("其他节点", "Other nodes")]) : null,
      el("div", { class: "pai-node-grid" }, members.map(nodeTile)),
    ]));
    // 图例只列画出来了的东西。
    const legend = el("div", { class: "pai-legend" }, [
      computeKey(),
      compact ? null : legendKey("mem", t("显存", "Memory")),
      seen.free ? legendKey("slurm-free-key", t("未分配", "Not allocated")) : null,
      seen.idle ? idleKey() : null,
      seen.unknown ? unknownKey() : null,
      compact && seen.meters ? legendKey("slurm-meter-key", t("CPU · 内存已分配", "CPU · memory allocated")) : null,
      ...["bad", "warn"].filter(tone => seen.alerts[tone].size)
        .map(tone => legendKey(`slurm-alert-key ${tone}`, [...seen.alerts[tone]].slice(0, 2).join(t("、", ", ")))),
    ]);
    Object.assign(drawn, { idle: seen.idle, unknown: seen.unknown });
    const section = panel(t("加速卡热力图", "Accelerator heatmap"), content.length ? content : [note(t("暂无加速卡节点", "No accelerator nodes"))], legend);
    section.classList.add("slurm-map");
    if (compact) section.classList.add("compact");
    if (inline) section.classList.add("inline");
    if (rack) section.classList.add("rack");
    // 行首分组名一栏的宽度按最长的名字定，上限 9em。
    const label = Math.min(9, Math.max(...[...groups.keys()].map(group => textEm(group || t("其他节点", "Other nodes")))) + 0.4);
    // 节点块的最小宽度跟着每台的卡数走，卡少的节点不会被拉成长条。
    const widest = Math.max(1, ...shown.map(node => Math.min(8, Math.max(node.cards?.length || 0, node.total_gpus || 0))));
    section.style.cssText = [`--slurm-tile:${Math.max(150, widest * 34)}px`, `--slurm-name:${nameWidth}ch`,
      groups.size ? `--slurm-group:${label.toFixed(1)}em` : null,
      rack ? `--slurm-rack:${rack};--slurm-rack-half:${Math.ceil(rack / 2)}` : null].filter(Boolean).join(";");
    return section;
  }

  const hasState = (job, state) => job.state?.toUpperCase().split(/[+,]/).includes(state);
  const isPending = job => hasState(job, "PENDING");
  const jobKind = job => {
    const requested = number(job.requested_gpus);
    const allocated = number(job.allocated_gpus);
    if (requested > 0 || allocated > 0) return "accelerator";
    return requested === 0 || allocated === 0 && hasState(job, "RUNNING") ? "cpu" : "unknown";
  };
  const jobKindName = kind => kind === "cpu" ? t("纯 CPU", "CPU only") : kind === "accelerator" ? t("加速卡", "Accelerator") : dash;
  const jobLink = (cluster, job) => link(job.name || job.id, href(cluster, "job", job.id));
  const nodeLink = (cluster, name) => link(name, href(cluster, "node", name));

  // 悬停或聚焦一个作业（或它占的卡）时，其余的节点、卡和作业变淡。
  // 规则放在页面之外的样式表里，后台刷新替换节点属性时不会把它冲掉。
  const spotlight = (() => {
    let sheet, current = null;
    return (id, stage) => {
      if (id === current || !window.CSSStyleSheet || !document.adoptedStyleSheets) return;
      current = id;
      if (!sheet) { sheet = new CSSStyleSheet(); document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]; }
      if (id == null) { sheet.replaceSync(""); return; }
      const job = `[data-job="${CSS.escape(id)}"]`;
      const host = `[data-jobs*="|${CSS.escape(id)}|"]`;
      // 退后的部分统一换成同一种灰再变淡：只降透明度的话，浅色主题下红色淡成粉色，看着像读数变低了。
      const dim = "--util-color: var(--slurm-dim) !important;";
      const quiet = "--slurm-idle: var(--slurm-dim); --slurm-alert: var(--slurm-dim) !important;";
      const rules = [`.slurm-stage .slurm-job:not(${job}) { opacity: .45; ${quiet} }`, `.slurm-stage .slurm-job:not(${job}) .slurm-squares i { ${dim} }`,
        `.slurm-stage .slurm-job${job} { border-color: var(--slurm-mark); }`];
      if (stage?.querySelector(`.pai-node-tile${host}`)) rules.push(`.slurm-stage .pai-node-tile:not(${host}) { opacity: .45; ${quiet} }`,
        `.slurm-stage .pai-node-tile:not(${host}) .slurm-cell { ${dim} }`, `.slurm-stage .pai-node-tile:not(${host}) .slurm-meter { --slurm-fill: var(--slurm-dim); }`,
        `.slurm-stage .pai-node-tile${host} { border-color: var(--slurm-mark); }`);
      if (stage?.querySelector(`.slurm-cell${job}`)) rules.push(`.slurm-stage .pai-node-tile${host} .slurm-cell:not(${job}) { opacity: .35; ${dim} ${quiet} }`);
      sheet.replaceSync(rules.join("\n"));
    };
  })();
  const spotlightOn = event => spotlight(event.target.closest?.("[data-job]")?.dataset.job ?? null, event.currentTarget);

  // 后台刷新之后：作业块从旧位置滑到新位置（包括从排队列到运行列），新出现的淡入，结束的在原地淡出。
  const moving = new WeakSet();
  function motion(section) {
    if (moving.has(section) || !window.MutationObserver || !window.ResizeObserver || !section.animate) return;
    moving.add(section);
    // offsetLeft/Top 不受进行中的位移动画影响。
    const measure = () => new Map([...section.querySelectorAll(".slurm-job:not(.slurm-job-ghost)")].map(tile => [tile.dataset.job, {
      tile, x: tile.offsetLeft, y: tile.offsetTop, width: tile.offsetWidth, pending: tile.classList.contains("pending"),
    }]));
    const ghost = node => node.classList?.contains("slurm-job-ghost");
    let last = measure();
    new MutationObserver(records => {
      if (records.every(record => [...record.addedNodes, ...record.removedNodes].every(ghost))) return;
      const next = measure();
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        for (const [id, now] of next) {
          const was = last.get(id);
          if (!was) {
            now.tile.animate([{ opacity: 0, transform: "scale(.94)" }, { opacity: 1, transform: "none" }], { duration: 260, easing: "ease-out" });
          } else if (was.x !== now.x || was.y !== now.y) {
            now.tile.animate([{ transform: `translate(${was.x - now.x}px, ${was.y - now.y}px)` }, { transform: "none" }],
              { duration: 460, easing: "cubic-bezier(.2, .8, .2, 1)" });
          }
          // 刚开始运行的作业：方格依次填上颜色。
          if (was?.pending && !now.pending) [...now.tile.querySelectorAll(".slurm-squares i")].forEach((square, index) =>
            square.animate([{ opacity: .15 }, { opacity: 1 }], { duration: 240, delay: 200 + index * 30, fill: "backwards" }));
        }
        for (const [id, was] of last) {
          if (next.has(id)) continue;
          const copy = was.tile.cloneNode(true);
          for (const name of ["href", "data-job", "data-refresh-key", "title", "aria-label"]) copy.removeAttribute(name);
          copy.classList.add("slurm-job-ghost");
          copy.setAttribute("aria-hidden", "true");
          copy.style.cssText = `left:${was.x}px;top:${was.y}px;width:${was.width}px`;
          section.appendChild(copy);
          copy.animate([{ opacity: 1 }, { opacity: 0, transform: "scale(.96)" }], { duration: 300, easing: "ease-in" })
            .onfinish = () => copy.remove();
        }
      }
      last = next;
    }).observe(section, { childList: true, subtree: true });
    new ResizeObserver(() => { last = measure(); }).observe(section);
  }

  // 作业面板：每个作业一块，方格数等于卡数，按所在节点分组。
  // 运行中的方格用所在卡的计算利用率上色（和热力图同一把尺），排队中的是空心方格。
  const BOARD_JOBS = 40;
  const BOARD_SQUARES = 64;
  const BOARD_WIDE = 16;  // 占卡超过这个数的作业块占两列
  const duration = seconds => {
    if (number(seconds) == null || seconds < 0) return null;
    const [amount, zh, en] = seconds >= 86400 ? [seconds / 86400, " 天", "d"]
      : seconds >= 3600 ? [seconds / 3600, " 小时", "h"] : [Math.max(1, seconds / 60), " 分钟", "m"];
    return t(`${Math.floor(amount)}${zh}`, `${Math.floor(amount)}${en}`);
  };
  function board(cluster, raw, ui, drawn = {}) {
    const jobs = raw.jobs || [];
    const owners = cardOwners(jobs);
    const cardAt = new Map((raw.nodes || []).flatMap(node => (node.cards || []).map(card => [`${node.name}/${card.index}`, card])));
    const flagged = job => !!raw.features?.idle && idleFlagged(job);
    const cardsOf = job => number(isPending(job) ? job.requested_gpus : job.allocated_gpus) ?? 0;
    const seen = { wait: false, idle: false, unknown: false };
    const tile = job => {
      const pending = isPending(job);
      const total = cardsOf(job);
      const idle = flagged(job);
      const mapped = pending ? [] : (job.assigned_cards || []).filter(({ node, index }) => owners.get(`${node}/${index}`) === job)
        .sort((a, b) => a.node.localeCompare(b.node, undefined, { numeric: true }) || a.index - b.index);
      // 方格按所在节点分组；不知道落在哪个节点的，每 8 个一组。
      const groups = [];
      for (let i = 0; i < Math.min(total, BOARD_SQUARES); i++) {
        const place = mapped[i];
        const key = place ? place.node : `#${Math.floor(i / 8)}`;
        if (groups.at(-1)?.key !== key) groups.push({ key, squares: [] });
        const compute = place ? computePct(cardAt.get(`${place.node}/${place.index}`) || {}) : null;
        const kind = pending ? "wait" : compute == null ? "unknown" : compute < 10 ? "cold" : "";
        if (kind === "wait" || kind === "unknown") seen[kind] = true;
        if (idle) seen.idle = true;
        groups.at(-1).squares.push(el("i", { class: [kind, idle ? "idle" : ""].filter(Boolean).join(" ") || null,
          style: compute == null ? null : `--util-color:${UI.utilColor(compute).bg}` }));
      }
      const cpus = number(pending ? job.requested_cpus : job.allocated_cpus);
      const ram = number(pending ? job.requested_memory_mib : job.allocated_memory_mib);
      const usage = [cpus == null ? null : t(`${count(cpus)} 核`, `${count(cpus)} cores`), ram == null ? null : memory(ram)].filter(Boolean).join(" · ");
      const reason = pending ? reasonText(job.reason) : null;
      const waited = !pending || number(raw.collected_at) == null || number(job.submitted_at) == null ? null
        : duration(raw.collected_at - job.submitted_at);
      // 名字放不下时省略中间，留住结尾一小段（约 3 个汉字或 6 个字母宽）：作业名的区别常在结尾。
      const letters = [...(job.name || job.id)];
      let cut = letters.length;
      if (textEm(job.name || job.id) > 9) for (let width = 0; cut > 1 && width < 3; ) width += textEm(letters[--cut]);
      // 悬停提示里是完整的一行：在哪些节点上、什么时候提交、闲置状态。
      const facts = [job.name || job.id, job.user, total ? t(`${count(total)} 卡`, `${count(total)} cards`) : null, usage,
        pending || !job.nodes?.length ? null : hostRange(job.nodes), reason,
        pending && number(job.submitted_at) != null ? t(`提交于 ${clock(job.submitted_at)}`, `submitted ${clock(job.submitted_at)}`) : null,
        idle ? t(...STATES[job.idle.state]) : null].filter(Boolean).join(" · ");
      return el("a", {
        class: `slurm-job${pending ? " pending" : ""}${total > BOARD_WIDE ? " wide" : ""}`,
        href: href(cluster, "job", job.id), "data-job": job.id, "data-refresh-key": job.id, title: facts, "aria-label": facts,
      }, [
        el("span", { class: "slurm-job-head" }, [
          idle ? el("i", { class: "slurm-job-flag", "aria-hidden": "true" }) : null,
          el("b", { class: "slurm-job-name" }, [
            el("span", {}, [letters.slice(0, cut).join("")]), cut < letters.length ? el("span", {}, [letters.slice(cut).join("")]) : null,
          ]),
        ]),
        groups.length ? el("span", { class: "slurm-squares", "aria-hidden": "true" }, [
          ...groups.map(group => el("span", { class: "slurm-squares-node", style: `--n:${Math.min(8, group.squares.length)}` }, group.squares)),
          total > BOARD_SQUARES ? el("small", {}, [`+${count(total - BOARD_SQUARES)}`]) : null,
        ]) : null,
        el("span", { class: "slurm-job-foot" }, [
          el("span", { class: "slurm-job-user" }, [value(job.user)]),
          usage ? el("span", { class: "slurm-job-usage" }, [usage]) : null,
          // 等了多久和前面的分隔符不拆行。
          reason || waited ? el("span", { class: "slurm-job-wait" }, [reason,
            waited ? el("span", { class: "slurm-nowrap" }, [`${reason ? "\u00a0·\u00a0" : ""}${waited}`]) : null]) : null,
        ]),
      ]);
    };
    const lane = (key, title, rows, meta, empty) => el("div", { class: "slurm-lane", "data-refresh-key": key }, [
      el("div", { class: "slurm-lane-head" }, [el("h4", {}, [title]), el("span", { class: "slurm-muted" }, [meta])]),
      rows.length ? el("div", { class: "slurm-lane-jobs" }, rows.slice(0, BOARD_JOBS).map(tile)) : note(empty),
      rows.length > BOARD_JOBS ? el("a", {
        class: "slurm-more", href: href(cluster, "jobs"),
        onclick: () => { Object.assign(ui, { jobState: key, query: "", partition: "", kind: "", page: 0 }); },
      }, [t(`查看全部 ${count(rows.length)} 个`, `Open all ${count(rows.length)}`)]) : null,
    ]);
    const cards = rows => count(rows.reduce((sum, job) => sum + cardsOf(job), 0));
    const pending = jobs.filter(isPending);
    // 运行中的作业：有闲置提醒的排前面，其余按占卡多少排。
    const running = jobs.filter(job => !isPending(job)).sort((a, b) => flagged(b) - flagged(a) || cardsOf(b) - cardsOf(a));
    const lanes = jobs.length ? el("div", { class: "slurm-lanes" }, [
      lane("running", t("运行中", "Running"), running,
        t(`${count(running.length)} 个作业 · ${cards(running)} 卡`, `${count(running.length)} jobs · ${cards(running)} cards`),
        t("没有运行中的作业", "No running jobs")),
      lane("pending", t("排队中", "Queued"), pending,
        t(`${count(pending.length)} 个作业 · 申请 ${cards(pending)} 卡`, `${count(pending.length)} jobs · ${cards(pending)} cards requested`),
        t("没有排队的作业", "No queued jobs")),
    ]) : note(t("没有运行或排队的作业", "No running or queued jobs"));
    // 方格的颜色和上面的热力图是同一把尺，那边的图例解释过的不再重复，这里只补它没有的。
    const keys = [seen.wait ? waitKey() : null, seen.idle && !drawn.idle ? idleKey() : null,
      seen.unknown && !drawn.unknown ? unknownKey() : null].filter(Boolean);
    const legend = keys.length ? el("div", { class: "pai-legend" }, keys) : null;
    const section = panel(t("作业", "Jobs"), [lanes],
      el("div", { class: "slurm-board-tools" }, [legend, link(t("查看列表", "Open jobs"), href(cluster, "jobs"))]));
    section.id = "slurmJobs";
    section.classList.add("slurm-board");
    return section;
  }

  function table(columns, rows, empty) {
    if (!rows.length) return note(empty || t("暂无记录", "No records"));
    const heading = el("thead", {}, [el("tr", {}, columns.map(label => el("th", { scope: "col" }, [label])))]);
    return el("div", { class: "pai-table-scroll" }, [el("table", { class: "pai-table compact slurm-table" }, [
      heading,
      el("tbody", {}, rows.map(([key, values]) => el("tr", { "data-refresh-key": key }, values.map((item, index) =>
        el("td", { "data-label": columns[index] }, [item == null || item === "" ? dash : item]))))),
    ])]);
  }

  function metaList(items) {
    return el("dl", { class: "pai-meta cols2 slurm-meta" }, items.flatMap(([label, entry]) => [
      el("dt", {}, [label]), el("dd", {}, Array.isArray(entry) ? entry : [value(entry)]),
    ]));
  }

  function partitionsOf(raw) {
    return [...new Set([...(raw.partitions || []).map(p => p.name),
      ...(raw.nodes || []).flatMap(node => node.partitions || []),
      ...(raw.jobs || []).flatMap(job => String(job.partition || "").split(",")),
    ].filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }

  function jobTable(cluster, rows, showIdle, empty) {
    const columns = [t("作业", "Job"), t("用户", "User"), t("分区", "Partition"),
      t("状态", "State"), t("类型", "Type"), t("卡分配 / 申请", "Cards allocated / requested"),
      t("CPU 分配 / 申请", "CPUs allocated / requested"), t("排队原因", "Queue reason")];
    if (showIdle) columns.push(t("闲置状态", "Idle state"));
    return table(columns, rows.map(job => [job.id, [jobLink(cluster, job), job.user, job.partition,
      chip(job.state, job.reason), jobKindName(jobKind(job)), resourcePair(job.allocated_gpus, job.requested_gpus),
      resourcePair(job.allocated_cpus, job.requested_cpus), isPending(job) ? queueReason(job.reason) : dash,
      ...(showIdle ? [job.idle ? chip(job.idle.state) : dash] : []),
    ]]), empty);
  }

  function jobsPanel(cluster, raw, ui) {
    const { jobs = [], features = {} } = raw;
    const partitionOptions = partitionsOf(raw);
    if (ui.partition && !partitionOptions.includes(ui.partition)) ui.partition = "";
    const host = el("div", { class: "slurm-job-results" });
    const redraw = () => {
      const q = ui.query.trim().toLocaleLowerCase();
      const visible = jobs.filter(job => (!ui.partition || job.partition?.split(",").includes(ui.partition))
        && (!ui.kind || ui.kind === jobKind(job))
        && (ui.jobState !== "pending" || isPending(job))
        && (ui.jobState !== "running" || hasState(job, "RUNNING"))
        && (!q || [job.id, job.name, job.user, job.account].some(text => String(text ?? "").toLocaleLowerCase().includes(q))));
      const last = Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1);
      ui.page = Math.min(ui.page, last);
      const from = ui.page * PAGE_SIZE;
      const page = (label, offset, disabled) => el("button", {
        type: "button", "data-offset": offset, disabled: disabled ? "" : null, onclick: () => {
          ui.page += offset;
          redraw();
          const pagination = UI.live(host).querySelector(".slurm-pagination");
          const next = pagination?.querySelector(`[data-offset="${offset}"]:enabled`) || pagination?.querySelector("button:enabled");
          next?.focus();
        },
      }, [label]);
      UI.live(host).replaceChildren(
        jobTable(cluster, visible.slice(from, from + PAGE_SIZE), features.idle,
          t("没有符合条件的作业", "No matching jobs")),
        last ? el("div", { class: "slurm-pagination" }, [
          page(t("上一页", "Previous"), -1, ui.page === 0),
          el("span", { "aria-live": "polite" }, [`${from + 1}–${Math.min(from + PAGE_SIZE, visible.length)} / ${visible.length}`]),
          page(t("下一页", "Next"), 1, ui.page === last),
        ]) : el("span", { hidden: "" }),
      );
    };
    const update = (key, next) => { ui[key] = next; ui.page = 0; redraw(); };
    const searchLabel = t("搜索作业、用户或 Account", "Search job, user or account");
    const filters = el("div", { class: "slurm-toolbar slurm-filters" }, [
      el("input", { class: "pai-search", type: "search", value: ui.query, placeholder: searchLabel,
        "aria-label": searchLabel, oninput: event => update("query", event.currentTarget.value) }),
      select(t("分区", "Partition"), [["", t("全部分区", "All partitions")], ...partitionOptions.map(p => [p, p])],
        ui.partition, next => update("partition", next)),
      select(t("资源类型", "Resource type"), [["", t("全部资源", "All resources")],
        ["cpu", jobKindName("cpu")], ["accelerator", jobKindName("accelerator")]], ui.kind, next => update("kind", next)),
      select(t("作业状态", "Job state"), [["", t("全部状态", "All states")],
        ["pending", t("排队中", "Pending")], ["running", t("运行中", "Running")]], ui.jobState, next => update("jobState", next)),
    ]);
    redraw();
    return panel(t("作业", "Jobs"), [host], filters);
  }

  function nodesPanel(cluster, raw) {
    // 集群没有硬件分组时不留一列空值。
    const grouped = (raw.nodes || []).some(node => node.group);
    const columns = [t("节点", "Node"), ...(grouped ? [groupLabel(raw.cluster)] : []), t("分区", "Partitions"),
      t("状态", "State"), t("已分配 / 总卡数", "Allocated / total cards"), t("CPU 已分配 / 总数", "Allocated / CPUs"),
      t("内存 已分配 / 总量", "Allocated / memory")];
    return panel(t("节点", "Nodes"), [table(columns, (raw.nodes || []).map(node => [node.name, [
      nodeLink(cluster, node.name), ...(grouped ? [node.group] : []), (node.partitions || []).join(", "), chip(node.state, node.reason),
      resourcePair(node.allocated_gpus, node.total_gpus), resourcePair(node.allocated_cpus, node.total_cpus),
      memoryPair(node.allocated_memory_mib, node.total_memory_mib),
    ]]))]);
  }

  function cardTable(cluster, cards, includeNode, owners) {
    const fields = [t("卡", "Card"), t("型号", "Model"), t("计算", "Compute"), t("显存 GiB", "Memory GiB")];
    if (includeNode) fields.unshift(t("节点", "Node"));
    if (owners) fields.push(t("作业", "Job"));
    return table(fields, cards.map(({ node, card }) => {
      const key = `${node}/${card.index}`;
      const owner = owners?.get(key);
      return [key, [
        ...(includeNode ? [nodeLink(cluster, node)] : []), `#${card.index}`, card.model,
        fmtPct(computePct(card)), card.fresh === false ? dash : `${gib(card.memory_used_mib)} / ${gib(card.memory_total_mib)}`,
        ...(owners ? [owner ? jobLink(cluster, owner) : dash] : []),
      ]];
    }), unknown());
  }

  function sourcesPanel(sources) {
    const names = {
      nodes: t("节点", "Nodes"), jobs: t("作业", "Jobs"), partitions: t("分区", "Partitions"),
      telemetry: t("设备指标", "Device metrics"), accounting: t("作业记账", "Accounting"),
    };
    return el("details", { class: "panel pai-sources slurm-sources", id: "slurmSources" }, [
      el("summary", {}, [t("采集状态", "Collection status")]),
      metaList(Object.entries(sources).map(([key, item]) => [names[key] || key, [
        chip(item.state), item.at == null ? null : el("span", { class: "slurm-source-age", title: clock(item.at) }, [age(item.at)]),
      ]])),
    ]);
  }

  function withGaps(points, interval) {
    const result = [];
    for (const [ts, reading] of points) {
      const prev = result.at(-1)?.[0];
      if (interval > 0 && ts - prev > 2 * interval) result.push([prev + interval, null]);
      result.push([ts, reading]);
    }
    return result;
  }

  async function seriesPanel(root, cluster, filter, controls) {
    const cardView = filter.node != null || filter.job != null;
    const title = cardView ? t("逐卡曲线", "Per-card history") : t("加速卡分配趋势", "Accelerator allocation trend");
    const plot = el("div", { class: "slurm-history-plot" });
    const section = panel(title, [plot], controls);
    let data;
    root.appendChild(section);
    try {
      data = await API.slurmSeries(cluster, filter);
    } catch (error) {
      if (!GM.refreshFailed?.(root)) plot.appendChild(note(t("曲线读取失败", "Unable to read series")));
      return;
    }
    if (!root.isConnected) return;
    const points = data.points || [];
    const curves = new Map();
    if (cardView) {
      for (const point of points) {
        if (number(point.index) == null || number(point.ts) == null) continue;
        if (!curves.has(point.index)) curves.set(point.index, { name: `#${point.index}`, compute: [], memory: [] });
        const line = curves.get(point.index);
        line.compute.push([point.ts, computePct(point)]);
        line.memory.push([point.ts, memoryPct(point)]);
      }
    } else {
      curves.set("total", { name: t("总卡数", "Total cards"), cards: points.map(p => [p.ts, number(p.total_gpus)]) });
      curves.set("allocated", { name: t("已分配", "Allocated"), cards: points.map(p => [p.ts, number(p.allocated_gpus)]) });
    }
    const colors = UI.Palette.seriesColors(curves.size);
    const charts = cardView ? [["compute", t("计算 %", "Compute %")], ["memory", t("显存 %", "Memory %")]] : [["cards", t("卡数", "Cards")]];
    for (const [field, label] of charts) {
      const series = [...curves.values()].map((line, index) => ({
        name: line.name, color: colors[index], points: withGaps(line[field], data.interval_s),
      }))
        .filter(line => line.points.some(p => p[1] != null));
      if (!series.length) continue;
      // The store returns bounded downsampled or raw time buckets. Keep gaps visible.
      const chart = el("div", { class: "slurm-plot", role: "img", "aria-label": label, "data-refresh-key": field });
      plot.appendChild(chart);
      GM.onResize(UI.lineChart(chart, series, { max: cardView ? 100 : undefined, yName: label }));
    }
    if (!plot.childNodes.length) plot.appendChild(note(unknown()));
    if (data.truncated) plot.appendChild(note(t("点数已达上限，请缩小范围。", "Point limit reached. Select a smaller range.")));
  }

  async function nodeDetail(root, cluster, node, raw, ui) {
    const tools = link(t("节点列表", "All nodes"), href(cluster, "nodes"));
    if (!node) { root.appendChild(panel(t("节点未找到", "Node not found"), [], tools)); return; }
    const cards = node.cards || [];
    root.appendChild(panel(node.name, [metaList([
      [t("状态", "State"), chip(node.state, node.reason)],
      ...(node.group ? [[groupLabel(raw.cluster), node.group]] : []),
      [t("分区", "Partitions"), node.partitions?.join(", ")],
      [t("已分配 / 总卡数", "Allocated / total cards"), resourcePair(node.allocated_gpus, node.total_gpus)],
      [t("CPU 已分配 / 总数", "Allocated / CPUs"), resourcePair(node.allocated_cpus, node.total_cpus)],
      [t("内存 已分配 / 总量", "Allocated / memory"), memoryPair(node.allocated_memory_mib, node.total_memory_mib)],
      ...(node.reason ? [[t("节点原因", "Node reason"), node.reason]] : []),
    ])], tools));
    const jobs = (raw.jobs || []).filter(job => job.nodes?.includes(node.name));
    if (node.total_gpus > 0 || cards.length) {
      root.appendChild(panel(t("逐卡读数", "Per-card readings"), [
        cardTable(cluster, cards.map(card => ({ node: node.name, card })), false, cardOwners(jobs)),
      ]));
    }
    root.appendChild(panel(t("节点作业", "Node jobs"), [jobTable(cluster, jobs, raw.features?.idle)]));
    if (!(node.total_gpus > 0 || cards.length)) return;
    if (ui.cardNode !== node.name) { ui.cardNode = node.name; ui.cardIndex = null; }
    const options = cards.map(card => [String(card.index), `#${card.index}`]);
    const picker = options.length > 1 ? select(t("卡", "Card"), [["", t("全部卡", "All cards")], ...options], ui.cardIndex ?? "", next => {
      ui.cardIndex = next || null;
      GM.render({ soft: true });
    }) : null;
    await seriesPanel(root, cluster, { node: node.name, hours: 1, ...(ui.cardIndex == null ? {} : { index: Number(ui.cardIndex) }) }, picker);
  }

  async function jobDetail(root, cluster, job, raw, ui) {
    const tools = link(t("作业列表", "All jobs"), href(cluster, "jobs"));
    if (!job) { root.appendChild(panel(t("作业未找到", "Job not found"), [], tools)); return; }
    const nodes = (job.nodes || []).map(name => nodeLink(cluster, name));
    root.appendChild(panel(job.name || job.id, [metaList([
      [t("作业 ID", "Job ID"), job.id], [t("用户", "User"), job.user], ["Account", job.account],
      [t("分区", "Partition"), job.partition], ["QoS", job.qos], [t("状态", "State"), chip(job.state, job.reason)],
      [t("类型", "Type"), jobKindName(jobKind(job))],
      [t("卡分配 / 申请", "Cards allocated / requested"), resourcePair(job.allocated_gpus, job.requested_gpus)],
      [t("CPU 分配 / 申请", "CPUs allocated / requested"), resourcePair(job.allocated_cpus, job.requested_cpus)],
      [t("内存 分配 / 申请", "Memory allocated / requested"), memoryPair(job.allocated_memory_mib, job.requested_memory_mib)],
      [t("节点", "Nodes"), nodes.length ? nodes.flatMap((node, i) => i ? [", ", node] : [node]) : dash],
      [t("提交时间", "Submitted"), clock(job.submitted_at)], [t("启动时间", "Started"), clock(job.started_at)],
      ...(job.reason ? [[t("原因", "Reason"), queueReason(job.reason)]] : []),
      ...(job.idle ? [[t("闲置状态", "Idle state"), chip(job.idle.state)]] : []),
    ])], tools));
    if (jobKind(job) !== "accelerator" || isPending(job)) return;
    const inventory = new Map((raw.nodes || []).map(node => [node.name, new Map((node.cards || []).map(card => [card.index, card]))]));
    const assigned = (job.assigned_cards || []).map(({ node, index }) => ({ node, card: inventory.get(node)?.get(index) || { index } }));
    root.appendChild(panel(t("已关联加速卡", "Mapped accelerators"), [assigned.length ? cardTable(cluster, assigned, true)
      : note(t("暂无可确认的逐卡归属", "No confirmed card mappings"))]));
    const options = [...new Set(assigned.map(entry => entry.node))].sort();
    if (!options.length) return;
    if (ui.chartJob !== job.id || !options.includes(ui.chartNode)) { ui.chartJob = job.id; ui.chartNode = options[0]; }
    const picker = options.length > 1 ? select(t("曲线节点", "Series node"), options.map(name => [name, name]), ui.chartNode, next => {
      ui.chartNode = next;
      GM.render({ soft: true });
    }) : null;
    await seriesPanel(root, cluster, { job: job.id, node: ui.chartNode, hours: 1 }, picker);
  }

  async function historyPanel(root, cluster) {
    const data = await API.slurmHistory(cluster);
    if (!root.isConnected) return;
    const columns = [t("作业", "Job"), t("用户", "User"), "Account", t("分区", "Partition"),
      t("状态", "State"), t("已分配卡", "Allocated cards"), t("结束时间", "Ended")];
    root.appendChild(panel(t("已完成作业", "Finished jobs"), [table(columns, (data.jobs || []).map(job => [
      job.allocation_id || `${job.id}/${job.started_at}`,
      [job.name || job.id, job.user, job.account, job.partition, chip(job.state), count(job.allocated_gpus), clock(job.ended_at)],
    ])), data.truncated ? note(t("仅显示最新记录。", "Showing the latest records.")) : null],
    data.state && data.state !== "ok" ? chip(data.state) : null));
  }

  async function rankingPanel(root, cluster, ui) {
    const data = await API.slurmRanking(cluster, ui.lastWeek ? "last_week" : "week");
    if (!root.isConnected) return;
    const controls = el("div", { class: "slurm-toolbar" }, [
      data.state && data.state !== "ok" ? chip(data.state) : null,
      select(t("统计周", "Reporting week"), [["week", t("本周", "This week")], ["last_week", t("上周", "Last week")]],
        ui.lastWeek ? "last_week" : "week", next => { ui.lastWeek = next === "last_week"; GM.render({ soft: true }); }),
    ]);
    const hours = t("加速卡时", "Accelerator hours");
    const rows = items => (items || []).map((item, index) => [
      `${index}:${item.name}`, [item.name, number(item.gpu_hours) == null ? dash : item.gpu_hours.toFixed(2)],
    ]);
    const excluded = (number(data.omitted) ?? 0) + (number(data.conflicts) ?? 0);
    root.appendChild(panel(t("已结束分配卡时排行", "Closed allocation accelerator-hour ranking"), [
      el("div", { class: "slurm-ranking" }, [
        table([t("用户", "User"), hours], rows(data.users)), table(["Account", hours], rows(data.accounts)),
      ]),
      excluded > 0 ? note(t(`${count(excluded)} 条分配记录未计入。`, `${count(excluded)} allocation records omitted.`)) : null,
    ], controls));
  }

  async function render(root, { cluster, tab = "overview", id } = {}) {
    const clusterList = site.clusters;
    cluster = cluster || clusterList[0]?.id;
    if (!cluster) return;
    const info = clusterList.find(entry => entry.id === cluster) || { id: cluster, name: cluster };
    const raw = await API.slurmOverview(cluster);
    if (!root.isConnected) return;
    const ui = uiFor(cluster);
    const features = raw.features || {};
    if (!window.LiveDOM?.draft(root)) spotlight(null);
    if (!["overview", "nodes", "node", "jobs", "job"].includes(tab)
      && !(["history", "ranking"].includes(tab) && features[tab] === true)) tab = "overview";
    GM.crumb(info.name || "Slurm", root);
    GM.setSourceHealth("slurm", raw.state, raw.collected_at, root);
    root.classList.add("slurm-scope");
    root.appendChild(header(raw.cluster || info, raw, clusterList));
    root.appendChild(tabs(cluster, tab, features));
    if (!raw.summary && !features[tab]) {
      root.appendChild(note(raw.state === "error" ? t("快照读取失败", "Unable to read snapshot") : t("等待首轮采集", "Waiting for the first snapshot")));
    } else {
      const nodes = raw.nodes || [];
      const jobs = raw.jobs || [];
      if (raw.jobs_complete === false && ["overview", "jobs", "job", "node"].includes(tab)) {
        root.appendChild(el("div", { class: "pai-note warn", role: "status" },
          [t("当前作业列表不完整。", "The job list is incomplete.")]));
      }
      if (tab === "nodes") root.appendChild(nodesPanel(cluster, raw));
      else if (tab === "node") await nodeDetail(root, cluster, nodes.find(node => node.name === id), raw, ui);
      else if (tab === "jobs") root.appendChild(jobsPanel(cluster, raw, ui));
      else if (tab === "job") await jobDetail(root, cluster, jobs.find(job => job.id === id), raw, ui);
      else if (tab === "history" && features.history) await historyPanel(root, cluster);
      else if (tab === "ranking" && features.ranking) await rankingPanel(root, cluster, ui);
      else {
        root.appendChild(kpis(raw.summary || {}));
        // 热力图和作业面板放在一起：指到一个作业或一张卡，两边同时标出来。
        root.appendChild(el("div", {
          class: "slurm-stage", onmouseover: spotlightOn, onfocusin: spotlightOn,
          onmouseleave: () => spotlight(null), onfocusout: () => spotlight(null),
        }, (drawn => [heatmap(cluster, raw, drawn), board(cluster, raw, ui, drawn)])({})));
        requestAnimationFrame(() => { const live = document.getElementById("slurmJobs"); if (live) motion(live); });
        if (raw.collected_at != null) await seriesPanel(root, cluster, { hours: 6 });
      }
    }
    if (Object.keys(raw.sources || {}).length) root.appendChild(sourcesPanel(raw.sources));
  }

  // 首页色带：卡数不多时每格一张卡，否则每格一个节点（节点内各卡的均值）。
  const HOME_STRIP_CARDS = 96;
  const SEVERITY = { ok: 0, waiting: 1, partial: 2, stale: 2, error: 3 };

  function homeCard(root) {
    const { card, stat, strip } = Home;
    const many = site.clusters.length > 1;
    const first = site.clusters[0];
    const home = card("slurm-home-card", "SLURM", many ? t("Slurm 集群", "Slurm clusters") : first.name || first.id,
      t("节点与单卡 · 作业 · 队列", "Nodes and cards · jobs · queue"), href(site.selected || first.id).slice(1),
      t("进入 Slurm →", "Open Slurm →"));
    const slots = raw => (raw.nodes || []).filter(node => node.total_gpus > 0 || node.cards?.length).map(node => {
      const cards = (node.cards || []).map(computePct);
      return cards.concat(Array(Math.max(0, Math.min(512, node.total_gpus || 0) - cards.length)).fill(null));
    });
    const mean = cards => {
      const known = cards.filter(reading => reading != null);
      return known.length ? known.reduce((sum, reading) => sum + reading, 0) / known.length : null;
    };
    const status = raw => [chip(raw.state || "waiting"),
      raw.collected_at == null ? null : el("small", { title: clock(raw.collected_at) }, [age(raw.collected_at)])];
    const draw = snapshots => {
      const perCard = snapshots.reduce((sum, raw) => sum + slots(raw).reduce((cards, node) => cards + node.length, 0), 0) <= HOME_STRIP_CARDS;
      const strips = snapshots.map(raw => (perCard ? slots(raw).flat() : slots(raw).map(mean)));
      const legend = strips.some(values => values.length) ? Home.note(perCard
        ? t("每格一张卡，颜色为最新计算利用率。", "One square per card, colored by latest compute utilization.")
        : t("每格一个节点，颜色为节点内各卡计算利用率的均值。", "One square per node, colored by the mean compute utilization of its cards.")) : null;
      const blocks = site.clusters.map((info, index) => {
        const raw = snapshots[index];
        const summary = raw.summary || {};
        const values = strips[index];
        return el("div", { class: "slurm-home-cluster" }, [
          many ? el("div", { class: "slurm-home-cluster-head" }, [link(info.name || info.id, href(info.id)), ...status(raw)]) : null,
          raw.summary ? el("div", { class: "home-stats" }, [
            stat(t("已分配 / 总卡数", "Allocated / total cards"), resourcePair(summary.allocated_gpus, summary.total_gpus)),
            stat(t("实测计算均值", "Measured compute"), fmtPct(number(summary.compute_pct))),
            stat(t("运行作业", "Running jobs"), count(summary.running)),
            stat(t("排队作业", "Queued jobs"), count(summary.pending)),
          ]) : note(raw.state === "error" ? t("快照读取失败", "Unable to read snapshot") : t("等待首轮采集", "Waiting for the first snapshot")),
          // 只有一个集群时说明跟着色带走；多个集群共用一条，放在最下面。
          values.length ? el("div", { class: "slurm-home-strip" }, [strip(values), many ? null : legend]) : null,
        ]);
      });
      if (!many) home.status.replaceChildren(...status(snapshots[0]).filter(Boolean));
      home.body.replaceChildren(el("div", { class: "slurm-home-clusters" }, blocks), many ? legend : null);
      // 顶栏状态灯取各集群里最差的一个。
      const worst = snapshots.reduce((a, b) => ((SEVERITY[b.state] ?? 2) > (SEVERITY[a.state] ?? 2) ? b : a));
      GM.setSourceHealth("slurm", worst.state || "waiting", worst.collected_at ?? null, root);
    };
    const loaded = Promise.all(site.clusters.map(info => API.slurmOverview(info.id).catch(() => ({ state: "error" }))))
      .then(snapshots => { if (root.isConnected) draw(snapshots); });
    return { node: home.node, loaded };
  }

  return { render, homeCard, href, site };
})();
window.Views.slurm = { render: window.SlurmUI.render };

// 模块登记：地址、首页卡片和状态灯来源。单独加载本文件（如测试）时没有登记表，跳过登记。
window.Modules?.register({
  key: "slurm",
  enabled: false,
  order: 20,
  homeOrder: 30,
  interactive: ".slurm-sources summary, .slurm-pagination button",
  label: () => "Slurm",
  path: () => SlurmUI.href(SlurmUI.site.selected || SlurmUI.site.clusters[0].id).slice(1),
  // 接口明确返回 enabled=true 且至少配置了一个集群时才显示 Slurm。
  async init() {
    const status = await API.slurmStatus();
    if (status.enabled !== true) return;
    Object.assign(SlurmUI.site, { clusters: status.clusters || [], pollInterval: status.poll_interval_s });
    this.enabled = SlurmUI.site.clusters.length > 0;
  },
  // #/slurm/<集群>/<页面>/<对象>；省略集群时补上第一个集群。
  route(seg) {
    const { site, href } = SlurmUI;
    try {
      const cluster = seg[0] ? decodeURIComponent(seg[0]) : site.clusters[0].id;
      if (site.clusters.some((item) => item.id === cluster)) site.selected = cluster;
      return { view: "slurm", params: { cluster, tab: seg[1] || "overview", id: seg[2] ? decodeURIComponent(seg[2]) : null },
        redirect: seg[0] ? null : href(cluster).slice(1) };
    } catch {
      return null;
    }
  },
  refresh: () => SlurmUI.site.pollInterval || 120,
  health: { source: "slurm", label: "Slurm", sourcesId: "slurmSources" },
  homeCard: (root) => SlurmUI.homeCard(root),
});
