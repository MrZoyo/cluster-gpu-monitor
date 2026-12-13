// PAI 物理卡、节点和总览指标。首页和各标签页复用同一组指标。
(() => {
  "use strict";
  const { el, t, LOW, ui, num, mean, pct, pct1, gpus, ago, clock, href, link, note, methodDetails, plural,
    nouns, stateText, chip, doc, OVERSOLD_TIP, oversoldChip, panel, rangeText } = window.PaiUI;

  // ── 单卡 ───────────────────────────────────────────────
  // 实测数字 = 计算利用率；空闲卡以 0 表示原配额未占用，不写入计算指标；未知卡斜纹。
  function cardTip(c, opts) {
    const lines = [(opts.label || "GPU " + c.index)];
    if (c.state === "free") lines.push(c.possiblyBorrowed
      ? t("可能被借用：原配额空闲，0 表示原配额未占用，不代表实测 GPU 利用率为 0%。原配额申请资源时优先，借用任务会被回收、释放资源并重新排队。",
        "Possibly borrowed: idle for the original quota. 0 means no original-quota allocation, not measured 0% GPU utilization. The original quota has priority; borrowing is reclaimed and the borrower requeues.")
      : t("原配额空闲：未关联到任务，节点请求量与 Pod 映射一致。", "Idle for the original quota: no mapped workload, and node requests match Pod mapping."));
    if (c.state === "unknown") lines.push(c.possiblyBorrowed
      ? t("借用待确认：原配额未见占用，但尚未定位全部借用任务，不能确认此卡空闲。", "Borrowing unconfirmed: no original-quota allocation, but not all borrowers are mapped; this GPU cannot be confirmed idle.")
      : t("分配状态未知：Pod 映射缺失或与节点请求量不一致", "Allocation unknown: Pod mapping missing or inconsistent"));
    if (c.compute || c.state === "measured" || c.state === "assigned") {
      lines.push(t("计算 ", "Compute ") + pct1(c.compute?.value) + (c.compute && !c.compute.fresh ? t("（陈旧）", " (stale)") : ""));
      lines.push(t("显存 ", "Memory ") + pct1(c.memory?.value) + (c.memory && !c.memory.fresh ? t("（陈旧）", " (stale)") : ""));
      if (c.compute) lines.push(t("源采样 ", "Sampled ") + clock(c.compute.sampled_at));
      const inferred = [c.compute, c.memory].find((x) => x?.by_order);
      if (inferred) lines.push(t(`指标取自任务内 GPU ${inferred.pod_gpu}：云监控按 Pod 内编号，物理卡号按升序推断`,
        `Metrics from in-Pod GPU ${inferred.pod_gpu}: CloudMonitor numbers GPUs per Pod; the physical card is inferred by ascending order`));
      if (c.physical) lines.push(t(`物理卡 ${c.physical.short} · GPU ${c.physical.index}`, `Physical card ${c.physical.short} · GPU ${c.physical.index}`)
        + (c.physical.byOrder ? t("（按升序推断）", " (inferred by ascending order)") : "")
        + (c.physical.fresh ? "" : t("（上次关联）", " (last seen)")));
      if (c.state === "assigned" && !c.compute && (c.assignments || []).length) lines.push(t("计算利用率未知：", "Compute unknown: ") + gapText(c));
    }
    (c.assignments || []).forEach((a) => lines.push((a.borrowed === true ? t("闲时借用 · ", "Idle borrowing · ") : "")
      + (a.owner_name || "—") + " · " + (a.workload_id || "—") + (a.pod ? " · " + a.pod : "") + (a.fresh ? "" : t("（上次关联）", " (last seen)"))));
    if (c.compute?.recent != null) lines.push(t(`近 10 分钟计算均值 ${pct1(c.compute.recent)}（${c.compute.recent_n} 个点）`, `10-min compute mean ${pct1(c.compute.recent)} (${c.compute.recent_n} points)`));
    if (c.low) lines.push(t(`已分配但近 10 分钟计算 <${LOW}%`, `Allocated, 10-min compute under ${LOW}%`));
    return lines.join("\n");
  }

  // 已分配但没有计算利用率的原因：后端给出原因码；旧后端没有该字段、或出现未知原因码时给笼统说明。
  const GAP_TEXT = new Map([
    ["no_metrics", ["该 Pod 尚未返回单卡计算指标", "this Pod has returned no per-GPU compute metrics yet"]],
    ["id_mismatch", ["该 Pod 的指标卡号与物理卡无法一一配对", "this Pod's metric GPU ids cannot be paired one-to-one with its physical cards"]],
    ["placement_conflict", ["两种 Pod 视图给出的卡号不一致", "the two Pod views disagree on this Pod's cards"]],
    ["invalid_indexes", ["Pod 落位含无效卡号", "the Pod placement contains invalid GPU indexes"]],
    ["several_nodes", ["同一 Pod 同时出现在多个节点", "the same Pod is listed under several nodes"]],
    ["shared_card", ["多个 Pod 关联到同一张卡", "several Pods map to this GPU"]],
  ]);
  function gapText(c) {
    return t(...(GAP_TEXT.get(c.metric_gap) || (c.assignments.length > 1 ? GAP_TEXT.get("shared_card")
      : ["该 Pod 的单卡计算指标未返回，或无法与物理卡配对", "this Pod's per-GPU compute metrics are missing or cannot be paired with its physical cards"])));
  }

  function cardParts(c) {
    const v = c.compute?.value;
    const u = c.state === "measured" ? UI.utilColor(v) : null;
    const color = u?.bg;
    const mem = c.memory?.value;
    const style = (color ? `--util-color:${color};--util-ink:${u.ink};` : "") + (mem != null ? `--mem-f:${Math.max(0, Math.min(100, mem)) / 100};` : "");
    const cls = " " + c.state + (c.low ? " low" : "") + (c.stale ? " stale" : "");
    const text = c.state === "measured" ? String(Math.round(v)) : c.state === "free" ? "0" : c.state === "unknown" ? "?" : "—";
    return { style, cls, text, mem };
  }

  // 紧凑格（热力图），8 卡一行
  function cell(c, opts) {
    const p = cardParts(c);
    return el("span", { class: "pai-cell" + p.cls, style: p.style, title: cardTip(c, opts || {}) }, [p.text]);
  }

  // 完整卡（节点页 / 任务页），沿用裸金属 .card 的结构
  function card(c, opts) {
    opts = opts || {};
    const p = cardParts(c);
    const sub = c.state === "free" ? t("原配额空闲", "Quota idle") : c.state === "unknown" ? (c.possiblyBorrowed ? t("借用待确认", "Unconfirmed") : t("未知", "Unknown"))
      : t("显存 ", "Mem ") + (p.mem == null ? "—" : Math.round(p.mem) + "%");
    return el(opts.href ? "a" : "div", { class: "card pai-card" + p.cls, style: p.style, href: opts.href || null, title: cardTip(c, opts) }, [
      el("span", { class: "idx" }, ["#" + (opts.index ?? c.index)]),
      el("span", { class: "now" + (p.text.length >= 3 ? " now-wide" : "") }, [p.text]),
      c.low ? el("span", { class: "held-mark" }) : (c.state === "measured" ? el("span", { class: "signal" }) : null),
      el("span", { class: "avg" }, [sub]),
    ]);
  }

  // 图例只列这一页画出来了的东西：传入 cards 时按实际出现的档位和状态取舍；不传时列全。
  function legend(opts = {}) {
    const bands = [[5, t("空闲", "Idle")], [20, t("在用", "In use")], [50, t("偏忙", "Busy")], [80, t("繁忙", "Very busy")], [95, t("满载", "Full")]];
    const cards = opts.cards;
    const has = (test) => !cards || cards.some(test);
    const level = (c) => UI.utilColor(c.compute?.value).level;
    const shownBands = bands.filter(([v]) => has((c) => c.state === "measured" && c.compute?.value != null && level(c) === UI.utilColor(v).level));
    const swatch = (cls, label, title) => el("span", { title: title || null }, [el("i", { class: cls }), label]);
    return el("div", { class: "pai-legend" }, [
      shownBands.length ? el("span", { class: "pai-legend-cap" }, [t("计算", "Compute")]) : null,
      ...shownBands.map(([v, label]) => el("span", {}, [el("i", { style: `background:${UI.utilColor(v).bg}` }), label])),
      opts.memory && has((c) => c.memory?.value != null) ? swatch("mem", t("显存（底条）", "Memory (bar)")) : null,
      has((c) => c.low) ? swatch("low", t(`近10分钟计算<${LOW}%`, `10-min <${LOW}%`), t(`已分配，但近 10 分钟计算 <${LOW}%`, `Allocated, 10-min compute <${LOW}%`)) : null,
      has((c) => c.state === "assigned") ? swatch("assigned", t("无读数", "No reading"), t("已分配，暂无计算读数", "Allocated, no compute reading yet")) : null,
      has((c) => c.state === "free") ? swatch("free", t("原配额空闲", "Quota idle")) : null,
      has((c) => c.state === "unknown") ? swatch("unknown", t("未知", "Unknown")) : null,
    ]);
  }

  // ── 页头 ───────────────────────────────────────────────
  function alertBox(value, label, tone, title, opts) {
    opts = opts || {};
    return el(opts.onclick ? "button" : "div", { class: "alert" + (tone ? " " + tone : "") + (opts.onclick ? " clickable" : ""), title: title || "",
      type: opts.onclick ? "button" : null, onclick: opts.onclick || null }, [
      el("b", {}, [String(value)]), el("span", {}, [label]), opts.sub ? el("small", { class: "alert-sub" }, [opts.sub]) : null]);
  }

  // 页头提醒的跳转：低负载 → 任务表按低负载排序；需核对 → 第一类问题所在位置。
  function goLowUtil() {
    Object.assign(ui, { sort: "low", desc: true, type: "all", q: "" });
    if (location.hash === "#/pai/workloads") GM.render(); else GM.go("/pai/workloads");
  }
  function scrollToId(id, fallbackPath) {
    const target = document.getElementById(id);
    if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
    else if (fallbackPath) GM.go(fallbackPath);
  }

  // 本环境处理口径：提交者保存数据与环境后重启 DSW，节点随后自愈；平台不会替用户直接重启。
  function healText(n, w) {
    const state = n.ReasonCode === "Recovering" ? t("自愈中", "self-healing") : t("健康异常", "unhealthy");
    const who = w.UserName || t("提交者", "the owner");
    return w.WorkloadType === "dsw"
      ? t(`节点 ${n.short} ${state}：等待 ${who} 保存数据和环境后重启 DSW「${w.WorkloadName}」，以继续节点自愈。`,
        `Node ${n.short} is ${state}: waiting for ${who} to save data and environment, then restart DSW "${w.WorkloadName}" so healing can continue.`)
      : t(`节点 ${n.short} ${state}：等待 ${who} 保存后停止或迁移任务「${w.WorkloadName}」，以继续节点自愈。`,
        `Node ${n.short} is ${state}: waiting for ${who} to save, then stop or migrate "${w.WorkloadName}" so healing can continue.`);
  }

  function nodeChips(n) {
    const tip = [n.ReasonCode && "ReasonCode " + n.ReasonCode, n.ReasonMessage && t("平台返回的自愈时间 ", "self-heal time from platform ") + n.ReasonMessage,
      n.healthPct != null && t("健康度 ", "health ") + Math.round(n.healthPct) + "%"].filter(Boolean).join(" · ");
    const borrowed = n.cards.filter((c) => c.borrowed).length;
    return [n.NodeStatus !== "Ready" ? chip(n.NodeStatus) : null,
      borrowed ? oversoldChip(t(`借用 ${borrowed} 卡`, `${borrowed} borrowed`)) : null,
      n.unhealthy ? el("span", { class: "pai-chip bad", title: tip }, [n.ReasonCode ? stateText(n.ReasonCode) : t("健康度 ", "Health ") + Math.round(n.healthPct) + "%"]) : null];
  }

  function allocationBar(m) {
    const s = m.sx;
    const assigned = m.cardsFlat.filter((c) => c.assignments.length).length;
    const seg = (n, cls, label) => (n ? el("span", { class: "seg " + cls, style: `flex:${n}`, title: `${label} ${n}` }) : null);
    return el("div", { class: "pai-alloc" }, [
      el("div", { class: "pai-alloc-bar" }, [
        seg(assigned, "used", t("已定位占用", "Mapped allocation")), seg(s.unknown, "unknown", t("未知", "Unknown")), seg(s.free, "free", t("原配额空闲", "Quota idle")),
      ]),
      el("div", { class: "pai-alloc-legend" }, [
        el("span", {}, [el("i", { class: "used" }), t(`已定位占用 ${assigned}`, `Mapped allocation ${assigned}`)]),
        s.unknown ? el("span", {}, [el("i", { class: "unknown" }), t(`未知 ${s.unknown}`, `Unknown ${s.unknown}`)]) : null,
        el("span", {}, [el("i", { class: "free" }), t(`原配额空闲 ${s.free}`, `Quota idle ${s.free}`)]),
        el("span", { class: "pai-alloc-total" }, [t(`共 ${s.physical} 张物理卡`, `${s.physical} physical GPUs`)]),
      ]),
    ]);
  }

  // 主读数（kpis）排在上、提醒与分配条在下，两排同一套五列网格，拼成一张纸
  function header(m, kpisNode) {
    const s = m.sx;
    // 需核对：按类别列出非零项；点击跳到第一项所在位置。
    const healing = s.unhealthy.filter((n) => n.ReasonCode === "Recovering").length;
    const issues = [
      [healing, t("节点自愈中", "node self-healing"), () => scrollToId(s.healBlocked.length ? "paiHealNote" : "paiHeat")],
      [s.unhealthy.length - healing, t("节点健康异常", "unhealthy node"), () => scrollToId("paiHeat")],
      [s.quotaMismatch.length, t("配额申请≠分配", "quota mismatch"), () => scrollToId("paiQuotas")],
      [s.unmapped.length, t("任务未关联节点", "unmapped workloads"), () => GM.go("/pai/workloads")],
      [s.conflicts.length, t("用户用量冲突", "usage conflicts"), () => GM.go("/pai/users")],
    ].filter(([n]) => n > 0);
    // 只有一类时大数字就是它的数量，标签不再重复数字。
    const issueLabel = ([n, name]) => (issues.length === 1 ? name : `${name} ${n}`);
    const attention = issues.reduce((a, [n]) => a + n, 0);
    const copy = el("div", { class: "command-copy" }, [
      el("div", { class: "eyebrow" }, ["PAI · " + (m.region || "—")]),
      el("h1", {}, [t("PAI 资源监控", "PAI resources")]),
      el("div", { class: "pai-head-meta" }, [
        chip(m.state),
        el("span", {}, [t("更新于 ", "Updated ") + ago(m.updatedAt)]),
        el("span", {}, [t(`每 ${m.poll_interval_s} 秒采集`, `Every ${m.poll_interval_s}s`)]),
        el("span", {}, ["Workspace " + (m.workspace_id || "—")]),
      ]),
    ]);
    const side = el("div", { class: "pai-head-side" }, [
      el("div", { class: "ops-strip", style: `--alert-count:${s.queued.length ? 4 : 3}` }, [
        alertBox(s.free, t("原配额空闲卡", "Quota-idle GPUs"), s.free ? "good" : "",
          t("原配额未占用的卡可能被借用；原配额申请时优先，借用任务会被回收。能否调度仍取决于 CPU、内存、节点健康和配额策略。",
            "GPUs idle for their original quota may be borrowed. The original quota has priority and borrowing is reclaimed on demand. Scheduling still depends on CPU, memory, node health and quota policy.")),
        alertBox(s.lowDims, t(`已分配但近 10 分钟计算 <${LOW}%`, `Allocated, 10-min compute <${LOW}%`), s.lowDims ? "hot" : "",
          t(`按任务的卡统计，含已映射和未映射的借用任务；用近 10 分钟均值判断，至少 5 个分钟点。点击查看任务，按低负载卡数排序。`,
            `Counted per workload GPU, including mapped and unmapped borrowers, using the 10-minute mean with at least 5 points. Click to open workloads sorted by low-utilization GPUs.`),
          { sub: s.lowDims ? t(`配额内 ${s.lowDims - s.oversoldLow} · 闲时 ${s.oversoldLow}`, `in quota ${s.lowDims - s.oversoldLow} · idle-time ${s.oversoldLow}`) : null,
            onclick: s.lowDims ? goLowUtil : null }),
        alertBox(attention, attention ? issueLabel(issues[0]) : t("需核对：无", "Nothing to reconcile"), attention ? "hot" : "",
          t("需核对包括：节点自愈中或健康异常、配额申请与分配不一致、配额内任务未关联节点、用户用量冲突。点击跳到第一项。",
            "Covers self-healing or unhealthy nodes, quota mismatches, unmapped in-quota workloads and usage conflicts. Click to jump to the first item."),
          { sub: issues.length > 1 ? issues.slice(1).map(issueLabel).join(" · ") : null, onclick: attention ? issues[0][2] : null }),
        s.queued.length ? alertBox(s.queued.length, s.unschedulable.length ? t(`排队（${s.unschedulable.length} 个可能排不上）`, `Queued (${s.unschedulable.length} may never fit)`) : t("排队任务", "Queued"),
          s.unschedulable.length ? "bad" : "hot", t("详情见页面顶部的排队横幅", "See the queue banner above")) : null,
      ]),
      allocationBar(m),
    ]);
    return el("section", { class: "command-panel pai-head" + (kpisNode ? " pai-head-joined" : "") }, [copy, kpisNode || null, side]);
  }

  // 非总览页的紧凑状态行：保留新鲜度与关键数字，不重复整块页头。
  // 非总览页的紧凑状态行：五段等权读数，标签在上、数值在下；借用只作为已分配的后缀。
  function slimHeader(m) {
    const s = m.sx, sum = m.summary || {};
    const item = (label, value, tone, extra) => el("div", { class: "pai-slim-item" + (tone ? " " + tone : "") }, [
      el("span", { class: "pai-slim-label" }, [label]), el("span", { class: tone === "pai-slim-allocation" ? "pai-slim-amount" : "pai-slim-value" }, [el("b", {}, [value]), extra || null])]);
    return el("section", { class: "pai-slim" }, [
      el("div", { class: "pai-slim-title" }, [el("span", { class: "eyebrow" }, ["PAI · " + (m.region || "—")]), chip(m.state),
        el("span", { class: "pai-muted" }, [t("更新于 ", "Updated ") + ago(m.updatedAt)])]),
      el("div", { class: "pai-slim-items" }, [
        item(t("原配额空闲", "Quota idle"), String(s.free), s.free ? "good" : ""),
        item(t("已分配 GPU", "Allocated GPUs"), allocatedCount(m), "pai-slim-allocation", s.oversoldGpu
          ? el("small", { class: "pai-slim-borrowed", title: OVERSOLD_TIP() }, [el("i", { class: "pai-borrowed-swatch", "aria-hidden": "true" }), t(`借 ${gpus(s.oversoldGpu)}`, `${gpus(s.oversoldGpu)} borrowed`)]) : null),
        item(t("任务计算均值", "Task compute"), meanPct(sum.task_compute_mean)),
        el("div", { class: "pai-slim-item" }, [estimateMetric(m, "slim")]),
        item(t("运行任务", "Running"), String(s.running)),
      ]),
    ]);
  }

  const taskMeanHint = (sum) => t(`运行任务中 ${sum.task_measured_gpus || 0} 张 GPU 的新鲜指标，每卡等权；含闲时任务，缺测不计零`,
    `Fresh metrics from ${nouns(sum.task_measured_gpus || 0, "GPU")} in running tasks, weighted equally per GPU; includes idle-time tasks, excludes missing values`);
  const clusterMeanHint = (sum) => t(`监控工作空间的任务 GPU 计算之和 ÷ 自有池 ${gpus(sum.physical_gpus)} 张物理卡；含池内借用，不增加容量。仅任务/指标完整且数量不超容量时折算；不是可逐卡核实的全池实测值。`,
    `Monitored workspace workload compute / ${gpus(sum.physical_gpus)} owned physical GPUs, including borrowing without adding capacity. Estimated only with complete workload metrics and consistent counts; not a fully mapped physical measurement.`);

  function estimateMetric(m, variant = "kpi") {
    const sum = m.summary || {}, info = m.estimateInfo || {}, available = num(sum.pool_compute_estimate) != null;
    const reasons = available ? [] : (info.reasons?.length ? info.reasons : [{labelZh:"当前快照未满足估算条件",labelEn:"The snapshot does not meet estimation requirements"}]);
    const label = t("全池计算均值（估算）", "Pool compute (est.)");
    const reasonLabel = r => t(r.labelZh, r.labelEn);
    const taskState = status => ({Saving:t("保存中","saving"),Stopping:t("停止中","stopping"),Stopped:t("已停止","stopped"),
      Terminating:t("终止中","terminating"),Terminated:t("已终止","terminated"),Succeeded:t("已完成","completed"),Failed:t("已失败","failed"),
      Starting:t("启动中","starting"),Creating:t("创建中","creating"),EnvPreparing:t("环境准备中","preparing environment")}[status] || stateText(status));
    const shortReasons = reasons.flatMap(r => {
      if(r.code === "non_running_allocations" && r.tasks?.length && r.tasks.reduce((n,w)=>n+(num(w.gpus)||0),0) === r.gpus) {
        const byState = new Map();
        r.tasks.forEach(w=>{const state=w.scheduled === false ? t("未调度","unscheduled") : taskState(w.status);byState.set(state,(byState.get(state)||0)+(num(w.gpus)||0));});
        return [...byState].map(([state,count])=>({code:r.code,text:t(`${gpus(count)} 张卡${state}`,`${nouns(gpus(count), "GPU")} ${state}`)}));
      }
      const count = gpus(r.gpus), compact = {
        non_running_allocations:t(`${count} 张卡占用状态待确认`,`${nouns(count, "GPU")} with unconfirmed allocation state`),
        missing_compute:t(`${count} 张卡缺指标`,`${nouns(count, "GPU")} missing metrics`),
        extra_compute:t(`多出 ${count} 条 GPU 指标`,`${count} extra GPU metrics`),
        retained_allocations:t(`${count} 张卡状态待确认`,`${nouns(count, "GPU")} awaiting confirmation`),
        unlisted_allocations:t(`${count} 张卡的任务未列出`,`${nouns(count, "GPU")} with unlisted workloads`),
        source_unavailable:t(`${r.sources?.length || "—"} 项关键来源未就绪`,`${r.sources?.length || "—"} required sources unavailable`),
        capacity_unknown:t("物理容量待确认","Physical capacity unconfirmed"),
        unknown_gpu_count:t(`${r.tasks?.length || "—"} 个任务卡数未知`,`${nouns(r.tasks?.length || "—", "workload")} with unknown GPU counts`),
        over_capacity:t(`${count} 张卡超出物理容量`,`${nouns(count, "GPU")} over capacity`),
        mapping_conflict:t(`${r.nodes?.length || "—"} 个节点映射冲突`,`${nouns(r.nodes?.length || "—", "node")} with mapping conflicts`),
        shared_cards:t(`${count} 张卡映射重叠`,`${nouns(count, "GPU")} with overlapping mappings`),
      };
      return [{code:r.code,text:compact[r.code] || reasonLabel(r)}];
    }).sort((a,b)=> {
      const priority = code => ({non_running_allocations:0,missing_compute:1,retained_allocations:2}[code] ?? 3);
      return priority(a.code)-priority(b.code);
    });
    const id = "paiEstimateTip-" + variant;
    let button, tip;
    const current = () => ({button:UI.live(button), tip:UI.live(tip)});
    const close = () => {
      const live = current();live.tip._pinned = false;
      if(live.tip.matches(":popover-open")) live.tip.hidePopover();
      live.button.setAttribute("aria-expanded", "false");
    };
    const show = () => {
      const live = current();
      if(!live.button.isConnected || window.LiveDOM?.draft(live.button)) return;
      if(!live.tip.matches(":popover-open")) live.tip.showPopover();
      live.button.setAttribute("aria-expanded", "true");
      const b = live.button.getBoundingClientRect(), below = innerHeight-b.bottom-20, above = b.top-20;
      live.tip.style.maxHeight = Math.max(60, Math.max(below,above)) + "px";
      const box = live.tip.getBoundingClientRect(), useBelow = box.height<=below || below>=above;
      live.tip.style.left = Math.max(12, Math.min(b.right - box.width, innerWidth - box.width - 12)) + "px";
      live.tip.style.top = Math.max(12, useBelow ? b.bottom+8 : b.top-box.height-8) + "px";
    };
    const leave = () => setTimeout(() => {
      const live = current();
      if(!live.tip._pinned && !live.button.matches(":hover, :focus") && !live.tip.matches(":hover")) close();
    }, 100);
    const escape = e => { if(e.key === "Escape") { e.preventDefault();e.stopPropagation();close(); } };
    button = el("button", { type:"button", class:"pai-estimate-info", "aria-label":t("查看估算口径与当前原因", "Estimation method and current reasons"),
      "aria-expanded":"false", "aria-controls":id, "aria-describedby":id,
      onmouseenter:show, onmouseleave:leave, onfocus:show, onblur:leave, onkeydown:escape,
      onclick:e=>{e.preventDefault();e.stopPropagation();const live=current();if(live.tip._pinned)close();else{show();live.tip._pinned=true;}} },
      [el("span", {class:"pai-info-icon", "aria-hidden":"true"}, ["i"])]);
    tip = el("div", {id, class:"pai-estimate-tip", popover:"auto", role:"tooltip", onmouseleave:leave, onkeydown:escape,
      ontoggle:e=>{const live=current();if(e.newState === "closed"){live.tip._pinned=false;live.button.setAttribute("aria-expanded","false");}} }, [
      el("strong", {}, [label]),
      reasons.length ? el("ul", {class:"pai-estimate-detail-reasons"}, reasons.map(r=>el("li", {}, [reasonLabel(r),
        r.tasks?.length ? el("small", {}, [r.tasks.map(w=>(w.name || w.id) + (w.gpus != null ? t(`（${gpus(w.gpus)} 卡）`, ` (${nouns(gpus(w.gpus), "GPU")})`) : "")
          + (w.status ? " · " + taskState(w.status) : "")).join(" · ")]) : null]))) : null,
      el("p", {}, [clusterMeanHint(sum)]),
    ]);
    const previousTip = document.getElementById(id);
    if(previousTip?.matches(":popover-open")) {
      // The reconciler retains the open element; carry its geometry into the draft, then fit updated content.
      tip.style.cssText = previousTip.style.cssText;
      requestAnimationFrame(()=>{if(UI.live(tip)===previousTip && previousTip.matches(":popover-open"))show();});
    }
    const value = available ? meanPct(sum.pool_compute_estimate) : "—";
    // 首页与任务计算均值共用一栏。短标签仍明确标出估算，全部原因随说明按钮展开。
    if (variant === "home") return el("span", { class: "pai-estimate pai-estimate-home" }, [
      el("span", { class: "pai-estimate-tag" }, [t("全池估算", "Pool est.")]),
      el("span", { class: "pai-estimate-value" }, [value]), button, tip,
      !available ? el("span", { class: "pai-home-reason" }, [shortReasons[0].text]) : null,
    ]);
    const shown = shortReasons.slice(0, 2), rest = shortReasons.slice(2);
    return el("div", {class:"pai-estimate pai-estimate-" + variant + (available ? "" : " unavailable")}, [
      // 无值时显示等宽"—"，"暂无法估算"放在下方小字
      el("div", {class:"pai-estimate-value v"}, UI.figure(value)),
      // "（估算）"作为一段整体换行，不拆成"（估" / "算）"；textContent 与 label 相同
      el("div", {class:"pai-estimate-heading k"}, [el("span", {}, [t("全池计算均值", "Pool compute "), el("span", {class:"pai-estimate-tag"}, [t("（估算）", "(est.)")])]), button]),
      available ? el("div", {class:"pai-estimate-summary hint"}, [t(`按 ${gpus(sum.physical_gpus)} 张物理卡折算`, `Across ${gpus(sum.physical_gpus)} physical GPUs`)])
        : el("div", {class:"pai-estimate-reasons hint"}, [el("span", {}, [t("暂无法估算", "Unavailable")]), ...shown.map(r=>el("span", {}, [r.text])),
          rest.length ? el("span", {class:"pai-estimate-more", title: rest.map(r=>r.text).join("\n")}, ["+" + rest.length]) : null]),
      tip,
    ]);
  }

  const allocatedCount = (m) => m.summary?.pool_scheduled_gpus == null ? "—"
    : `${gpus(m.summary.pool_scheduled_gpus)} / ${gpus(m.summary.physical_gpus)}`;
  const meanPct = (v) => v > 0 && v < 0.05 ? "<0.1%" : v > 0 && v < 9.95 ? pct1(v) : pct(v);
  const allocationHint = () => t("运行任务的调度卡数 ÷ 物理卡总数，借用只计一次",
    "Scheduled GPUs of running workloads / physical GPUs, borrowing counted once");
  // 借用是已分配量的子集：紫色只用于斜纹色块，文字保持中性色；完整口径在悬停提示里。
  const borrowedLabel = (m) => {
    const n = m.summary?.pool_scheduled_gpus == null ? "—" : gpus(m.sx.oversoldGpu);
    return el("span", { class: "pai-borrowed-subset", title: OVERSOLD_TIP() }, [el("i", { class: "pai-borrowed-swatch", "aria-hidden": "true" }),
      t(`其中借用 ${n} 卡`, `Including ${n} borrowed GPU${n === "1" ? "" : "s"}`)]);
  };

  function kpis(m) {
    const s = m.sx, sum = m.summary || {};
    const scheduled = num(sum.pool_scheduled_gpus), physical = num(sum.physical_gpus);
    const part = (v) => (physical ? Math.max(0, Math.min(100, v / physical * 100)) : 0);
    const rate = UI.allocationPct(scheduled, physical);
    const meter = rate === "—" ? null : el("div", { class: "pai-kpi-meter", "aria-hidden": "true" }, [
      el("i", { style: `width:${part(scheduled - s.oversoldGpu)}%` }), el("i", { class: "idle", style: `width:${part(s.oversoldGpu)}%` })]);
    const items = [
      [rate, t("GPU 分配率", "GPU allocation"), allocationHint(), "allocation"],
      [meanPct(sum.task_compute_mean), t("任务计算均值", "Task compute"), taskMeanHint(sum)],
      [null, null, null, "estimate"],
      [String(s.physical), t("物理 GPU", "Physical GPUs"), plural(m.nodes.length, "节点", "node") + (s.types.length ? " · " + s.types.join(" / ") : "")],
      [String(s.running), t("运行中任务", "Running workloads"), `DSW ${s.dsw} · DLC ${s.dlc}`],
    ];
    // 来源陈旧时数值为最近成功值：整排压低明度并提示，不只靠页面级警告。
    const stale = m.state !== "ok";
    return el("div", { class: "kpis pai-kpis" + (stale ? " stale" : ""), title: stale ? t(`部分来源陈旧或采集失败：数值为最近成功值，更新于 ${ago(m.updatedAt)}`, `Some sources are stale or failed: values are the last successful ones, updated ${ago(m.updatedAt)}`) : null }, items.map(([v, k, hint, kind]) => kind === "estimate" ? el("div", {class:"kpi pai-estimate-kpi"}, [estimateMetric(m)]) : el("div", { class: "kpi" + (kind === "allocation" ? " pai-allocation-kpi" : ""), title: hint || null }, [
      el("div", { class: "v" }, UI.figure(v)), el("div", { class: "k" }, [k]),
      kind === "allocation" ? meter : null,
      // 长说明（口径）只进悬停提示：元素保留给读屏，视觉隐藏；短的节点/类型行照常显示
      kind === "allocation" ? el("div", {class:"hint pai-allocation-detail"}, [
        el("span", {class:"pai-allocation-cards"}, [allocatedCount(m)]), borrowedLabel(m),
      ]) : el("div", { class: "hint" + (String(hint).length > 24 ? " tip-source" : "") }, [hint]),
    ])));
  }

  // ── 节点 ───────────────────────────────────────────────
  function nodeTile(n) {
    const who = n.owners.length ? n.owners.join(" · ") : n.free === n.cards.length
      ? (n.possibly_borrowed ? t("可能被借用", "Possibly borrowed") : t("原配额空闲", "Quota idle")) : "—";
    return el("a", { "data-refresh-key": n.NodeName, class: "pai-node-tile" + (n.NodeStatus !== "Ready" || n.unhealthy ? " cordoned" : ""), href: href("node", n.NodeName),
      title: n.NodeName + (n.quotaNames.length ? "\n" + t("所属配额：", "Quota: ") + n.quotaNames.join(", ") : "")
        + n.healTasks.map((w) => "\n" + healText(n, w)).join("") }, [
      el("div", { class: "pai-node-tile-head" }, [el("span", { class: "pai-node-name" }, [n.short]), ...nodeChips(n)]),
      el("div", { class: "pai-node-tile-sub" }, [
        n.quotaNames.length ? el("span", { class: "pai-node-quota" }, [n.quotaNames.join(", ")]) : null,
        el("span", { class: "pai-node-who" + (n.owners.length ? "" : " free"), title: n.holders.length ? n.holders.map((h) =>
          h.name + (h.borrowed ? t(" · 闲时借用", " · idle borrowing") : "") + " · GPU " + rangeText(h.indices)
          + (h.stale ? t("（上次关联）", " (last seen)") : "")).join("\n") : null }, [who]),
      ]),
      el("div", { class: "pai-cells" }, n.cards.map((c) => cell(c))),
    ]);
  }

  function heatPanel(m) {
    const s = m.sx;
    return panel(t("物理卡热力", "Physical GPU heatmap"), [
      ...s.healBlocked.flatMap((n, i) => n.healTasks.map((w, j) => el("div", { class: "pai-note warn", id: !i && !j ? "paiHealNote" : null }, [healText(n, w), " ",
        link(t("查看任务", "Open workload"), href("workload", w.WorkloadId)), " ", doc("selfHeal")]))),
      el("div", { class: "pai-node-grid" }, m.nodes.map(nodeTile)),
      m.cardsFlat.some((c) => c.possiblyBorrowed && c.state === "unknown") ? el("div", { class: "pai-note warn" }, [t(
        "借用待确认：部分借用任务尚未定位，显示 ? 的卡不能判为空闲。",
        "Borrowing unconfirmed: some borrowers are still unmapped, so GPUs shown as ? cannot be treated as idle.")]) : null,
      s.oversoldGpu ? el("div", { class: "pai-note oversold" }, [t(
        `${s.oversoldJobs} 个运行任务借用共 ${gpus(s.oversoldGpu)} 卡，已确认物理映射 ${s.borrowedMapped} 卡。`,
        `${nouns(s.oversoldJobs, "running workload borrows", "running workloads borrow")} ${nouns(gpus(s.oversoldGpu), "GPU")}; ${s.borrowedMapped} ${Number(s.borrowedMapped) === 1 ? "has" : "have"} confirmed physical mappings. `), doc("idle")]) : null,
      methodDetails([
        t("每格一张物理卡，数字为最新计算利用率；显存可通过悬停或进入节点、任务详情查看。只有节点、任务和两种 Pod 视图新鲜一致、且没有未定位的运行任务时，确认未分配的卡才显示 0。",
          "One square per physical GPU showing the latest compute; memory is available on hover and in node or workload details. A confirmed unallocated GPU shows 0 only when nodes, workloads and both Pod views are fresh and consistent, with no unlocated running workload."),
        t("借用卡显示借用任务与使用人。云监控的卡号是 Pod 内编号：与物理卡号相同，或恰好是完整的 0 到 n-1 时，按升序配对到该 Pod 的物理卡，逐卡位置属于推断；其余情况利用率保持未知（显示 —，悬停看原因），不按空闲补零。借用不增加物理容量，原配额需要时会回收。",
          "Borrowed GPUs show the borrowing workload and owner. CloudMonitor numbers GPUs per Pod: ids equal to the physical indexes, or a complete 0 to n-1 set, are paired in ascending order with that Pod's physical cards, so per-card positions are inferred. Otherwise utilization stays unknown (shown as —, hover for the reason) and is never filled in as idle. Borrowing adds no capacity and is reclaimed by the original quota."),
        t("已定位借用的 GPU 卡号见节点与任务详情；未确认的映射保持未知，显示为 ?。", "GPU indices of located borrowers are on node and workload pages; unconfirmed mappings stay unknown and show ?."),
      ]),
    ], { tools: legend({ cards: m.cardsFlat }), id: "paiHeat" });
  }

  function nodeRow(n, m) {
    const byId = Object.fromEntries(m.workloads.map((w) => [w.WorkloadId, w]));
    const jobs = n.workloadIds.map((id) => byId[id]).filter(Boolean);
    return el("div", { class: "pai-node-row", "data-refresh-key": n.NodeName }, [
      el("a", { class: "pai-node-id", href: href("node", n.NodeName), title: n.NodeName }, [
        el("b", {}, [n.short]),
        el("small", {}, [`${n.GPUType || "GPU"} · ${gpus(n.GPU)} GPU` + (n.quotaNames.length ? " · " + n.quotaNames.join(", ") : "")]),
        el("span", { class: "pai-inline" }, nodeChips(n)),
      ]),
      el("div", { class: "pai-node-jobs" }, jobs.length ? jobs.map((w) => el("div", {}, [
        link(w.WorkloadName, href("workload", w.WorkloadId)), el("small", {}, [" · " + (w.UserName || "—")]),
        w.oversold ? oversoldChip() : null,
      ])) : [el("span", { class: "pai-muted" }, [n.free ? t(`原配额空闲 ${n.free} 卡`, `${n.free} quota-idle GPUs`) : t("无关联任务", "No mapped workload")])]),
      el("div", { class: "cards" }, n.cards.map((c) => card(c, {
        href: c.assignments[0] ? href("workload", c.assignments[0].workload_id) : null }))),
    ]);
  }

  function nodesPanel(m) {
    const filters = [["all", t("全部", "All"), m.nodes.length], ["busy", t("有任务", "In use"), m.nodes.filter((n) => n.assigned).length],
      ["free", t("有原配额空闲卡", "Has quota-idle GPUs"), m.nodes.filter((n) => n.free).length]];
    const list = el("div", { class: "pai-node-list" });
    const draw = () => {
      const rows = m.nodes.filter((n) => ui.nodes === "all" || (ui.nodes === "busy" ? n.assigned : n.free))
        .sort((a, b) => b.assigned - a.assigned || a.NodeName.localeCompare(b.NodeName));
      UI.live(list).replaceChildren(...(rows.length ? rows.map((n) => nodeRow(n, m)) : [note(t("没有符合条件的节点", "No matching nodes"))]));
      UI.live(seg).querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.k === ui.nodes));
    };
    const seg = el("div", { class: "pai-seg" }, filters.map(([k, label, n]) => el("button", {
      "data-k": k, onclick: () => { ui.nodes = k; draw(); } }, [label, el("span", { class: "count" }, [String(n)])])));
    draw();
    return panel(t("节点与单卡", "Nodes & GPUs"), [legend({ memory: true, cards: m.nodes.flatMap((n) => n.cards) }), list], { tools: seg });
  }

  Object.assign(window.PaiUI, { cell, card, legend, header, slimHeader, kpis, taskMeanHint, clusterMeanHint, estimateMetric,
    heatPanel, nodesPanel, healText, nodeChips, nodeTile, cardParts, allocatedCount, allocationHint, meanPct });
})();
