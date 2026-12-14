// The entry script replaces this temporary namespace with the public SlurmUI interface.
// Shared display units, status labels and the distinction between placement and measurement.
window.SlurmUI = {};
window.SlurmUI.common = (() => {
  const { el, fmtPct } = UI;
  const t = (zh, en) => I18n.getLocale() === "zh" ? zh : en;
  const dash = "—";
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
  const setDocs = docs => { clusterDocs = docs; };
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

  // 利用率读数：不到 10% 时留一位小数。大集群上只有几张卡在跑时，整数会显示成 0%，看着像没有读数。
  const meanPct = input => number(input) == null ? dash : input > 0 && input < 0.05 ? "<0.1%"
    : input > 0 && input < 9.95 ? `${input.toFixed(1)}%` : fmtPct(input);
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

  const hasState = (job, state) => job.state?.toUpperCase().split(/[+,]/).includes(state);
  const isPending = job => hasState(job, "PENDING") && !hasState(job, "CONFIGURING");

  const serviceLabel = job => {
    if (job.service === "idle_time") return isPending(job) ? t("仅闲时", "Idle-time only") : t("闲时", "Idle-time");
    if (job.service === "either") return t("常规或闲时", "Regular or idle-time");
    if (job.service === "regular") return t("常规", "Regular");
    return job.service ? t("服务未知", "Service unknown") : null;
  };
  const requeueKey = job => job.requeue === true ? "on" : job.requeue === false ? "off" : "unknown";
  const requeueLabel = key => key === "on" ? t("自动重排", "Requeue on")
    : key === "off" ? t("不自动重排", "Requeue off") : t("重排未知", "Requeue unknown");
  const policyText = job => [serviceLabel(job), job.qos && `QoS ${job.qos}`, job.requeue === true && requeueLabel("on")].filter(Boolean).join(" · ");
  // 关闭时不占位置，缺少设置时仍保留问号。
  const requeuePaths = {
    on: "M20 5v6h-6 M20 11a8 8 0 1 0-1.6 6",
    unknown: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M9.5 9a2.6 2.6 0 1 1 4.1 2.2Q12 12.2 12 13.5 M12 16.5h.01",
  };
  function requeueIcon(key) {
    if (key === "off") return null;
    const label = requeueLabel(key);
    const tip = key === "unknown" ? t("自动重排设置未知", "This job has no requeue setting in the snapshot.") : null;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", requeuePaths[key]);
    svg.appendChild(path);
    return el("span", { class: `slurm-requeue ${key}${tip ? " slurm-tip" : ""}`, role: "img",
      title: tip ? "" : label, "data-tip": tip, "aria-label": tip || label }, [svg]);
  }
  const idleText = text => el("span", { class: "slurm-idle-time" }, [text]);
  function serviceTag(job) {
    if (!job.service) return null;
    const label = serviceLabel(job);
    const parts = job.service === "either" ? [t("常规或", "Regular or "), idleText(t("闲时", "idle-time"))]
      : [job.service === "idle_time" ? idleText(label) : label];
    return el("span", { class: "slurm-service", title: job.qos ? `QoS ${job.qos}` : null }, parts);
  }

  // 两次查询之间可能发生调度。映射与节点读数冲突时不把两者拼成分配数。
  function nodeCards(node, owners) {
    let mapped = 0, idle = 0;
    for (const card of node.cards || []) {
      const job = owners.get(`${node.name}/${card.index}`);
      if (job) mapped++;
      if (job?.service === "idle_time") idle++;
    }
    const allocated = number(node.allocated_gpus);
    const conflict = allocated != null && mapped > allocated
      ? t("节点与作业的分配读数不同步", "Node and job allocations are out of sync") : null;
    return { idle, allocated: conflict ? null : allocated, conflict };
  }

  return {
    t, dash, href, link, note, number, value, count, omittedJobs, instant, clock, age, resourcePair, unknown,
    groupLabel, gib, memory, memoryPair, STATES, doc, setDocs, docsRow, plural, stateTone, chip, reasonText,
    queueReason, panel, select, meanPct, computePct, jobSample, cardMemory, memoryPct, cardOwners, hasState, isPending,
    policyText, serviceTag, serviceLabel, requeueKey, requeueLabel, requeueIcon, idleText, nodeCards,
  };
})();
