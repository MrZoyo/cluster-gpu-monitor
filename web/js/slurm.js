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
  // 推送端省略了作业时，jobs 来源带着省略的条数和整个队列的运行、排队总数。
  const omittedJobs = raw => number(raw?.sources?.jobs?.omitted) ?? 0;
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
    OUT_OF_MEMORY: ["内存不足", "Out of memory", "bad"], NODE_FAIL: ["节点故障", "Node failure", "bad"],
    BOOT_FAIL: ["启动失败", "Boot failure", "bad"], DEADLINE: ["超过截止时间", "Deadline", "bad"],
  };
  // 集群自己的说明文档。公开版都指向同一个占位页，自己部署时由配置换成真实地址（overview 接口的 docs）。
  // 只接受 https:// 开头或站内相对路径（./、/ 开头，排除 // 和 /\ 这类会跳到别的站的写法）；其余一律不渲染。
  const DOC_KEYS = {
    guide: ["使用说明", "User guide"], queue: ["排队说明", "Queueing"],
    idle: ["闲置规则", "Idle rules"], accounting: ["卡时口径", "Card-hour accounting"],
  };
  let clusterDocs = null;
  function docUrl(input) {
    if (typeof input !== "string") return null;
    // 不去掉首尾空白：配置里带空白就是写错了，和中间有空白一样不画
    const text = input;
    if (!text || /[\s\\\u0000-\u001f\u007f]/.test(text)) return null;
    if (/^https:\/\//i.test(text)) {
      try { const url = new URL(text); return url.protocol === "https:" && url.hostname ? url.href : null; } catch { return null; }
    }
    return /^\.\//.test(text) || /^\/(?!\/)/.test(text) ? text : null;
  }
  // tip：链接旁边要说明的一句话（如卡时口径），放进悬停 / 聚焦时出现的小提示里，读屏也读得到
  function doc(key, label, tip) {
    if (!Object.hasOwn(DOC_KEYS, key) || !clusterDocs || typeof clusterDocs !== "object" || !Object.hasOwn(clusterDocs, key)) return null;
    const url = docUrl(clusterDocs[key]);
    if (!url) return null;
    const name = t(...DOC_KEYS[key]);
    return el("a", { class: `pai-doc slurm-doc${tip ? " slurm-tip" : ""}`, href: url, target: "_blank", rel: "noopener noreferrer",
      title: tip ? null : t("集群文档：", "Cluster docs: ") + name, "data-tip": tip || null, "data-refresh-key": `doc:${key}` },
      [label || name, " ↗", tip ? el("span", { class: "slurm-sr" }, [`（${tip}）`]) : null]);
  }
  // 英文单复数：plural(1, "个作业", "job", "jobs") → "1 job"
  const plural = (n, zh, one, many) => t(`${count(n)} ${zh}`, `${count(n)} ${n === 1 ? one : many}`);
  // 每个页签底部的一条：列出已配置的全部文档链接；一个都没有就不画。
  function docsRow() {
    const links = Object.keys(DOC_KEYS).map(key => doc(key)).filter(Boolean);
    return links.length ? el("section", { class: "pai-docs slurm-docs", "aria-label": t("集群文档", "Cluster docs") }, [
      el("span", { class: "pai-quota-label" }, [t("集群文档", "Cluster docs")]), ...links]) : null;
  }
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
        // 已完成作业页：搜索、分区、结束状态（"" 全部，或某个状态）、页码、展开的批次
        hQuery: "", hPartition: "", hState: "", hPage: 0, hOpen: new Set(),
        rankAll: false,
        // 总览页热力图是否吸附在顶栏下方：上次判断的结果，后台刷新先按它画，免得先掉下来再吸上去
        pin: { on: false, top: 0 },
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

  // 利用率读数：不到 10% 时留一位小数。大集群上只有几张卡在跑时，整数会显示成 0%，看着像没有读数。
  const meanPct = input => number(input) == null ? dash : input > 0 && input < 0.05 ? "<0.1%"
    : input > 0 && input < 9.95 ? `${input.toFixed(1)}%` : fmtPct(input);
  // 和 PAI 页头同一组读数：已分配、作业占用的卡上的计算均值、摊到全部卡上的集群利用率。
  function kpis(summary, raw = {}) {
    const { compute_pct: compute, compute_sampled: sampled } = summary;
    // 作业占用的卡（能对上唯一作业的）上的读数，每卡等权；没有读数的卡不计
    const owners = cardOwners(raw.jobs || []);
    const held = (raw.nodes || []).flatMap(node => (node.cards || [])
      .filter(card => jobSample(card, owners.get(`${node.name}/${card.index}`))).map(computePct)).filter(reading => reading != null);
    const jobMean = held.length ? held.reduce((sum, reading) => sum + reading, 0) / held.length : null;
    const share = number(summary.allocated_gpus) != null && summary.total_gpus > 0 ? summary.allocated_gpus / summary.total_gpus * 100 : null;
    const fields = [
      [t("加速卡 已分配 / 总数", "Allocated / cards"), resourcePair(summary.allocated_gpus, summary.total_gpus),
        (share == null ? "" : t(`分配率 ${meanPct(share)}。`, `${meanPct(share)} allocated. `))
          + t("未分配的卡能否调度，还取决于节点状态和资源限制。", "Whether an unallocated card can be scheduled also depends on node state and resource limits.")],
      [t("计算均值（作业）", "Compute mean (jobs)"), meanPct(jobMean), held.length
        ? t(`运行作业占用的 ${count(held.length)} 张卡的实测计算均值，每卡等权；没有读数的卡不计`,
          `Measured compute across the ${count(held.length)} ${held.length === 1 ? "card" : "cards"} held by running jobs, weighted equally; cards without a reading are left out`)
        : t("没有占卡的运行作业，或它们的卡没有读数", "No running job holds a card, or their cards have no reading")],
      [t("集群利用率", "Cluster utilization"), meanPct(number(compute)), number(sampled) == null ? null
        : t(`全部 ${count(sampled)} 张有读数的卡的实测计算均值，没分出去的卡也算在内`,
          `Measured compute across all ${count(sampled)} sampled ${sampled === 1 ? "card" : "cards"}, unallocated ones included`)],
      [t("CPU 已分配 / 总数", "Allocated / CPUs"), resourcePair(summary.allocated_cpus, summary.total_cpus)],
      [t("内存 已分配 / 总量", "Allocated / memory"), memoryPair(summary.allocated_memory_mib, summary.total_memory_mib)],
      [t("运行作业", "Running jobs"), count(summary.running)],
      [t("排队作业", "Queued jobs"), count(summary.pending)],
    ];
    // 各格共用一个字号，按最长的数值算，窄屏上“已分配 / 总数”也不折行。
    const chars = Math.max(...fields.map(([, amount]) => String(amount).length));
    return el("div", { class: "kpis slurm-kpis", style: `--slurm-kpi-chars:${chars}` }, fields.map(([label, amount, hint]) =>
      el("div", { class: "kpi", title: hint, tabindex: hint ? "0" : null,
        "aria-label": hint ? `${label} ${amount} · ${hint}` : null }, [
        el("div", { class: "v" }, UI.figure(amount)), el("div", { class: "k" }, [label]),
      ])));
  }

  function computePct(card) {
    return card.fresh === false ? null : number(card.compute_pct);
  }

  // 物理分配与上一笔采样可能属于不同作业。旧版 API 没有 job_sample 时按时间判断。
  function jobSample(card, job) {
    if (!job || !card) return false;
    return card.job_sample ?? (number(job.started_at) != null && number(card.sampled_at) != null && card.sampled_at >= job.started_at);
  }

  // features.card_memory === false：这个集群的设备指标没有显存，悬停提示、表格、曲线和图例里都不画显存。
  const cardMemory = raw => raw?.features?.card_memory !== false;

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

  // 紧凑热力图行首的分组名一栏最多约 12 个等宽字（7.2em），再宽就挤窄节点块。
  const GROUP_EM = 7.2;
  // 放不下时从中间省略，留头和尾：成对的名字往往只差在末尾。
  function middleCut(text, budget) {
    if (textEm(text) <= budget + 1e-6) return text;
    const chars = [...text], room = budget - 0.6;
    let head = 0, used = 0, tail = chars.length;
    while (head < chars.length && used + textEm(chars[head]) <= room / 2 - 0.3 + 1e-6) used += textEm(chars[head++]);
    while (tail > head && used + textEm(chars[tail - 1]) <= room + 1e-6) used += textEm(chars[--tail]);
    return chars.slice(0, head).join("") + "…" + chars.slice(tail).join("");
  }
  // 分组名全都放得下就原样显示（rack-a 不会变成 a）；放不下时先去掉各组共有的前缀（只在 - _ . / : 空格处切开，
  // 剩下的每个名字至少 3 个字），还放不下再从中间省略。全名在悬停提示和读屏文字里。
  function groupLabels(names) {
    if (names.every(name => textEm(name) <= GROUP_EM + 1e-6)) return names;
    const prefix = sharedPrefix(names);
    const cut = prefix.slice(0, Math.max(...[..."-_./: "].map(char => prefix.lastIndexOf(char))) + 1);
    const rest = cut && names.every(name => [...name.slice(cut.length)].length >= 3) ? names.map(name => name.slice(cut.length)) : names;
    return rest.map(name => middleCut(name, GROUP_EM));
  }

  const idleFlagged = job => ["warning", "would_cancel"].includes(job?.idle?.state);
  const STRAY_TIP = () => t("读数取自稍早的一段时间，作业刚结束时卡上还会留着读数；一直不消失的话，可能有调度之外的进程在用卡",
    "Readings cover a slightly earlier period, so a card can still show load right after its job ends; if it stays, a process outside the scheduler may be using the card");

  // 一张卡的格子。free：确定没有分给任何作业，画成空心（上面有明显读数时仍按读数上色）。
  // idle：所属作业有闲置提醒，加一圈提醒色。compact：节点很多时缩成小方块，不写数字。
  function heatCell(card, { owner, free, idle, compact, withMemory = true } = {}) {
    const compute = computePct(card);
    const memory = withMemory ? memoryPct(card) : null;
    const hollow = !!free && compute != null && compute < 10;
    // 没分给任何作业、卡上却有明显读数：读数取自稍早的一段时间，作业刚结束（下一批还没开始）时会这样。
    const stray = !!free && compute != null && !hollow;
    const style = [compute == null || hollow ? null : UI.utilStyle(compute),
      memory == null ? null : `--slurm-memory:${memory}%`].filter(Boolean).join(";");
    const readings = [`${t("计算", "Compute")} ${fmtPct(compute)}`, withMemory ? `${t("显存", "Memory")} ${fmtPct(memory)}` : null,
      owner ? owner.name || owner.id : free ? t("未分配", "Not allocated") : null,
      owner && !jobSample(card, owner) && (compute != null || memory != null)
        ? t("该读数未计入当前作业", "Reading excluded from the current job") : null,
      stray ? STRAY_TIP() : null].filter(Boolean);
    const kind = compute == null ? "unknown" : hollow ? "free" : compute < 10 ? "measured cold" : "measured";
    const node = el("span", {
      class: `pai-cell slurm-cell ${kind}${idle ? " idle" : ""}`,
      "data-index": card.index, "data-job": owner?.id, style,
      title: card.index == null ? unknown() : `#${card.index} · ${readings.join(" · ")}`, "aria-hidden": "true",
    }, [compact || hollow ? "" : compute == null ? dash : Math.round(compute)]);
    // 记下这一格落在哪一档，图例只列画出来了的档
    if (compute != null && !hollow) node._level = UI.utilColor(compute).level;
    node._stray = stray;
    return node;
  }
  // 利用率档位的图例样本：与 PAI 热力图同一种画法（色块 + 档名），只列出现过的档
  const BANDS = [[5, ["空闲", "Idle"]], [20, ["在用", "In use"]], [50, ["偏忙", "Busy"]], [80, ["繁忙", "Very busy"]], [95, ["满载", "Full"]]];
  const bandKeys = levels => {
    const shown = BANDS.filter(([v]) => levels.has(UI.utilColor(v).level));
    return shown.length ? [el("span", { class: "pai-legend-cap", title: "0–10 · 10–40 · 40–70 · 70–90 · 90–100 %" }, [t("计算", "Compute")]),
      ...shown.map(([v, [zh, en]]) => el("span", {}, [el("i", { style: `background:${UI.utilColor(v).bg}`, "aria-hidden": "true" }), t(zh, en)]))] : [];
  };

  // 作业名排版：" · " 换成不断行空格，（…）/(…) 整体不断开；只改显示，不改文字。
  // 有括号时：括号前的部分作为一个词（keep-all），只在括号前断开；没有括号时按字均衡折行。
  const nameParts = name => {
    const parts = String(name).replace(/ · /g, "\u00a0·\u00a0").split(/([（(][^）)]*[）)])/).filter(Boolean);
    if (parts.length < 2) return parts;
    return parts.map(part => el("span", { class: /^[（(]/.test(part) ? "slurm-nowrap" : "slurm-keep" }, [part]));
  };
  const legendKey = (cls, label, title) => el("span", { title }, [el("i", { class: cls, "aria-hidden": "true" }), label]);
  const idleKey = () => legendKey("slurm-idle-key", t("闲置提醒", "Idle notice"));
  const waitKey = () => legendKey("slurm-wait-key", t("申请的卡", "Requested"));
  const unknownKey = () => legendKey("unknown", t("未知", "Unknown"));

  // 节点块底部的分配条：已分配占总量的比例，数字在悬停提示里。
  // 填充按比例落在利用率五档里上色（阈值 10 / 40 / 70 / 90，和热力格同一把尺），没分出去的一段是空心轨道。
  const meterBar = share => el("span", {
    class: "slurm-meter-bar",
    // 有分配就至少画 3px，免得很小的比例看着像一个渲染出来的脏点。
    style: `--slurm-share:${share > 0 ? `max(${share.toFixed(1)}%, 3px)` : "0%"};--slurm-tone:${UI.utilColor(share).bg}`,
  });
  function meter(label, tip, used, total) {
    if (number(used) == null || !(total > 0)) return null;
    const share = Math.min(100, 100 * used / total);
    return el("span", { class: "slurm-meter", role: "img", title: tip, "aria-label": tip }, [
      el("span", { class: "slurm-meter-k", "aria-hidden": "true" }, [label]),
      meterBar(share),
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
    const seen = { free: false, idle: false, unknown: false, meters: false, stray: 0, levels: new Set(), alerts: { bad: new Set(), warn: new Set() } };
    const withMemory = cardMemory(raw);
    const nodeTile = node => {
      const cards = node.cards || [];
      const absent = Math.max(0, Math.min(512, node.total_gpus || 0) - cards.length);
      const settled = number(node.allocated_gpus) != null && (owned.get(node.name) || 0) === node.allocated_gpus;
      const cells = cards.map(card => {
        const owner = owners.get(`${node.name}/${card.index}`);
        return heatCell(card, { owner, free: settled && !owner, idle: !!raw.features?.idle && idleFlagged(owner), compact, withMemory });
      });
      for (let i = 0; i < absent; i++) cells.push(heatCell({}, { compact, withMemory }));
      for (const cell of cells) {
        for (const key of ["free", "idle", "unknown"]) if (cell.classList.contains(key)) seen[key] = true;
        if (cell._level != null) seen.levels.add(cell._level);
        if (cell._stray) seen.stray++;
      }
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
    // 紧凑显示时分组名排在行首一栏，名字长就缩短（规则见 groupLabels）；窄屏上分组名在方格上方，仍显示全名。
    const named = [...groups.keys()].filter(Boolean);
    const shortNames = new Map(compact ? groupLabels(named).map((label, index) => [named[index], label]) : []);
    const groupHead = group => {
      const full = group || t("其他节点", "Other nodes");
      const label = shortNames.get(group) ?? full;
      if (label === full) return el("h4", { title: group || null }, [full]);
      return el("h4", { title: full, "aria-label": full }, [
        el("span", { class: "slurm-group-full" }, [full]), el("span", { class: "slurm-group-short" }, [label])]);
    };
    const content = [...groups].map(([group, members]) => el("section", { class: "slurm-node-group", "data-refresh-key": `group:${group}` }, [
      groups.size > 1 || group ? groupHead(group) : null,
      el("div", { class: "pai-node-grid" }, members.map(nodeTile)),
    ]));
    // 图例只列画出来了的东西。
    const legend = el("div", { class: "pai-legend" }, [
      ...bandKeys(seen.levels),
      compact || !withMemory ? null : legendKey("mem", t("显存", "Memory")),
      seen.free ? legendKey("slurm-free-key", t("未分配", "Not allocated")) : null,
      seen.idle ? idleKey() : null,
      seen.unknown ? unknownKey() : null,
      // 样例就是两条真的分配条（左 CPU，右内存），颜色和空心轨道与节点块里一致。
      compact && seen.meters ? el("span", { title: t("左 CPU、右内存；颜色按已分配比例分档", "Left CPU, right memory; colored by allocated share") }, [
        el("i", { class: "slurm-meter-key", "aria-hidden": "true" }, [meterBar(30), meterBar(60)]),
        t("CPU · 内存已分配", "CPU · memory allocated")]) : null,
      ...["bad", "warn"].filter(tone => seen.alerts[tone].size)
        .map(tone => legendKey(`slurm-alert-key ${tone}`, [...seen.alerts[tone]].slice(0, 2).join(t("、", ", ")))),
      // "闲置规则"不放进图例（会独占一行）；页底"集群文档"那条里有。
    ]);
    Object.assign(drawn, { idle: seen.idle, unknown: seen.unknown, stray: seen.stray });
    const section = panel(t("加速卡热力图", "Accelerator heatmap"), content.length ? content : [note(t("暂无加速卡节点", "No accelerator nodes"))], legend);
    section.classList.add("slurm-map");
    if (compact) section.classList.add("compact");
    if (inline) section.classList.add("inline");
    if (rack) section.classList.add("rack");
    // 行首分组名一栏的宽度按最长的（缩短后的）名字定，单位是分组名自己的字号（em）；样式表里再定下限。
    const label = Math.max(...[...groups.keys()].map(group => textEm(shortNames.get(group) ?? (group || t("其他节点", "Other nodes")))));
    // 节点块的最小宽度跟着每台的卡数走，卡少的节点不会被拉成长条。
    const widest = Math.max(1, ...shown.map(node => Math.min(8, Math.max(node.cards?.length || 0, node.total_gpus || 0))));
    section.style.cssText = [`--slurm-tile:${Math.max(150, widest * 34)}px`, `--slurm-name:${nameWidth}ch`,
      groups.size ? `--slurm-group-em:${label.toFixed(1)}` : null,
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

  // 宽屏左右并排时，作业栏常比热力图高；往下翻作业时热力图要留在屏幕里，悬停作业才看得到它占的卡。
  // 所以只要热力图比作业栏矮、作业栏一屏又放不下，热力图就吸附（不再拉成和作业栏等高，免得左边留一大块空纸页）：
  // - 放得下（底部那段空白内边距可以不算）：顶边贴在顶栏下方，留 PIN_GAP；放不下的只是底部空白。
  // - 放不下（比窗口还高）：照常往上滚，直到底边到了视口底部（留 PIN_GAP），再停在那里一直跟到作业栏底部。
  //   这样比窗口还高的热力图也一直留在作业旁边，往下翻时左边不会只剩一个空框。
  //   但停住时顶栏不能把标题栏（标题和图例）切成半截：如果按底边停会露出半个标题栏，就再往上提，
  //   让标题栏整个藏到顶栏后面、第一行节点离顶栏 PIN_GAP；这时视口底部会空出一点页面底色。
  //   切口落在节点行中间时看得出是故意的，不再处理。
  // 热力图不比作业栏矮、或作业栏一屏放得下时不吸附（两栏保持等高）；窄屏上下排时也不吸附。
  // 分配趋势在宽屏上总是整宽排在两栏下面，吸附与否都不变；热力图只在两栏这一行里移动，不会压到它。
  // 窗口缩放、后台刷新、数据变化后重新判断。结果写在 stage 的 class 和 --slurm-pin-top 上，并记进 ui.pin。
  const PIN_WIDE = "(min-width: 1180px)";
  const PIN_GAP = 12;  // 吸附时与顶栏之间留的空
  const pinned = new WeakSet();
  function pinTop() {
    const bar = document.querySelector(".topbar");
    if (!bar || !["sticky", "fixed"].includes(getComputedStyle(bar).position)) return PIN_GAP;
    return Math.ceil(bar.getBoundingClientRect().bottom) + PIN_GAP;
  }
  // 热力图顶边到标题栏（标题和图例）之后第一样东西的距离；没有标题栏时为 0
  function headDepth(map) {
    const head = map.querySelector(":scope > .pai-panel-head");
    if (!head) return 0;
    const next = head.nextElementSibling;
    return (next ? next.getBoundingClientRect().top : head.getBoundingClientRect().bottom) - map.getBoundingClientRect().top;
  }
  // now：立刻判断一次（首次画在页面上时用，第一帧就是对的版面）
  function pinMap(stage, ui, now) {
    if (!stage?.isConnected || !window.ResizeObserver) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      if (!stage.isConnected) return;
      const map = stage.querySelector(":scope > .slurm-pair > .slurm-map");
      const board = stage.querySelector(":scope > .slurm-pair > .slurm-board");
      let top = pinTop();
      let on = false;
      if (map && board && matchMedia(PIN_WIDE).matches) {
        // 量两栏不拉伸时的自然高度：同一帧里加上再去掉，不会画出来
        stage.classList.add("slurm-measure");
        // 作业栏本身一屏放得下时不吸附：上下一起看得全，两栏保持等高
        const room = innerHeight - top;
        on = map.offsetHeight < board.offsetHeight - 1 && board.offsetHeight > room;
        // 放得下（不算底部空白内边距）时贴顶栏下方；放不下时底边贴视口底部，但至少把标题栏整个提到顶栏后面
        const height = map.offsetHeight, style = getComputedStyle(map);
        const pad = parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth);
        if (on && height - pad > room) top = Math.min(innerHeight - height - PIN_GAP, Math.floor(top - headDepth(map)));
        stage.classList.remove("slurm-measure");
      }
      ui.pin = { on, top };
      stage.classList.toggle("pinned", on);
      if (on) stage.style.setProperty("--slurm-pin-top", `${top}px`); else stage.style.removeProperty("--slurm-pin-top");
    };
    const later = () => { if (!frame) frame = requestAnimationFrame(check); };
    if (!pinned.has(stage)) {
      pinned.add(stage);
      const observer = new ResizeObserver(later);
      // 热力图、作业栏任何一个变了大小都重新判断；后台刷新沿用同一批节点，观察一直有效
      for (const node of stage.querySelectorAll(":scope > .slurm-pair > :is(.slurm-map, .slurm-board)")) observer.observe(node);
      observer.observe(stage);
      const onResize = () => { if (!stage.isConnected) { observer.disconnect(); removeEventListener("resize", onResize); return; } later(); };
      addEventListener("resize", onResize);
    }
    if (now) check(); else later();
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
        const card = place && cardAt.get(`${place.node}/${place.index}`);
        const compute = jobSample(card, job) ? computePct(card) : null;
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
          // 名字完整显示，只控制断行位置：间隔号两侧不断开，括号连同里面的字作为一个整体
          el("b", { class: "slurm-job-name" }, nameParts(job.name || job.id)),
        ]),
        groups.length ? el("span", { class: "slurm-squares", "aria-hidden": "true" }, [
          ...groups.map(group => el("span", { class: "slurm-squares-node", style: `--n:${Math.min(8, group.squares.length)}` }, group.squares)),
          total > BOARD_SQUARES ? el("small", {}, [`+${count(total - BOARD_SQUARES)}`]) : null,
        ]) : null,
        el("span", { class: "slurm-job-foot" }, [
          el("span", { class: "slurm-job-user" }, [value(job.user)]),
          usage ? el("span", { class: "slurm-job-usage" }, [usage]) : null,
          // 排队原因和已等时长各占一行，折行时不会有一行以"·"开头
          reason ? el("span", { class: "slurm-job-wait" }, [reason]) : null,
          waited ? el("span", { class: "slurm-job-wait slurm-nowrap" }, [t(`已等 ${waited}`, `waited ${waited}`)]) : null,
        ]),
      ]);
    };
    const lane = (key, title, rows, meta, empty) => el("div", { class: "slurm-lane", "data-refresh-key": key }, [
      el("div", { class: "slurm-lane-head" }, [el("h4", {}, [title]), el("span", { class: "slurm-muted" }, [meta]),
        key === "pending" ? doc("queue") : null]),
      rows.length ? el("div", { class: "slurm-lane-jobs" }, rows.slice(0, BOARD_JOBS).map(tile)) : note(empty),
      rows.length > BOARD_JOBS ? el("a", {
        class: "slurm-more", href: href(cluster, "jobs"),
        onclick: () => { Object.assign(ui, { jobState: key, query: "", partition: "", kind: "", page: 0 }); },
      }, [omittedJobs(raw) ? t(`查看列出的 ${count(rows.length)} 个`, `View the ${count(rows.length)} listed`)
        : t(`查看全部 ${count(rows.length)} 个`, `Open all ${count(rows.length)}`)]) : null,
    ]);
    const cards = rows => count(rows.reduce((sum, job) => sum + cardsOf(job), 0));
    const pending = jobs.filter(isPending);
    // 运行中的作业：有闲置提醒的排前面，其余按占卡多少排。
    const running = jobs.filter(job => !isPending(job)).sort((a, b) => flagged(b) - flagged(a) || cardsOf(b) - cardsOf(a));
    // 省略了作业时，先写整个队列的总数，再写列出了几个。
    const totals = omittedJobs(raw) && number(raw.sources.jobs.running) != null && number(raw.sources.jobs.pending) != null;
    const jobCount = (key, rows) => totals
      ? `${plural(raw.sources.jobs[key], "个作业", "job", "jobs")} · ${t(`列出 ${count(rows.length)} 个`, `${count(rows.length)} listed`)}`
      : plural(rows.length, "个作业", "job", "jobs");
    const lanes = jobs.length ? el("div", { class: "slurm-lanes" }, [
      lane("running", t("运行中", "Running"), running,
        `${jobCount("running", running)} · ${t(`${cards(running)} 卡`, `${cards(running)} ${cards(running) === "1" ? "card" : "cards"}`)}`,
        t("没有运行中的作业", "No running jobs")),
      lane("pending", t("排队中", "Queued"), pending,
        `${jobCount("pending", pending)} · ${t(`申请 ${cards(pending)} 卡`, `${cards(pending)} ${cards(pending) === "1" ? "card" : "cards"} requested`)}`,
        omittedJobs(raw) && number(raw.sources.jobs.pending) > 0
          ? t(`排队的 ${count(raw.sources.jobs.pending)} 个作业未列出`, `${count(raw.sources.jobs.pending)} queued jobs not listed`)
          : t("没有排队的作业", "No queued jobs")),
    ]) : note(t("没有运行或排队的作业", "No running or queued jobs"));
    // 方格的颜色和上面的热力图是同一把尺，那边的图例解释过的不再重复，这里只补它没有的。
    const keys = [seen.wait ? waitKey() : null, seen.idle && !drawn.idle ? idleKey() : null,
      seen.unknown && !drawn.unknown ? unknownKey() : null].filter(Boolean);
    const legend = keys.length ? el("div", { class: "pai-legend" }, keys) : null;
    // 热力图上有卡亮着、这边却没有对应的作业：写一句原因，免得看着像漏了作业。详细说明在悬停提示里。
    const stray = drawn.stray > 0 ? el("p", { class: "note slurm-note slurm-stray", role: "status", title: STRAY_TIP() }, [t(
      `${count(drawn.stray)} 张未分配的卡仍有读数 · 采样略早于作业列表`,
      `${count(drawn.stray)} unallocated ${drawn.stray === 1 ? "card still shows" : "cards still show"} load · readings slightly predate the job list`)]) : null;
    const section = panel(t("作业", "Jobs"), [lanes, stray],
      el("div", { class: "slurm-board-tools" }, [legend, link(t("查看列表", "Open jobs"), href(cluster, "jobs"))]));
    section.id = "slurmJobs";
    section.classList.add("slurm-board");
    return section;
  }

  // 一列全是数字（含"已分配 / 申请"这种成对读数）时，表头和单元格都按数字列排：等宽、右对齐。
  const NUMERIC = /^[\d.,\s/%—–-]*\d[\d.,\s/%—–-]*(?:\s?(?:[KMGT]i?B|核|卡|h|GPU·h))?$/;
  // opts.row(key)：给某一行加属性（如逐卡读数行悬停时高亮对应曲线）；opts.head[index]：表头文字后再放一个节点（如文档链接）。
  function table(columns, rows, empty, opts = {}) {
    if (!rows.length) return note(empty || t("暂无记录", "No records"));
    const numeric = columns.map((_, index) => {
      const cells = rows.map(([, values]) => values[index]).filter(item => item != null && item !== "" && item !== dash);
      return cells.length > 0 && cells.every(item => typeof item === "number" || (typeof item === "string" && NUMERIC.test(item)));
    });
    const heading = el("thead", {}, [el("tr", {}, columns.map((label, index) => el("th", { scope: "col", class: numeric[index] ? "num" : null },
      opts.head?.[index] ? [label, " ", opts.head[index]] : [label])))]);
    return el("div", { class: "pai-table-scroll" }, [el("table", { class: "pai-table compact slurm-table" }, [
      heading,
      el("tbody", {}, rows.map(([key, values]) => el("tr", { "data-refresh-key": key, ...(opts.row?.(key) || {}) }, values.map((item, index) =>
        el("td", { "data-label": columns[index], class: numeric[index] ? "num" : null }, [item == null || item === "" ? dash : item]))))),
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

  function jobTable(cluster, rows, showIdle, empty, idleDoc) {
    const columns = [t("作业", "Job"), t("用户", "User"), t("分区", "Partition"),
      t("状态", "State"), t("类型", "Type"), t("卡分配 / 申请", "Cards allocated / requested"),
      t("CPU 分配 / 申请", "CPUs allocated / requested"), t("排队原因", "Queue reason")];
    if (showIdle) columns.push(t("闲置状态", "Idle state"));
    return table(columns, rows.map(job => [job.id, [jobLink(cluster, job), job.user, job.partition,
      chip(job.state, job.reason), jobKindName(jobKind(job)), resourcePair(job.allocated_gpus, job.requested_gpus),
      resourcePair(job.allocated_cpus, job.requested_cpus), isPending(job) ? queueReason(job.reason) : dash,
      ...(showIdle ? [job.idle ? chip(job.idle.state) : dash] : []),
    ]]), empty, { head: showIdle && idleDoc ? { [columns.length - 1]: idleDoc } : null });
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
        jobTable(cluster, visible.slice(from, from + PAGE_SIZE), features.idle, omittedJobs(raw)
          ? t("列出的作业里没有符合条件的。", "No matching jobs among those listed.") : t("没有符合条件的作业", "No matching jobs")),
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

  // 逐卡曲线：两张图（计算、显存）是一组，悬停某条线、图例或上面表格里的某一行时，两张图里这张卡的线一起高亮。
  const CARD_CHARTS = "slurm-cards";
  const cardSeries = index => `#${index}`;
  const cardLine = type => event => {
    const name = event.currentTarget.dataset.series;
    if (name) UI.chartGroupAction(CARD_CHARTS, { type, seriesName: name });
  };
  // 每张卡一种颜色：按这一组卡（一个节点的全部卡，或作业在曲线节点上的卡）排好的编号分配，
  // 下拉里只选一张卡时也沿用它在"全部卡"时的颜色；表格行前的小短线用同一种颜色。
  function cardPalette(indices) {
    const order = [...new Set(indices.filter(index => number(index) != null))].sort((a, b) => a - b);
    const colors = UI.Palette.seriesColors(Math.max(order.length, 1));
    return new Map(order.map((index, at) => [index, colors[at]]));
  }
  // colorOf(node, index)：这张卡在下面的曲线里时返回它的线色，表格行才挂上联动并画色标
  function cardTable(cluster, cards, includeNode, owners, colorOf, withMemory = true) {
    const fields = [t("卡", "Card"), t("型号", "Model"), t("计算", "Compute"), ...(withMemory ? [t("显存 GiB", "Memory GiB")] : [])];
    if (includeNode) fields.unshift(t("节点", "Node"));
    if (owners) fields.push(t("作业", "Job"));
    const tint = ({ node, card }) => card.index != null ? colorOf?.(node, card.index) || null : null;
    const series = new Map(cards.map(entry => [`${entry.node}/${entry.card.index}`, tint(entry) ? cardSeries(entry.card.index) : null]));
    return table(fields, cards.map(entry => {
      const { node, card } = entry;
      const key = `${node}/${card.index}`;
      const owner = owners?.get(key);
      const color = tint(entry);
      return [key, [
        ...(includeNode ? [nodeLink(cluster, node)] : []),
        color ? el("span", { class: "slurm-card-id" }, [el("i", { class: "slurm-card-swatch", style: `--c:${color}`, "aria-hidden": "true" }), `#${card.index}`]) : `#${card.index}`,
        card.model,
        fmtPct(computePct(card)),
        ...(withMemory ? [card.fresh === false ? dash : `${gib(card.memory_used_mib)} / ${gib(card.memory_total_mib)}`] : []),
        ...(owners ? [owner ? jobLink(cluster, owner) : dash] : []),
      ]];
    }), unknown(), { row: key => series.get(key) ? {
      class: "slurm-card-row", tabindex: "0", "data-series": series.get(key),
      onmouseenter: cardLine("highlight"), onmouseleave: cardLine("downplay"),
      onfocus: cardLine("highlight"), onblur: cardLine("downplay"),
    } : null });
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

  // palette：逐卡曲线的颜色表（卡号 → 颜色），和上面表格的色标一致
  async function seriesPanel(root, cluster, filter, controls, palette, withMemory = true) {
    const cardView = filter.node != null || filter.job != null;
    const title = cardView ? t("逐卡曲线", "Per-card history") : t("加速卡分配趋势", "Accelerator allocation trend");
    const plot = el("div", { class: "slurm-history-plot" });
    const section = panel(title, [plot], controls);
    if (!cardView) section.classList.add("slurm-trend");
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
        if (!curves.has(point.index)) curves.set(point.index, { index: point.index, name: `#${point.index}`, compute: [], memory: [] });
        const line = curves.get(point.index);
        line.compute.push([point.ts, computePct(point)]);
        line.memory.push([point.ts, memoryPct(point)]);
      }
    } else {
      curves.set("total", { name: t("总卡数", "Total cards"), cards: points.map(p => [p.ts, number(p.total_gpus)]) });
      curves.set("allocated", { name: t("已分配", "Allocated"), cards: points.map(p => [p.ts, number(p.allocated_gpus)]) });
    }
    // 卡按编号排，图例从 #0 读起
    const lines = cardView ? [...curves.entries()].sort((a, b) => a[0] - b[0]).map(([, line]) => line) : [...curves.values()];
    const fallback = UI.Palette.seriesColors(lines.length);
    // 分配趋势：总卡数是灰色虚线（容量），已分配是强调蓝的实线（两条线的区分色：灰 + 蓝）；图例样本跟着线色走
    const colors = lines.map((line, at) => cardView ? palette?.get(line.index) || fallback[at]
      : line === curves.get("allocated") ? fallback[1] : fallback[0]);
    const charts = cardView ? [["compute", t("计算 %", "Compute %")], ...(withMemory ? [["memory", t("显存 %", "Memory %")]] : [])]
      : [["cards", t("卡数", "Cards")]];
    // 先把每张图的格子都放进版面，再逐个初始化：第一张图在第二个格子加进来之前初始化，会按整行宽度画，压到第二张上。
    const drawn = [];
    for (const [field, label] of charts) {
      // 总卡数是容量线：画成虚线；已分配是主角：实线画粗一点，加一层很淡的平涂
      const series = lines.map((line, index) => ({
        name: line.name, color: colors[index], points: withGaps(line[field], data.interval_s),
        dashed: !cardView && line === curves.get("total"), area: !cardView && line === curves.get("allocated"),
        width: !cardView && line === curves.get("allocated") ? 1.75 : undefined,
      }))
        .filter(line => line.points.some(p => p[1] != null));
      if (!series.length) continue;
      // The store returns bounded downsampled or raw time buckets. Keep gaps visible.
      const chart = el("div", { class: "slurm-plot", role: "img", "aria-label": label, "data-refresh-key": field });
      plot.appendChild(chart);
      drawn.push([chart, series, label]);
    }
    for (const [chart, series, label] of drawn) {
      // 卡数趋势的纵轴上限就是总卡数（四等分），不再留一截空
      const capacity = cardView ? 100 : Math.max(0, ...series.flatMap(line => line.points.map(p => p[1] ?? 0)));
      GM.onResize(UI.lineChart(chart, series, cardView ? {
        // 逐卡：0–100 纵轴、各卡不同色的细线；悬停时该线加粗、其余退到很淡；提示取整、从高到低排；计算与显存两张图同步
        max: 100, yName: label, focus: true, blur: 0.1, emphasisWidth: 2.25, sortTooltip: true, group: CARD_CHARTS,
        format: reading => `${Math.round(reading)}%`,
      } : { max: capacity || undefined, interval: capacity ? capacity / 4 : undefined, yName: label }));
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
    const palette = cardPalette(cards.map(card => card.index));
    if (node.total_gpus > 0 || cards.length) {
      root.appendChild(panel(t("逐卡读数", "Per-card readings"), [
        cardTable(cluster, cards.map(card => ({ node: node.name, card })), false, cardOwners(jobs), (_, index) => palette.get(index), cardMemory(raw)),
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
    await seriesPanel(root, cluster, { node: node.name, hours: 1, ...(ui.cardIndex == null ? {} : { index: Number(ui.cardIndex) }) }, picker, palette, cardMemory(raw));
  }

  async function jobDetail(root, cluster, job, raw, ui) {
    const tools = link(t("作业列表", "All jobs"), href(cluster, "jobs"));
    if (!job) {
      const hint = omittedJobs(raw) ? [note(t("它可能在未列出的作业里。", "It may be among the jobs not listed."))] : [];
      root.appendChild(panel(t("作业未找到", "Job not found"), hint, tools));
      return;
    }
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
    const assigned = (job.assigned_cards || []).map(({ node, index }) => {
      const card = inventory.get(node)?.get(index);
      return { node, card: jobSample(card, job) ? card : { index, model: card?.model, fresh: false } };
    });
    const options = [...new Set(assigned.map(entry => entry.node))].sort();
    if (options.length && (ui.chartJob !== job.id || !options.includes(ui.chartNode))) { ui.chartJob = job.id; ui.chartNode = options[0]; }
    // 下面的曲线只画一个节点：这个节点的卡对应的行才和曲线联动
    const palette = cardPalette(assigned.filter(entry => entry.node === ui.chartNode).map(entry => entry.card.index));
    root.appendChild(panel(t("已关联加速卡", "Mapped accelerators"), [assigned.length ? cardTable(cluster, assigned, true, null, (name, index) => name === ui.chartNode ? palette.get(index) : null, cardMemory(raw))
      : note(t("暂无可确认的逐卡归属", "No confirmed card mappings"))]));
    if (!options.length) return;
    const picker = options.length > 1 ? select(t("曲线节点", "Series node"), options.map(name => [name, name]), ui.chartNode, next => {
      ui.chartNode = next;
      GM.render({ soft: true });
    }) : null;
    await seriesPanel(root, cluster, { job: job.id, node: ui.chartNode, hours: 1 }, picker, palette, cardMemory(raw));
  }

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
        const facts = [job.name || job.id, job.user, cardsText(number(job.allocated_gpus) ?? 0), spanText(elapsedOf(job)), endLabel(state),
          t(`结束于 ${mmdd(job.ended_at)} ${hhmm(job.ended_at)}`, `ended ${mmdd(job.ended_at)} ${hhmm(job.ended_at)}`)].join(" · ");
        // 每条泳道只有第一根细条进 Tab 顺序，泳道内用左右方向键、泳道之间用上下方向键移动（roving tabindex）
        return el("i", {
          class: `slurm-h-bar s-${swatch}${number(job.started_at) != null && job.started_at < start ? " cut" : ""}`, "data-hjob": hid(job),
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
    const jobRow = (job, child) => el("tr", { class: child ? "slurm-h-child" : null, "data-refresh-key": `job:${hid(job)}`, "data-hjobs": `|${hid(job)}|` }, [
      td(0, [el("span", { class: "slurm-h-cell" }, [el("span", { class: "slurm-h-name" }, [job.name || job.id]), el("small", { class: "slurm-h-sub mono" }, [job.id])])]),
      td(1, who(job.user, job.account)),
      td(2, [value(job.partition)]),
      td(3, [endChip(endState(job))]),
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
          endChip(state, `${endLabel(state)} ${n}`)))]),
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
      const figure = (label, amount, hint) => el("div", { class: "kpi", title: hint || null }, [el("div", { class: "v" }, UI.figure(amount)), el("div", { class: "k" }, [label])]);
      UI.live(summaryHost).replaceChildren(
        el("div", { class: "slurm-h-figs" }, [
          figure(t("结束作业", "Finished jobs"), narrowed ? `${count(visible.length)} / ${count(all.length)}` : count(all.length),
            narrowed ? t("筛选后 / 最近记录", "Filtered / latest records") : null),
          figure(t("卡时合计", "Card-hours"), hoursText(sumHours(visible)), t("卡数 × 运行时长", "Cards × run time")),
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
      .map(item => ({ name: String(item.name), hours: number(item.gpu_hours) }))
      .sort((a, b) => (b.hours ?? -1) - (a.hours ?? -1) || a.name.localeCompare(b.name));
    const total = rows.reduce((sum, row) => sum + (row.hours ?? 0), 0);
    const max = Math.max(0, ...rows.map(row => row.hours ?? 0)) || 1;
    const shown = expanded || rows.length <= RANK_TOP ? rows : rows.slice(0, RANK_TOP);
    return el("section", { class: `slurm-rank-board ${key}`, "data-refresh-key": `board:${key}` }, [
      el("div", { class: "slurm-rank-board-head" }, [
        el("h4", {}, [title]), el("span", { class: "slurm-muted" }, [unitText(rows.length)]),
        rows.length ? el("span", { class: "slurm-rank-cols", "aria-hidden": "true" }, [el("span", {}, [t("卡时", "Card-h")]), el("span", {}, [t("占比", "Share")])]) : null,
      ]),
      rows.length ? el("ol", { class: "slurm-rank-list" }, shown.map((row, index) => el("li", { class: "slurm-rank-row", "data-refresh-key": `${index}:${row.name}` }, [
        el("span", { class: `pai-rank-no${index < 3 && row.hours > 0 ? " top" : ""}` }, [String(index + 1)]),
        el("span", { class: "slurm-rank-name", title: row.name }, [row.name]),
        el("span", { class: "slurm-rank-bar", "aria-hidden": "true" }, [el("i", { style: `width:${row.hours > 0 ? Math.max(0.8, row.hours / max * 100).toFixed(2) : 0}%` })]),
        el("span", { class: "slurm-rank-hours", title: t(`${hoursText(row.hours)} 卡时`, `${hoursText(row.hours)} card-hours`) }, [hoursText(row.hours)]),
        el("span", { class: "slurm-rank-share", title: t("占本榜合计", "Share of this board's total") }, [rankShare(row.hours, total)]),
      ]))) : note(t("这段时间内还没有记录。", "No records in this window yet.")),
      toggle && rows.length > RANK_TOP ? el("button", { type: "button", class: "pai-rank-more", "data-focus": `more:${key}`, "aria-expanded": String(!!expanded), onclick: toggle },
        [expanded ? t(`只看前 ${RANK_TOP} 位`, `Show top ${RANK_TOP} only`) : t(`显示全部 ${rows.length} 位用户`, `Show all ${rows.length} users`)]) : null,
    ]);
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
    ]);
    const users = (data.users || []).filter(item => number(item?.gpu_hours) != null);
    const total = users.reduce((sum, item) => sum + item.gpu_hours, 0);
    const excluded = (number(data.omitted) ?? 0) + (number(data.conflicts) ?? 0);
    // 口径收进提示：配置了文档时是"卡时口径 ↗"链接，没配置时是一个低调的"口径"提示，悬停 / 聚焦时都能看到那句话
    const basis = data.completed_only === false ? t("卡时 = 卡数 × 运行时长。", "Card-hours = cards × run time.")
      : t("只计已结束的分配，卡时 = 卡数 × 运行时长。", "Closed allocations only; card-hours = cards × run time.");
    const basisNode = doc("accounting", null, basis) || el("span", { class: "slurm-basis-hint slurm-tip", tabindex: "0", "data-tip": basis },
      [t("口径", "Basis"), el("span", { class: "slurm-sr" }, [`（${basis}）`])]);
    const boards = el("div", { class: "slurm-rank-boards" });
    const drawBoards = focus => {
      UI.live(boards).replaceChildren(
        rankBoard("users", t("用户", "Users"), n => t(`${count(n)} 位`, `${count(n)}`), data.users, ui.rankAll,
          () => { ui.rankAll = !ui.rankAll; drawBoards("more:users"); }),
        rankBoard("accounts", "Account", n => t(`${count(n)} 个`, `${count(n)}`), data.accounts, true, null),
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
        el("div", { class: "pai-rank-stat total" }, [el("span", {}, [t("卡时合计", "Total card-hours")]), el("b", {}, [hoursText(total)])]),
        el("div", { class: "slurm-rank-notes" }, [
          excluded > 0 ? el("span", {}, [t(`${count(excluded)} 条分配记录未计入`, `${count(excluded)} allocation ${excluded === 1 ? "record" : "records"} omitted`)]) : null,
          basisNode,
        ]),
      ]),
      boards,
    ]));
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
    clusterDocs = raw.docs ?? null;
    if (!window.LiveDOM?.draft(root)) { spotlight(null); historySpot(null); }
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
      // 推送端按行数上限省略的作业：占卡的作业都在，省略的只是 CPU 作业和排队作业。
      if (omittedJobs(raw) > 0 && ["overview", "jobs"].includes(tab)) {
        const listed = count(jobs.length), total = count(jobs.length + omittedJobs(raw));
        root.appendChild(el("div", { class: "pai-note warn", role: "status" }, [t(
          `作业太多，只列出 ${total} 个中的 ${listed} 个；占卡的作业都在。`,
          `Too many jobs: showing ${listed} of ${total}. Every job holding accelerators is listed.`)]));
      }
      if (tab === "nodes") root.appendChild(nodesPanel(cluster, raw));
      else if (tab === "node") await nodeDetail(root, cluster, nodes.find(node => node.name === id), raw, ui);
      else if (tab === "jobs") root.appendChild(jobsPanel(cluster, raw, ui));
      else if (tab === "job") await jobDetail(root, cluster, jobs.find(job => job.id === id), raw, ui);
      else if (tab === "history" && features.history) await historyPanel(root, cluster, ui);
      else if (tab === "ranking" && features.ranking) await rankingPanel(root, cluster, ui);
      else {
        root.appendChild(kpis(raw.summary || {}, raw));
        // 热力图和作业面板放在一起：指到一个作业或一张卡，两边同时标出来。
        // 宽屏上两者左右并排；分配趋势也放进这一组，宽屏上总是整宽排在两栏下面（节点多少、吸附与否都一样）。
        // 两者包在 .slurm-pair 里：吸附时它自成一行，热力图只在这一行里上下移动，不会压到下面的趋势图。
        const drawn = {};
        const map = heatmap(cluster, raw, drawn);
        const stage = el("div", {
          class: `slurm-stage${map.classList.contains("compact") ? " compact" : ""}${ui.pin.on ? " pinned" : ""}`,
          style: ui.pin.on ? `--slurm-pin-top:${ui.pin.top}px` : null,
          onmouseover: spotlightOn, onfocusin: spotlightOn,
          onmouseleave: () => spotlight(null), onfocusout: () => spotlight(null),
        }, [el("div", { class: "slurm-pair" }, [map, board(cluster, raw, ui, drawn)])]);
        root.appendChild(stage);
        if (!window.LiveDOM?.draft(root)) pinMap(stage, ui, true);
        requestAnimationFrame(() => {
          const live = document.getElementById("slurmJobs");
          if (live) motion(live);
          pinMap(live?.closest(".slurm-stage"), ui);
        });
        if (raw.collected_at != null) await seriesPanel(stage, cluster, { hours: 6 });
      }
    }
    // 每个页签底部一条"集群文档"（照 PAI 页底部那条），没有配置就不画
    const docsLine = docsRow();
    if (docsLine) root.appendChild(docsLine);
    if (Object.keys(raw.sources || {}).length) root.appendChild(sourcesPanel(raw.sources));
  }

  // 一个读数排出来大约多宽（em）：等宽数字每个 0.6em；UI.figure 把" / 总数"和"%"排成 0.56 倍的小字。
  const figureEm = text => {
    const value = String(text);
    const slash = value.indexOf(" / ");
    const [main, rest] = slash > 0 ? [value.slice(0, slash), value.slice(slash)] : /%$/.test(value) ? [value.slice(0, -1), "%"] : [value, ""];
    return 0.6 * [...main].length + 0.6 * 0.56 * [...rest].length;
  };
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
            stat(t("集群利用率", "Utilization"), meanPct(number(summary.compute_pct)),
              t("全部有读数的卡的实测计算均值", "Measured compute across all sampled cards")),
            stat(t("运行作业", "Running jobs"), count(summary.running)),
            stat(t("排队作业", "Queued jobs"), count(summary.pending)),
          ]) : note(raw.state === "error" ? t("快照读取失败", "Unable to read snapshot") : t("等待首轮采集", "Waiting for the first snapshot")),
          // 只有一个集群时说明跟着色带走；多个集群共用一条，放在最下面。
          values.length ? el("div", { class: "slurm-home-strip" }, [strip(values), many ? null : legend]) : null,
        ]);
      });
      if (!many) home.status.replaceChildren(...status(snapshots[0]).filter(Boolean));
      // 读数字号按各栏里最宽的读数定（所有栏同一个字号，数字仍在一条线上）：真实数据里"1,024 / 2,048"这类长数字也不越出格子
      const widest = Math.max(3, ...snapshots.flatMap(raw => raw.summary ? [resourcePair(raw.summary.allocated_gpus, raw.summary.total_gpus),
        meanPct(number(raw.summary.compute_pct)), count(raw.summary.running), count(raw.summary.pending)] : []).map(figureEm));
      home.body.replaceChildren(el("div", { class: "slurm-home-clusters", style: `--slurm-home-em:${widest.toFixed(2)}` }, blocks),
        // replaceChildren 会把 null 写成文字"null"，所以没有共用说明时什么都不传。
        ...(many && legend ? [legend] : []));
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
  interactive: ".slurm-sources summary, .slurm-pagination button, .slurm-h-toggle, .slurm-h-seg button, .slurm-h-mixbar i, .slurm-rank .pai-rank-more",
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
