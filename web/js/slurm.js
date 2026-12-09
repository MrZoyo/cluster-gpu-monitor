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

  function uiFor(cluster) {
    if (!uiByCluster.has(cluster)) {
      uiByCluster.set(cluster, {
        query: "", partition: "", kind: "", jobState: "", page: 0, queueOpen: false, lastWeek: false,
        chartJob: null, chartNode: null, cardNode: null, cardIndex: null,
      });
    }
    return uiByCluster.get(cluster);
  }

  function chip(state, title) {
    const raw = state || "unknown";
    const entry = Object.hasOwn(STATES, raw) ? STATES[raw] : null;
    const flags = raw.toUpperCase().split("+");
    const tone = entry?.[2] || (flags.some(flag => ["DOWN", "FAIL"].includes(flag)) ? "bad"
      : flags.some(flag => ["DRAIN", "DRAINING", "DRAINED", "NO_RESPOND"].includes(flag)) ? "warn" : "muted");
    return el("span", { class: `pai-chip ${tone}`, title: title || (entry ? raw : null) }, [entry ? t(entry[0], entry[1]) : raw]);
  }

  function queueReason(reason) {
    if (!reason || reason === "None" || reason === "NONE") return dash;
    const entry = Object.hasOwn(REASONS, reason) ? REASONS[reason] : null;
    return el("span", { title: entry ? reason : null }, [entry ? t(...entry) : reason]);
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
    const { total_gpus: total, allocated_gpus: used, compute_pct: compute, compute_sampled: sampled } = summary;
    const unallocated = number(total) != null && number(used) != null && total >= used ? total - used : null;
    const coverage = number(sampled) == null ? null : t(`采到 ${sampled} 张卡`, `${sampled} cards sampled`);
    const fields = [
      [t("加速卡", "Accelerators"), count(total)],
      [t("已分配卡", "Allocated"), count(used)],
      [t("未分配卡", "Unallocated"), count(unallocated),
        t("可调度性还取决于节点状态和资源限制。", "Scheduling also depends on node state and resource limits.")],
      [t("实测计算均值", "Measured compute"), fmtPct(number(compute)), coverage],
      [t("CPU 已分配 / 总数", "Allocated / CPUs"), resourcePair(summary.allocated_cpus, summary.total_cpus)],
      [t("运行作业", "Running jobs"), count(summary.running)],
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

  // quiet：节点上没有任何分配时，读数为 0 的格子不写数字，悬停仍可看到读数。
  function heatCell(card, owner, quiet) {
    const compute = computePct(card);
    const memory = memoryPct(card);
    const style = [compute == null ? null : `--util-color:${UI.utilColor(compute).bg}`,
      memory == null ? null : `--slurm-memory:${memory}%`].filter(Boolean).join(";");
    const readings = [`${t("计算", "Compute")} ${fmtPct(compute)}`, `${t("显存", "Memory")} ${fmtPct(memory)}`];
    if (owner) readings.push(owner.name || owner.id);
    return el("span", {
      class: `pai-cell slurm-cell ${compute == null ? "unknown" : "measured"}`,
      "data-index": card.index, style,
      title: card.index == null ? unknown() : `#${card.index} · ${readings.join(" · ")}`, "aria-hidden": "true",
    }, [compute == null ? dash : quiet && Math.round(compute) === 0 ? "" : Math.round(compute)]);
  }

  function heatmap(cluster, nodes, jobs) {
    const groups = new Map();
    const owners = cardOwners(jobs);
    for (const node of nodes) {
      if (!(node.total_gpus > 0 || node.cards?.length)) continue;
      const group = node.group || "";
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(node);
    }
    const legend = el("div", { class: "pai-legend" }, [
      el("span", {}, [el("i", { class: "slurm-compute-key", "aria-hidden": "true" }), t("计算 %", "Compute %")]),
      el("span", {}, [el("i", { class: "mem", "aria-hidden": "true" }), t("显存", "Memory")]),
      el("span", {}, [el("i", { class: "unknown", "aria-hidden": "true" }), t("未知", "Unknown")]),
    ]);
    const nodeTile = node => {
      const cards = node.cards || [];
      const absent = Math.max(0, Math.min(512, node.total_gpus || 0) - cards.length);
      const cells = cards.map(card => heatCell(card, owners.get(`${node.name}/${card.index}`), node.allocated_gpus === 0));
      for (let i = 0; i < absent; i++) cells.push(heatCell({}));
      return el("a", { class: "pai-node-tile", href: href(cluster, "node", node.name), "data-refresh-key": node.name }, [
        el("div", { class: "pai-node-tile-head" }, [
          el("span", { class: "pai-node-name slurm-node-name", title: node.name }, [node.name]),
          chip(node.state, node.reason),
          el("span", { class: "slurm-node-count", title: t("已分配 / 总卡数", "Allocated / total cards") },
            [resourcePair(node.allocated_gpus, node.total_gpus)]),
        ]),
        el("div", { class: "pai-cells" }, cells),
      ]);
    };
    const content = [...groups].map(([group, members]) => el("section", { class: "slurm-node-group", "data-refresh-key": `group:${group}` }, [
      groups.size > 1 || group ? el("h4", {}, [group || t("其他节点", "Other nodes")]) : null,
      el("div", { class: "pai-node-grid" }, members.map(nodeTile)),
    ]));
    return panel(t("加速卡热力图", "Accelerator heatmap"), content.length ? content : [note(t("暂无加速卡节点", "No accelerator nodes"))], legend);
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

  function queue(cluster, jobs, ui, complete) {
    const pending = jobs.filter(isPending);
    if (!pending.length && complete) return null;
    const caption = complete ? t(`排队作业 ${pending.length}`, `${pending.length} queued jobs`) : t("可见的排队作业", "Visible queued jobs");
    const rows = pending.slice(0, PAGE_SIZE).map(job => el("li", { class: "pai-queue-item", "data-refresh-key": job.id }, [
      jobLink(cluster, job),
      el("span", { class: "slurm-muted" }, [value(job.user)]),
      el("span", { class: "slurm-muted" }, [value(job.partition)]),
      el("span", {}, [jobKindName(jobKind(job))]),
      queueReason(job.reason),
    ]));
    const more = pending.length > PAGE_SIZE ? el("a", {
      class: "slurm-queue-link", href: href(cluster, "jobs"), onclick: () => {
        Object.assign(ui, { jobState: "pending", query: "", partition: "", kind: "", page: 0 });
      },
    }, [t("查看全部排队作业", "Open all queued jobs")]) : null;
    return el("details", {
      id: "slurmQueue", class: "pai-queue slurm-queue", open: ui.queueOpen ? "" : null,
      ontoggle: event => { if (!window.LiveDOM?.draft(event.currentTarget)) ui.queueOpen = event.currentTarget.open; },
    }, [
      el("summary", { class: "pai-queue-head" }, [
        el("strong", {}, [caption]), el("span", { class: "pai-queue-toggle", "aria-hidden": "true" }, [el("span", { class: "chevron" }, ["▾"])]),
      ]),
      rows.length ? el("ul", { class: "pai-queue-list", tabindex: "0", "aria-label": caption }, rows)
        : note(t("暂无可见的排队作业", "No visible queued jobs")),
      more,
    ]);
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
      t("状态", "State"), t("已分配 / 总卡数", "Allocated / total cards"), t("CPU 已分配 / 总数", "Allocated / CPUs")];
    return panel(t("节点", "Nodes"), [table(columns, (raw.nodes || []).map(node => [node.name, [
      nodeLink(cluster, node.name), ...(grouped ? [node.group] : []), (node.partitions || []).join(", "), chip(node.state, node.reason),
      resourcePair(node.allocated_gpus, node.total_gpus), resourcePair(node.allocated_cpus, node.total_cpus),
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
        const disclosure = queue(cluster, jobs, ui, raw.jobs_complete !== false);
        root.appendChild(kpis(raw.summary || {}));
        if (disclosure) root.appendChild(disclosure);
        root.appendChild(heatmap(cluster, nodes, jobs));
        if (features.idle) {
          const alerts = jobs.filter(job => ["warning", "would_cancel"].includes(job.idle?.state));
          // 完整记录在下面的作业表里，这里只列出是谁、占了几张卡。
          if (alerts.length) root.appendChild(panel(t("闲置提醒", "Idle notices"), [table(
            [t("作业", "Job"), t("用户", "User"), t("已分配卡数", "Cards allocated"), t("闲置状态", "Idle state")],
            alerts.slice(0, PAGE_SIZE).map(job => [job.id, [jobLink(cluster, job), job.user, count(job.allocated_gpus), chip(job.idle.state)]]))]));
        }
        const active = jobs.filter(job => !isPending(job)).slice(0, 8);
        if (active.length) root.appendChild(panel(t("当前作业", "Current jobs"), [jobTable(cluster, active, features.idle)],
          link(t("查看列表", "Open jobs"), href(cluster, "jobs"))));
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
