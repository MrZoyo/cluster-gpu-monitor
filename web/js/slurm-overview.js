// Cluster KPIs, heatmap and the linked running/pending job board.
window.SlurmUI.overview = (() => {
  const { el, fmtPct } = UI;
  const {
    t, dash, href, link, note, number, value, count, omittedJobs, clock, resourcePair, unknown,
    memory, memoryPair, STATES, doc, plural, stateTone, chip, reasonText, panel, meanPct, computePct,
    jobSample, cardMemory, memoryPct, cardOwners, isPending, serviceTag, policyText, idleText, nodeCards, requeueKey, requeueLabel, requeueIcon,
  } = window.SlurmUI.common;
  const { seriesPanel } = window.SlurmUI.details;
  const COMPACT_NODES = 24;  // 加速卡节点多于这个数时，热力图改用紧凑格子
  // 首页与总览共用同一批作业样本。调度分配率不依赖设备是否有读数。
  function gpuMetrics(raw) {
    const { allocated_gpus: allocated, total_gpus: total, compute_pct: compute, compute_sampled: sampled } = raw.summary || {};
    // 作业占用的卡（能对上唯一作业的）上的读数，每卡等权；没有读数的卡不计
    const owners = cardOwners(raw.jobs || []);
    const held = (raw.nodes || []).flatMap(node => (node.cards || [])
      .filter(card => jobSample(card, owners.get(`${node.name}/${card.index}`))).map(computePct)).filter(reading => reading != null);
    const jobMean = held.length ? held.reduce((sum, reading) => sum + reading, 0) / held.length : null;
    const pair = resourcePair(allocated, total);
    const idleTime = raw.summary?.idle_time_gpus;
    const sub = idleTime === undefined ? t(`${pair} 卡`, `${pair} GPUs`)
      : el("span", {}, [t(`${pair} 卡 `, `${pair} `), "·\u00a0",
        idleText(t(`闲时\u00a0${count(idleTime)}`, `${count(idleTime)}\u00a0idle‑time`))]);
    return {
      allocation: {
        label: t("GPU 分配率", "GPU allocation"),
        amount: UI.allocationPct(allocated, total),
        sub,
        hint: t("已分配卡数 / 总卡数。未分配的卡能否调度，还取决于节点状态和资源限制。",
          "Allocated GPUs / total GPUs. Whether unallocated GPUs can be scheduled also depends on node state and resource limits.")
          + (idleTime === undefined ? "" : t("闲时卡已计入分配数，不含排队申请。无法确认时显示 —。",
            " Idle-time GPUs are included in allocations, excluding queued requests. A dash means unknown.")),
      },
      job: {
        label: t("作业计算均值", "Job compute"), amount: meanPct(jobMean),
        hint: held.length
          ? t(`运行作业占用的 ${count(held.length)} 张卡的实测计算均值，每卡等权；没有读数的卡不计`,
            `Measured compute across the ${count(held.length)} ${held.length === 1 ? "card" : "cards"} held by running jobs, weighted equally; cards without a reading are left out`)
          : t("没有占卡的运行作业，或其占用的卡没有可归属的读数", "No running job holds a card, or no readings can be attributed to it"),
      },
      pool: {
        label: t("全池计算均值", "Pool compute"), amount: meanPct(compute),
        hint: t(`全部 ${count(sampled)} 张有读数的卡的实测计算均值，包含未分配的卡`,
          `Measured compute across all ${count(sampled)} sampled ${sampled === 1 ? "card" : "cards"}, unallocated ones included`),
      },
    };
  }
  function kpis(raw) {
    const summary = raw.summary || {};
    const { allocation, job, pool } = gpuMetrics(raw);
    const fields = [
      allocation, job, pool,
      { label: t("CPU 已分配 / 总数", "Allocated / CPUs"), amount: resourcePair(summary.allocated_cpus, summary.total_cpus) },
      { label: t("内存 已分配 / 总量", "Memory allocated"), amount: memoryPair(summary.allocated_memory_mib, summary.total_memory_mib) },
      { label: t("运行作业", "Running jobs"), amount: count(summary.running) },
      { label: t("排队作业", "Queued jobs"), amount: count(summary.pending) },
    ];
    // 各格共用一个字号，按最长的数值算，窄屏上“已分配 / 总数”也不折行。
    const chars = Math.max(...fields.map(({ amount }) => String(amount).length));
    return el("div", { class: "kpis slurm-kpis", style: `--slurm-kpi-chars:${chars}` }, fields.map(({ label, amount, hint, sub }) =>
      el("div", { class: "kpi", title: hint, tabindex: hint ? "0" : null,
        "aria-label": hint ? [label, amount, sub?.textContent ?? sub, hint].filter(Boolean).join(" · ") : null }, [
        el("div", { class: "v" }, UI.figure(amount)), el("div", { class: "k" }, [label]),
        sub ? el("div", { class: "hint" }, [sub]) : null,
      ])));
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
  function heatCell(card, { owner, free, idle, compact, hideMapIdle, withMemory = true } = {}) {
    const compute = computePct(card);
    const memory = withMemory ? memoryPct(card) : null;
    const hollow = !!free && compute != null && compute < 10;
    // 没分给任何作业、卡上却有明显读数：读数取自稍早的一段时间，作业刚结束（下一批还没开始）时会这样。
    const stray = !!free && compute != null && !hollow;
    const style = [compute == null || hollow ? null : UI.utilStyle(compute),
      memory == null ? null : `--slurm-memory:${memory}%`].filter(Boolean).join(";");
    const readings = [`${t("计算", "Compute")} ${fmtPct(compute)}`, withMemory ? `${t("显存", "Memory")} ${fmtPct(memory)}` : null,
      owner ? owner.name || owner.id : free ? t("未分配", "Not allocated") : null,
      owner ? policyText(owner) : null,
      owner && !jobSample(card, owner) && (compute != null || memory != null)
        ? t("该读数未计入当前作业", "Reading excluded from the current job") : null,
      stray ? STRAY_TIP() : null].filter(Boolean);
    const kind = compute == null ? "unknown" : hollow ? "free" : compute < 10 ? "measured cold" : "measured";
    const hidden = hideMapIdle && owner?.service === "idle_time";
    const node = el("span", {
      class: hidden ? "pai-cell slurm-cell free" : `pai-cell slurm-cell ${kind}${idle ? " idle" : ""}${owner?.service === "idle_time" ? " idle-time" : ""}`,
      "data-index": card.index, "data-job": hidden ? null : owner?.id, style: hidden ? "" : style,
      title: hidden ? `#${card.index} · ${t("已隐藏闲时占用，资源可回收", "Idle-time allocation hidden · reclaimable")}`
        : card.index == null ? unknown() : `#${card.index} · ${readings.join(" · ")}`, "aria-hidden": "true",
    }, [hidden || compact || hollow ? "" : compute == null ? dash : Math.round(compute)]);
    // 图例和作业栏共用，隐藏闲时只改变卡格的画法。
    node._idle = idle;
    node._unknown = compute == null;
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
  const idleKey = () => legendKey("slurm-idle-key", t("闲置提醒", "Idle warning"));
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
  function heatmap(cluster, raw, ui, drawn = {}) {
    const nodes = raw.nodes || [];
    const jobs = raw.jobs || [];
    const groups = new Map();
    const owners = cardOwners(jobs);
    // 每个节点上有哪些作业，供作业面板联动时找到它所在的节点。
    const hosted = new Map();
    for (const job of jobs) if (!isPending(job) && !(ui.hideMapIdle && job.service === "idle_time")) for (const name of job.nodes || []) {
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
    const seen = { free: false, idle: false, idleTime: 0, unknown: false, meters: false, stray: 0, levels: new Set(), alerts: { bad: new Set(), warn: new Set() } };
    const withMemory = cardMemory(raw);
    const nodeTile = node => {
      const cards = node.cards || [];
      const absent = Math.max(0, Math.min(512, node.total_gpus || 0) - cards.length);
      const settled = number(node.allocated_gpus) != null && (owned.get(node.name) || 0) === node.allocated_gpus;
      const cells = cards.map(card => {
        const owner = owners.get(`${node.name}/${card.index}`);
        return heatCell(card, { owner, free: settled && !owner, idle: !!raw.features?.idle && idleFlagged(owner), compact, withMemory, hideMapIdle: ui.hideMapIdle });
      });
      for (let i = 0; i < absent; i++) cells.push(heatCell({}, { compact, withMemory }));
      const { idle: idleTime, allocated, conflict } = nodeCards(node, owners);
      seen.idleTime += idleTime;
      for (const cell of cells) {
        if (cell.classList.contains("free")) seen.free = true;
        if (cell._idle) seen.idle = true;
        if (cell._unknown) seen.unknown = true;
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
      const tally = conflict || `${t("加速卡已分配", "Cards allocated")} ${resourcePair(allocated, node.total_gpus)}`;
      // 紧凑显示时方格本身就是计数，数字和需要留意的状态都在悬停提示里；有状态的节点块换一个边框色，所有块一样高。
      const about = [node.name, tally, !conflict && idleTime ? t(`闲时 ${idleTime} 卡`, `${idleTime} idle-time`) : null,
        alert ? `${alert.label}（${alert.detail}）` : null].filter(Boolean).join(" · ");
      return el("a", {
        class: `pai-node-tile${alert && compact ? ` alert-${alert.tone}` : ""}`, href: href(cluster, "node", node.name), "data-refresh-key": node.name,
        "data-jobs": hosted.has(node.name) ? `|${hosted.get(node.name).join("|")}|` : null,
        "aria-label": compact ? about : null,
      }, [
        el("div", { class: "pai-node-tile-head" }, [
          el("span", { class: "pai-node-name slurm-node-name", title: compact ? about : node.name }, [short(node)]),
          alert && !compact ? el("span", { class: `pai-chip ${alert.tone}`, title: alert.detail }, [alert.label]) : null,
          compact ? null : el("span", { class: "slurm-node-count", title: conflict || t("已分配 / 总卡数", "Allocated / total cards") },
            [resourcePair(allocated, node.total_gpus)]),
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
    // 只重绘热力图，保留作业、实际分配数和其他页签的统计口径。
    const toggleIdle = () => {
      ui.hideMapIdle = !ui.hideMapIdle;
      LiveDOM.commit(UI.live(section), heatmap(cluster, raw, ui));
    };
    // 图例只列画出来了的东西。
    const legend = el("div", { class: "pai-legend" }, [
      ...bandKeys(seen.levels),
      compact || !withMemory ? null : legendKey("mem", t("显存", "Memory")),
      seen.free ? legendKey("slurm-free-key", seen.idleTime && ui.hideMapIdle
        ? t("未分配或可回收", "Unallocated or reclaimable") : t("未分配", "Not allocated")) : null,
      seen.idleTime ? el("button", {
        type: "button", class: "slurm-idle-toggle", "data-refresh-key": "map-idle",
        "aria-pressed": String(ui.hideMapIdle), "aria-label": t("隐藏闲时", "Hide idle-time"),
        title: ui.hideMapIdle ? t("显示闲时占用", "Show idle-time allocations") : t("隐藏闲时占用", "Hide idle-time allocations"),
        onclick: toggleIdle,
      }, [el("i", { class: "idle-time", "aria-hidden": "true" }), t("闲时", "Idle-time")]) : null,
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
    if (raw.summary?.idle_time_gpus > seen.idleTime) {
      const missing = count(raw.summary.idle_time_gpus - seen.idleTime);
      content.push(note(t(`另有 ${missing} 张闲时卡尚未定位到具体格子。`, `Additional idle-time GPUs without a confirmed cell: ${missing}.`)));
    }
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
  const spotlightOn = event => spotlight(event.target.closest?.(".slurm-requeue.unknown")
    ? null : event.target.closest?.("[data-job]")?.dataset.job ?? null, event.currentTarget);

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
    const seen = { wait: false, idle: false, unknown: false, requeue: false };
    const tile = job => {
      const pending = isPending(job);
      const total = cardsOf(job);
      const idle = flagged(job);
      const idleTime = job.service === "idle_time";
      const requeue = requeueKey(job);
      if (requeue === "on") seen.requeue = true;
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
        policyText(job), pending || !job.nodes?.length ? null : hostRange(job.nodes), reason,
        pending && number(job.submitted_at) != null ? t(`提交于 ${clock(job.submitted_at)}`, `submitted ${clock(job.submitted_at)}`) : null,
        idle ? t(...STATES[job.idle.state]) : null].filter(Boolean).join(" · ");
      return el("a", {
        class: `slurm-job${pending ? " pending" : ""}${idleTime ? " idle-service" : ""}${total > BOARD_WIDE ? " wide" : ""}`,
        href: href(cluster, "job", job.id), "data-job": job.id, "data-refresh-key": job.id, title: facts, "aria-label": facts,
      }, [
        el("span", { class: "slurm-job-head" }, [
          idle ? el("i", { class: "slurm-job-flag", "aria-hidden": "true" }) : null,
          // 名字完整显示，只控制断行位置：间隔号两侧不断开，括号连同里面的字作为一个整体
          el("b", { class: "slurm-job-name" }, nameParts(job.name || job.id)),
          requeueIcon(requeue),
        ]),
        groups.length ? el("span", { class: "slurm-squares", "aria-hidden": "true" }, [
          ...groups.map(group => el("span", { class: "slurm-squares-node", style: `--n:${Math.min(8, group.squares.length)}` }, group.squares)),
          total > BOARD_SQUARES ? el("small", {}, [`+${count(total - BOARD_SQUARES)}`]) : null,
        ]) : null,
        el("span", { class: "slurm-job-foot" }, [
          el("span", { class: "slurm-policy" }, [
            el("span", { class: "slurm-job-user" }, [value(job.user)]),
            idleTime || job.service === "either" ? serviceTag(job) : null,
          ]),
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
        onclick: () => { Object.assign(ui, { jobState: key, query: "", partition: "", kind: "", service: "", requeue: "", page: 0 }); },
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
    const keys = [
      seen.requeue ? el("span", {}, [requeueIcon("on"), requeueLabel("on")]) : null,
      seen.wait ? waitKey() : null, seen.idle && !drawn.idle ? idleKey() : null,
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

  async function overviewPanel(root, cluster, raw, ui) {
    root.appendChild(kpis(raw));
    // 热力图和作业面板放在一起：指到一个作业或一张卡，两边同时标出来。
    // 宽屏上两者左右并排；分配趋势也放进这一组，宽屏上总是整宽排在两栏下面（节点多少、吸附与否都一样）。
    // 两者包在 .slurm-pair 里：吸附时它自成一行，热力图只在这一行里上下移动，不会压到下面的趋势图。
    const drawn = {};
    const map = heatmap(cluster, raw, ui, drawn);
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

  return { overviewPanel, spotlight, gpuMetrics };
})();
