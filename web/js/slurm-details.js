// Tables, entity details and time-series queries shared with the overview.
window.SlurmUI.details = (() => {
  const { el, fmtPct } = UI;
  const {
    t, dash, href, link, note, number, value, count, omittedJobs, clock, age, unknown, groupLabel,
    gib, memory, chip, queueReason, panel, select, computePct, jobSample, cardMemory, memoryPct,
    cardOwners, hasState, isPending, idleText, nodeCards, serviceTag, serviceLabel, requeueKey, requeueLabel, requeueIcon,
  } = window.SlurmUI.common;
  const PAGE_SIZE = 50;
  const jobKind = job => {
    const requested = number(job.requested_gpus);
    const allocated = number(job.allocated_gpus);
    if (requested > 0 || allocated > 0) return "accelerator";
    return requested === 0 || allocated === 0 && hasState(job, "RUNNING") ? "cpu" : "unknown";
  };
  const jobKindName = kind => kind === "cpu" ? t("纯 CPU", "CPU only") : kind === "accelerator" ? t("加速卡", "Accelerator") : dash;
  function jobLink(cluster, job) {
    const policy = [serviceTag(job), requeueIcon(requeueKey(job))].filter(Boolean);
    return el("span", { class: "slurm-job-link" }, [
      link(job.name || job.id, href(cluster, "job", job.id)),
      policy.length ? el("span", { class: "slurm-policy" }, policy) : null,
    ]);
  }
  const nodeLink = (cluster, name) => link(name, href(cluster, "node", name));

  // 数字列可带闲时标记或申请说明，仍与其他数字右对齐。
  const NUMERIC = /^[\d.,\s/%—–-]*\d[\d.,\s/%—–-]*(?:\s?(?:[KMGT]i?B|核|卡|h|GPU·h))?$/;
  // opts.row(key)：给某一行加属性（如逐卡读数行悬停时高亮对应曲线）；opts.head[index]：表头文字后再放一个节点（如文档链接）。
  function table(columns, rows, empty, opts = {}) {
    if (!rows.length) return note(empty || t("暂无记录", "No records"));
    const numeric = columns.map((_, index) => {
      if (opts.numeric?.includes(index)) return true;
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

  // 排队时尚未分配。运行后只显示实配，申请不同才在详情和悬停中补充。
  function jobResource(job, key, detail = false) {
    const format = key === "memory_mib" ? memory : count;
    const requested = number(job[`requested_${key}`]);
    const allocated = number(job[`allocated_${key}`]);
    if (isPending(job)) return detail || requested == null ? format(requested)
      : t(`申请 ${format(requested)}`, `Req. ${format(requested)}`);
    if (requested == null || allocated === requested) return format(allocated);
    const note = t(`申请 ${format(requested)}`, `Requested ${format(requested)}`);
    return el("span", { title: note }, [format(allocated), detail ? t(`（${note}）`, ` (${note})`) : null]);
  }

  function jobTable(cluster, rows, showIdle, empty, idleDoc) {
    const columns = [t("作业", "Job"), t("用户", "User"), t("分区", "Partition"),
      t("状态", "State"), t("类型", "Type"), t("卡数", "Cards"),
      t("CPU 核数", "CPUs"), t("排队原因", "Queue reason")];
    if (showIdle) columns.push(t("闲置状态", "Idle state"));
    return table(columns, rows.map(job => [job.id, [jobLink(cluster, job), job.user, job.partition,
      chip(job.state, job.reason), jobKindName(jobKind(job)), jobResource(job, "gpus"),
      jobResource(job, "cpus"), isPending(job) ? queueReason(job.reason) : dash,
      ...(showIdle ? [job.idle ? chip(job.idle.state) : dash] : []),
    ]]), empty, { numeric: [5, 6], head: showIdle && idleDoc ? { [columns.length - 1]: idleDoc } : null });
  }

  function jobsPanel(cluster, raw, ui) {
    const { jobs = [], features = {} } = raw;
    const partitionOptions = partitionsOf(raw);
    const showService = "idle_time_gpus" in (raw.summary || {});
    if (!showService) ui.service = "";
    if (ui.partition && !partitionOptions.includes(ui.partition)) ui.partition = "";
    const host = el("div", { class: "slurm-job-results" });
    const redraw = () => {
      const q = ui.query.trim().toLocaleLowerCase();
      const visible = jobs.filter(job => (!ui.partition || job.partition?.split(",").includes(ui.partition))
        && (!ui.kind || ui.kind === jobKind(job))
        && (!ui.service || ui.service === job.service)
        && (!ui.requeue || ui.requeue === requeueKey(job))
        && (ui.jobState !== "pending" || isPending(job))
        && (ui.jobState !== "running" || hasState(job, "RUNNING"))
        && (!q || [job.id, job.name, job.user, job.account, job.qos].some(text => String(text ?? "").toLocaleLowerCase().includes(q))));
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
    const searchLabel = t("作业、用户、账户、QoS", "Job, user, account, QoS");
    const filters = el("div", { class: "slurm-toolbar slurm-filters" }, [
      el("input", { class: "pai-search", type: "search", value: ui.query, placeholder: searchLabel,
        "aria-label": searchLabel, oninput: event => update("query", event.currentTarget.value) }),
      select(t("分区", "Partition"), [["", t("全部分区", "All partitions")], ...partitionOptions.map(p => [p, p])],
        ui.partition, next => update("partition", next)),
      select(t("资源类型", "Resource type"), [["", t("全部资源", "All resources")],
        ["cpu", jobKindName("cpu")], ["accelerator", jobKindName("accelerator")]], ui.kind, next => update("kind", next)),
      select(t("作业状态", "Job state"), [["", t("全部状态", "All states")],
        ["pending", t("排队中", "Pending")], ["running", t("运行中", "Running")]], ui.jobState, next => update("jobState", next)),
      showService ? select(t("服务类型", "Service"), [["", t("全部服务", "All services")],
        ...["idle_time", "either", "regular", "unknown"].map(service => [service, serviceLabel({ service })])],
        ui.service, next => update("service", next)) : null,
      select(t("自动重排", "Automatic requeue"), [["", t("全部重排设置", "All requeue settings")],
        ...["on", "off", "unknown"].map(key => [key, requeueLabel(key)])], ui.requeue, next => update("requeue", next)),
    ]);
    redraw();
    return panel(t("作业", "Jobs"), [host], filters);
  }

  // 列表只列当前分配。容量可悬停查看，详情中仅在不同时补充。
  function nodeResources(node, owners, detail = false) {
    const { idle, allocated: cards, conflict } = nodeCards(node, owners);
    const tag = idleText(t(`闲时 ${count(idle)}`, `${count(idle)} idle-time`));
    const cardText = cards == null || !idle ? count(cards) : idle === cards ? tag
      : el("span", {}, [count(cards), " · ", tag]);
    const item = (used, total, text, format = count) => {
      const capacity = t(`总量 ${format(total)}`, `Capacity ${format(total)}`);
      return el("span", { title: capacity }, [text,
        detail && used !== total ? t(`（${capacity}）`, ` (${capacity})`) : null]);
    };
    return [
      conflict ? el("span", { title: conflict }, [dash]) : item(cards, node.total_gpus, cardText),
      item(node.allocated_cpus, node.total_cpus, count(node.allocated_cpus)),
      item(node.allocated_memory_mib, node.total_memory_mib, memory(node.allocated_memory_mib), memory),
    ];
  }
  const nodeLabels = () => [t("已分配卡数", "Allocated cards"), t("已分配 CPU", "Allocated CPUs"), t("已分配内存", "Allocated memory")];

  function nodesPanel(cluster, raw) {
    const grouped = (raw.nodes || []).some(node => node.group);
    const owners = cardOwners(raw.jobs || []);
    const columns = [t("节点", "Node"), ...(grouped ? [groupLabel(raw.cluster)] : []), t("分区", "Partitions"),
      t("状态", "State"), ...nodeLabels()];
    return panel(t("节点", "Nodes"), [table(columns, (raw.nodes || []).map(node => [node.name, [
      nodeLink(cluster, node.name), ...(grouped ? [node.group] : []), (node.partitions || []).join(", "), chip(node.state, node.reason),
      ...nodeResources(node, owners),
    ]]), null, { numeric: [columns.length - 3, columns.length - 2, columns.length - 1] })]);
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
    const owners = cardOwners(raw.jobs || []);
    const resources = nodeResources(node, owners, true);
    root.appendChild(panel(node.name, [metaList([
      [t("状态", "State"), chip(node.state, node.reason)],
      ...(node.group ? [[groupLabel(raw.cluster), node.group]] : []),
      [t("分区", "Partitions"), node.partitions?.join(", ")],
      ...nodeLabels().map((label, index) => [label, resources[index]]),
      ...(node.reason ? [[t("节点原因", "Node reason"), node.reason]] : []),
    ])], tools));
    const jobs = (raw.jobs || []).filter(job => job.nodes?.includes(node.name));
    const palette = cardPalette(cards.map(card => card.index));
    if (node.total_gpus > 0 || cards.length) {
      root.appendChild(panel(t("逐卡读数", "Per-card readings"), [
        cardTable(cluster, cards.map(card => ({ node: node.name, card })), false, owners, (_, index) => palette.get(index), cardMemory(raw)),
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
    const pending = isPending(job);
    const nodes = (job.nodes || []).map(name => nodeLink(cluster, name));
    root.appendChild(panel(job.name || job.id, [metaList([
      [t("作业 ID", "Job ID"), job.id], [t("用户", "User"), job.user], ["Account", job.account],
      [t("分区", "Partition"), job.partition], ["QoS", job.qos], [t("状态", "State"), chip(job.state, job.reason)],
      ...(job.service ? [[isPending(job) ? t("候选服务", "Requested service") : t("服务类型", "Service"), serviceTag(job)]] : []),
      ...(job.requeue === false ? [] : [[t("自动重排", "Automatic requeue"), job.requeue === true
        ? t("开启 · 重排后脚本从头执行，断点恢复由程序处理", "On · The script starts over. The application must restore its checkpoint.")
        : t("未知，快照中没有此作业的重排设置", "Unknown. The snapshot has no requeue setting for this job.")]]),
      [t("类型", "Type"), jobKindName(jobKind(job))],
      [pending ? t("申请卡数", "Requested cards") : t("已分配卡数", "Allocated cards"), jobResource(job, "gpus", true)],
      [pending ? t("申请 CPU", "Requested CPUs") : t("已分配 CPU", "Allocated CPUs"), jobResource(job, "cpus", true)],
      [pending ? t("申请内存", "Requested memory") : t("已分配内存", "Allocated memory"), jobResource(job, "memory_mib", true)],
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


  return { nodesPanel, nodeDetail, jobsPanel, jobDetail, sourcesPanel, seriesPanel };
})();
