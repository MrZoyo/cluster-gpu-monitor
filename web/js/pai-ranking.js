// PAI 周排行、滚动窗口、归属说明和 CSV 导出。
(() => {
  "use strict";
  const { el, t, pct, pct1, gpus, href, link, note, plural, nouns, dur, doc, OVERSOLD_TIP, metaList } = window.PaiUI;

  // ── 排行：Feature / 用户。按小时历史汇总（最长 32 天），时间窗独立于裸金属 ─────
  // 维度切换只重绘本面板（数据已含两种维度）；切换时间窗才重新请求。
  const rankState = { window: "week", dimension: "feature", expanded: false, methodOpen: false, rowDetails: new Set() };
  const RANK_PAGE = 30, RANK_FULL = 90, RANK_IDLE = 10;
  const rankNumber = (v) => v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 });
  const reportClock = (ts, zone = "Asia/Shanghai") => ts == null ? "—" : new Date(ts * 1000).toLocaleString("sv-SE", { timeZone: zone });
  const minuteClock = (ts, zone) => ts == null ? "—" : reportClock(ts, zone).slice(0, 16);
  const reportZone = (data) => data.timezone === "Asia/Shanghai" ? t("北京时间", "Asia/Shanghai") : data.timezone || "Asia/Shanghai";
  function weekRule(data) {
    const days = { monday: ["周一", "Monday"], tuesday: ["周二", "Tuesday"], wednesday: ["周三", "Wednesday"],
      thursday: ["周四", "Thursday"], friday: ["周五", "Friday"], saturday: ["周六", "Saturday"], sunday: ["周日", "Sunday"] };
    return `${reportZone(data)} ${t(...(days[data.week_start] || days.monday))} ${data.reset_time || "00:00"}`;
  }
  // GPU·小时等累计量：大数取整加千分位，小数保留一位。
  const hrs = (v) => v == null ? "—" : !v ? "0" : v >= 100 ? Math.round(v).toLocaleString() : Number(v).toFixed(1);
  // 拆分项与合计同精度，最后一项取“合计 − 其余项”，保证页面上可见的加法闭合（真实值仍在提示与 CSV）。
  function splitHrs(total, parts) {
    const d = total >= 100 ? 0 : 1, k = 10 ** d;
    const r = parts.map((v) => Math.round((v || 0) * k));
    r[r.length - 1] = Math.max(0, Math.round((total || 0) * k) - r.slice(0, -1).reduce((a, b) => a + b, 0));
    return r.map((n, i) => !n ? (parts[i] > 0 ? (d ? "<0.1" : "<1") : "0") : d ? (n / k).toFixed(1) : n.toLocaleString());
  }
  // 覆盖率可能极小（上线首日约 0.02%），不能显示成 0.0%。
  const share = (v) => v == null ? "—" : v > 0 && v < 0.1 ? "<0.1%" : pct1(v);
  const span = (sec) => {
    const h = Math.floor(sec / 3600), d = Math.floor(h / 24);
    if (!d) return dur(sec);
    return h % 24 ? t(`${d} 天 ${h % 24} 小时`, `${d}d ${h % 24}h`) : t(`${d} 天`, `${d}d`);
  };
  function exportRanking(data, dimension) {
    const feature = dimension === "feature";
    const rows = feature ? [...(data.features || []), ...(data.root_quota ? [data.root_quota] : [])] : data.users || [];
    const fields = feature ? ["quota_id", "quota_name", "is_root", "rank", "direct_gpu_hours", "root_attributed_gpu_hours", "unattributed_gpu_hours", "gpu_hours", "quota_gpu_hours", "borrowed_gpu_hours",
      "capacity_gpu_hours", "used_gpu_hours", "occupancy_pct", "observed_quota_hours", "expected_quota_hours", "absent_quota_hours", "quota_coverage_pct",
      "effective_gpu_hours", "measured_gpu_hours", "hardware_efficiency_pct", "gpu_metric_coverage_pct", "compute_mean", "gpu_memory_mean", "cpu_core_hours", "mem_gib_hours", "workloads",
      "current_capacity_gpu", "current_used_gpu", "current_occupancy_pct", "current_allocated_gpu", "current_ancestor_allocated_gpu", "quota_fresh"]
      : ["user_id", "username", "gpu_hours", "borrowed_gpu_hours", "effective_gpu_hours", "measured_gpu_hours",
        "hardware_efficiency_pct", "gpu_metric_coverage_pct", "compute_mean", "gpu_memory_mean", "cpu_core_hours", "cpu_util_mean", "mem_gib_hours", "ram_util_mean", "workloads"];
    const cell = (v) => '"' + String(v == null ? "" : v).replace(/^[=+@-]/, "'$&").replaceAll('"', '""') + '"';
    const metadata = ["window", "timezone", "week_start", "reset_time", "since_local", "until_local", "generated_local", "history_first_hour_local", "truncated", "boundary_estimate", "quota_coverage_basis"];
    const prefix = [data.window, data.timezone, data.week_start, data.reset_time, ...[data.since, data.until, data.generated_at, data.first_hour].map(ts => reportClock(ts, data.timezone)), data.truncated, data.boundary_estimate, data.quota_coverage_basis];
    const clusterFields = ["task_utilization_estimate_pct", "task_occupancy_pct", "task_estimate_coverage_pct", "task_estimate_hours", "task_capacity_gpu_hours", "task_occupied_gpu_hours", "task_effective_gpu_hours", "physical_utilization_pct", "physical_metric_coverage_pct", "scope"];
    metadata.push(...clusterFields.map(k => "cluster_" + k));
    prefix.push(...clusterFields.map(k => data.cluster?.[k]));
    metadata.push("feature_attribution_basis", "feature_attribution_fresh", "feature_attribution_fetched_at", "root_quota_usage_scope", "total_gpu_hours", "total_borrowed_gpu_hours", "user_quota_basis", "unresolved_root_gpu_hours");
    prefix.push(data.feature_attribution?.basis, data.feature_attribution?.fresh, data.feature_attribution?.fetched_at,
      data.root_quota_usage_scope, data.totals?.gpu_hours, data.totals?.borrowed_gpu_hours, data.user_quota_basis,
      data.feature_attribution?.unresolved_root_gpu_hours == null ? null : JSON.stringify(data.feature_attribution.unresolved_root_gpu_hours));
    const csv = [metadata.concat(fields), ...rows.map(r => prefix.concat(fields.map(k => r[k])))].map(r => r.map(cell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["﻿", csv], { type: "text/csv;charset=utf-8" }));
    const a = el("a", { href: url, download: `pai-${dimension}-${data.window}-${reportClock(data.until, data.timezone).slice(0, 10)}.csv` });
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // Feature 区分色：只用于用户排行里同一根用量条的分段。按 quota_id 排序分配，各时间窗颜色一致；
  // 色相避开利用率红橙、警示琥珀与闲时紫，饱和度压低；根配额直接提交和已删除的历史配额不是现有 feature，用中性灰。
  const FEATURE_HUES = [199, 152, 330, 222, 95, 178, 300, 128];
  function featureColors(data) {
    const light = document.body.dataset.theme === "light";
    const roots = new Set([data.root_quota?.quota_id, ...(data.features || []).filter((f) => f.is_root).map((f) => f.quota_id)].filter(Boolean).map(String));
    const gone = new Set((data.features || []).filter((f) => f.current_capacity_gpu == null && f.current_used_gpu == null).map((f) => String(f.quota_id)));
    const ids = [...new Set([...(data.features || []).map((f) => String(f.quota_id)),
      ...(data.users || []).flatMap((u) => (u.quotas || []).map((q) => String(q.quota_id)))])].filter((id) => !roots.has(id) && !gone.has(id)).sort();
    const n = FEATURE_HUES.length;
    const map = new Map(ids.map((id, i) => [id, `hsl(${(FEATURE_HUES[i % n] + 17 * Math.floor(i / n)) % 360}, ${light ? 52 : 48}%, ${light ? 44 : 60}%)`]));
    return (id) => (roots.has(String(id)) ? "var(--muted)" : map.get(String(id)) || "var(--faint)");
  }

  // 横向用量条，长度按本榜最大值归一。用户排行：按提交 Quota 分色，斜纹紫为借用。
  // Feature 排行：实色为直接提交，描边浅色为根配额归属，灰色为根配额未归属；借用是总量子集，画在下方细条，不另占长度。
  function usageBar(parts, max) {
    return el("div", { class: "pai-rank-bar" }, parts.filter((p) => p.v > 0).map((p) => el("i", {
      class: p.idle ? "idle" : p.cls || null, title: p.title || null,
      style: `width:${Math.max(0.8, p.v / max * 100)}%` + (p.color ? `;--c:${p.color}` : "") })));
  }
  function usageCell(total, idle, parts, max, sum, opts = {}) {
    if (total == null) return el("span", { class: "pai-dash", title: t("该窗口无任务历史", "No task history in this window") }, ["—"]);
    return el("div", { class: "pai-rank-usage" }, [
      el("div", { class: "pai-rank-usage-top" }, [
        el("b", {}, [hrs(total)]),
        idle > 0 ? el("span", { class: "idle", title: OVERSOLD_TIP() }, [t(`借用 ${hrs(idle)}`, `${hrs(idle)} borrowed`)]) : null,
        sum > 0 ? el("span", { class: "share", title: t("占全局合计（每个任务只计一次）", "Share of the global total (each task counted once)") }, [share(total / sum * 100)]) : null,
      ]),
      usageBar(parts, max),
      opts.strip > 0 ? el("div", { class: "pai-rank-sub", title: t(`其中借用 ${hrs(opts.strip)} GPU·h，已含在总量内`, `${hrs(opts.strip)} GPU-h borrowed, already included in the total`) },
        [el("i", { style: `width:${Math.max(0.8, opts.strip / max * 100)}%` })]) : null,
      ...(opts.extra || []),
    ]);
  }
  // 与用量条同色的来源图例：[class, 标签, GPU·h, 提示]
  const sourceLine = (items) => el("div", { class: "pai-rank-src" }, items.map(([cls, label, text, title]) =>
    el("span", { class: cls, title: title || null }, [el("i"), label, el("b", {}, [text])])));
  // 读数 + 细条 + 次要说明。缺测显示 "—"，不画成 0。
  function meterCell(v, opts) {
    opts = opts || {};
    const sub = opts.sub ? el("small", { class: opts.subTone || null }, [opts.sub]) : null;
    if (v == null) return el("div", { class: "pai-rank-meter none", title: opts.title || null }, [el("b", {}, [opts.text && opts.always ? opts.text : "—"]), sub]);
    return el("div", { class: "pai-rank-meter" + (opts.cls ? " " + opts.cls : ""), title: opts.title || null, style: opts.color ? `--m:${opts.color}` : null }, [
      el("b", {}, [opts.text || pct1(v)]),
      el("span", { class: "meter" }, [el("i", { style: `width:${Math.max(0, Math.min(100, v))}%` })]),
      sub,
    ]);
  }
  // 指标细条统一用强调色；只有“计算偏低”用琥珀色，与行内标签呼应。
  const computeCell = (mean, measured, effective, total) => meterCell(mean, {
    color: mean != null && mean < RANK_IDLE ? "var(--held)" : null, text: pct(mean),
    sub: total ? t(`指标覆盖 ${share((measured || 0) / total * 100)}`, `${share((measured || 0) / total * 100)} measured`) : null,
    title: total ? t(`指标覆盖 ${rankNumber(measured)} / ${rankNumber(total)} GPU·小时；有效 GPU·小时按单卡计算利用率加权`,
      `Metrics cover ${rankNumber(measured)} / ${rankNumber(total)} GPU-hours; effective GPU-hours are weighted by compute`) : null });
  // 没有任务历史时顺序没有意义，名次显示为 “—”。
  const rankBadge = (rank, live) => el("span", { class: "pai-rank-no" + (rank != null && rank <= 3 && live ? " top" : "") }, [rank == null ? "—" : String(rank)]);
  const rankHead = (cols) => el("thead", {}, [el("tr", {}, cols.map(([label, cls, title]) =>
    el("th", { class: cls, scope: "col", title: title || null }, [label])))]);
  const rankTd = (cols) => (i, child) => el("td", { class: cols[i][1], "data-label": cols[i][0] }, [child]);

  // Native disclosures work with touch and keyboard; keep the user's choice across refreshes.
  function rowDetails(row, dimension, children = []) {
    const key = `${dimension}:${row.quota_id ?? row.user_id}`;
    const name = dimension === "feature" ? row.quota_name : row.username;
    const info = [
      [t("指标覆盖 / 占用 GPU·小时", "Measured / occupied GPU-hours"), `${rankNumber(row.measured_gpu_hours)} / ${rankNumber(row.gpu_hours)}`],
      [t("有效计算 GPU·小时", "Effective GPU-hours"), row.measured_gpu_hours ? rankNumber(row.effective_gpu_hours) : "—"],
    ];
    if (dimension === "feature") info.push(
      [t("配额用量 / 容量 GPU·小时", "Quota used / capacity GPU-hours"), `${rankNumber(row.used_gpu_hours)} / ${rankNumber(row.capacity_gpu_hours)}`],
      [t("配额观测时长 / 覆盖率", "Quota observation hours / coverage"), `${rankNumber(row.observed_quota_hours)} h / ${share(row.quota_coverage_pct)}`]);
    else info.push([t("CPU 核·小时", "CPU core-hours"), rankNumber(row.cpu_core_hours)],
      [t("内存 GiB·小时", "RAM GiB-hours"), rankNumber(row.mem_gib_hours)]);
    if (dimension === "feature" && row.expected_quota_hours != null) info.push(
      [t("应观测时长 / 已排除不存在时长", "Expected hours / excluded absence"), `${rankNumber(row.expected_quota_hours)} h / ${rankNumber(row.absent_quota_hours)} h`]);
    return el("details", { class: "pai-rank-row-details", open: rankState.rowDetails.has(key) ? "" : null,
      ontoggle: e => { if (e.target.isConnected && !window.LiveDOM?.draft(e.target)) e.target.open ? rankState.rowDetails.add(key) : rankState.rowDetails.delete(key); } }, [
      el("summary", { "aria-label": `${name || ""} · ${t("用量详情", "Usage details")}`,
        onclick: e => { e.currentTarget.parentElement.open ? rankState.rowDetails.delete(key) : rankState.rowDetails.add(key); } }, [t("用量详情", "Usage details")]),
      el("div", { class: "pai-rank-detail-body" }, [...children, metaList(info)]),
    ]);
  }

  // 只标两类值得周报关注的情况；阈值写在提示里，不替代原始数字。
  function rankFlags(r, quota) {
    const flags = [];
    if (quota && !r.is_root && r.occupancy_pct != null && r.occupancy_pct >= RANK_FULL) flags.push(el("span", { class: "pai-rank-flag full",
      title: t(`窗口配额占用率 ≥ ${RANK_FULL}%：配额基本用满，排队或闲时任务可能增多`, `Quota occupancy ≥ ${RANK_FULL}%: the quota is nearly saturated`) }, [t("接近满额", "Near full")]));
    if (r.gpu_hours > 0 && r.measured_gpu_hours > 0 && r.hardware_efficiency_pct != null && r.hardware_efficiency_pct < RANK_IDLE) flags.push(el("span", { class: "pai-rank-flag low",
      title: t(`占用期间计算效率 < ${RANK_IDLE}%：占着 GPU 但计算很少`, `Compute while occupied < ${RANK_IDLE}%: GPUs held with little compute`) }, [t("计算偏低", "Low compute")]));
    return flags;
  }

  const UNRESOLVED = { no_feature_role: ["无 Feature 角色", "no feature role"], multiple_features: ["匹配多个 Feature", "multiple features"],
    membership_unavailable: ["成员数据不可用", "membership unavailable"] };

  // 排名 Feature 与根配额同表两组：列宽对齐，根配额单独成组、不给名次。
  function featureTable(data) {
    const rows = data.features || [];
    const root = data.root_quota;
    const rootName = root?.quota_name || "training";
    // 成员角色不可用时没有执行归属：显示 “—” 而不是 0，避免被读成真实结果。
    const attrOk = !!data.feature_attribution?.fresh;
    const paused = t("成员角色不可用，暂未执行归属", "Member roles unavailable; attribution not run");
    const sum = data.totals?.gpu_hours || 0;
    const max = Math.max(0, ...[...rows, root].map((r) => r?.gpu_hours || 0)) || 1;
    const cols = [["#", "c-rank"], ["Feature", "c-name"],
      [t("占用 GPU·小时", "Occupied GPU-hours"), "c-usage", t(`调度卡数 × 运行时长。实色为直接提交，描边浅色为从 ${rootName} 归入的部分，下方紫色细条为其中借用；百分比为占全局合计`,
        `Scheduled GPUs × running time. Solid is direct submissions, outlined is attributed from ${rootName}, the purple strip below is the borrowed subset; % is the share of the global total`)],
      [t("配额记账占用率", "Quota-reported utilization"), "c-metric", t("窗口内已观测配额用量 ÷ 同期配额容量（GPU·小时），API 记账可能不含池内借用", "Observed quota usage ÷ capacity over the window (GPU-hours); API counters may exclude pool borrowing")],
      [t("占用期间计算效率", "Compute while occupied"), "c-metric c-compute", t("按已观测 GPU 时间加权的计算利用率，缺测不计零", "Compute utilization weighted by measured GPU time; missing metrics are not zero")],
      [t("当前用量 / 配额", "Current used / quota"), "c-metric", t("最新配额快照（卡），与所选时间窗无关", "Latest quota snapshot (GPUs), independent of the window")],
      [t("任务", "Jobs"), "c-jobs num"]];
    const td = rankTd(cols);
    const row = (r) => {
      const idle = r.oversold_gpu_hours || 0, cap = r.current_capacity_gpu;
      const inSnapshot = cap != null || r.current_used_gpu != null;
      // 各行覆盖率通常与资源池相同，只在明显不同的行单独提示。
      const ownCoverage = r.quota_coverage_pct != null && r.quota_coverage_pct < 99 &&
        (!root || Math.abs(r.quota_coverage_pct - (root.quota_coverage_pct || 0)) > 1);
      const coverageDetail = r.expected_quota_hours == null ? "" : t(
        `；应观测 ${rankNumber(r.expected_quota_hours)} 小时，已排除配额不存在的 ${rankNumber(r.absent_quota_hours)} 小时；采集失败仍计缺测`,
        `; ${nouns(rankNumber(r.expected_quota_hours), "expected hour")}, excluding ${nouns(rankNumber(r.absent_quota_hours), "hour")} of known absence; collection failures remain missing`);
      const occTitle = t(`已观测用量 ${rankNumber(r.used_gpu_hours)} / 容量 ${rankNumber(r.capacity_gpu_hours)} GPU·小时；观测 ${rankNumber(r.observed_quota_hours)} 小时，覆盖 ${share(r.quota_coverage_pct)}`,
        `Observed used ${rankNumber(r.used_gpu_hours)} / capacity ${rankNumber(r.capacity_gpu_hours)} GPU-hours; ${nouns(rankNumber(r.observed_quota_hours), "hour")} observed, ${share(r.quota_coverage_pct)} coverage`) + coverageDetail;
      const occSub = r.is_root ? t("资源池整体，含子配额", "Whole pool, incl. children")
        : r.expected_quota_hours === 0 ? t("该窗口内配额不存在", "Quota absent throughout this window")
        : ownCoverage ? (r.quota_coverage_pct > 0 ? t(`仅覆盖 ${share(r.quota_coverage_pct)}`, `Only ${share(r.quota_coverage_pct)} covered`) : t("该窗口无配额历史", "No quota history in this window"))
        : null;
      const now = !inSnapshot ? meterCell(null, { sub: t("不在当前配额列表", "Not in current quotas") })
        : meterCell(r.current_occupancy_pct, { text: `${gpus(r.current_used_gpu)} / ${gpus(cap)}`, always: true, cls: data.quota_fresh ? null : "stale",
          sub: data.quota_fresh ? null : t("快照陈旧", "Stale snapshot"),
          subTone: data.quota_fresh ? null : "warn",
          title: t(`最新快照；资源上已分配 ${rankNumber(r.current_allocated_gpu)} 卡，其中祖先配额任务占用 ${rankNumber(r.current_ancestor_allocated_gpu)} 卡。这不是闲时借用来源信息，也不是本 feature 的任务用量。`,
            `Latest snapshot; ${nouns(rankNumber(r.current_allocated_gpu), "GPU")} allocated, including ${rankNumber(r.current_ancestor_allocated_gpu)} used by ancestors. This is neither idle-time donor information nor feature task usage.`) });
      const direct = r.direct_gpu_hours ?? r.gpu_hours, via = r.root_attributed_gpu_hours || 0;
      let parts, extra = [];
      if (r.is_root) {
        const lost = r.unattributed_gpu_hours ?? Math.max(0, (r.gpu_hours || 0) - via);
        const reasons = Object.entries(data.feature_attribution?.unresolved_root_gpu_hours || {}).filter(([, v]) => v > 0);
        parts = [{ v: via, cls: "via", title: t(`已归入 Feature ${hrs(via)} GPU·h（同时计入上方对应行）`, `${hrs(via)} GPU-h attributed to features (also counted in their rows)`) },
          { v: lost, cls: "unattr", title: t(`未归属 ${hrs(lost)} GPU·h`, `${hrs(lost)} GPU-h unattributed`) }];
        const [viaText, lostText] = splitHrs(r.gpu_hours, [via, lost]);
        if (r.gpu_hours != null) extra.push(sourceLine([["via", t("已归入 Feature", "To features"), attrOk ? viaText : "—", attrOk ? null : paused],
          ["unattr", t("未归属", "Unattributed"), lostText]]));
        const why = splitHrs(lost, reasons.map(([, v]) => v));
        if (reasons.length) extra.push(el("small", { class: "pai-rank-why" }, [t("未归属原因：", "Why unattributed: ") +
          reasons.map(([k], i) => `${UNRESOLVED[k] ? t(...UNRESOLVED[k]) : k} ${why[i]}`).join(" · ")]));
      } else {
        parts = [{ v: direct, title: t(`直接提交 ${hrs(direct)} GPU·h`, `${hrs(direct)} GPU-h submitted directly`) },
          { v: via, cls: "via", title: t(`从 ${rootName} 归入 ${hrs(via)} GPU·h`, `${hrs(via)} GPU-h attributed from ${rootName}`) }];
        const [viaText, directText] = splitHrs(r.gpu_hours, [via, direct]);
        if (r.gpu_hours != null) extra.push(sourceLine([["direct", t("直接提交", "Direct"), directText],
          ["via", t(`从 ${rootName} 归入`, `From ${rootName}`), attrOk ? viaText : "—", attrOk ? null : paused]]));
      }
      const detail = rowDetails(r, "feature", extra);
      detail.querySelector("summary").hidden = true;
      const detailId = `feature-detail-${encodeURIComponent(r.quota_id)}`;
      detail.id = detailId;
      const toggle = el("button", { type: "button", class: "pai-feature-toggle",
        "aria-label": `${r.quota_name} · ${t("展开详情", "Toggle details")}`,
        "aria-controls": detailId, "aria-expanded": String(detail.open),
        onclick: () => {
          const current = UI.live(detail);
          current.open = !current.open;
          UI.live(toggle).setAttribute("aria-expanded", String(current.open));
          const key = `feature:${r.quota_id}`;
          current.open ? rankState.rowDetails.add(key) : rankState.rowDetails.delete(key);
        } }, [el("span", { "aria-hidden": "true" }, ["▸"])]);
      return el("tr", { "data-refresh-key": r.quota_id, class: ["pai-feature-row", r.is_root ? "root" : "", r.gpu_hours ? "" : "zero"].join(" ").trim(),
        onclick: e => {
          if (e.target.closest("button, a, input, select, textarea, summary, .pai-rank-detail-body") || window.getSelection()?.toString()) return;
          UI.live(toggle).click();
        } }, [
        td(0, r.is_root ? null : rankBadge(r.rank, r.gpu_hours > 0 && attrOk)),
        td(1, el("div", { class: "pai-rank-name" }, [toggle, el("div", {}, [
          el("b", { title: r.quota_name }, [r.quota_name]),
          r.is_root ? el("small", {}, [t("根配额 · 仅直接提交", "Root quota · direct submissions")])
            : !inSnapshot ? el("small", {}, [t("历史配额，已不在当前列表", "Historical quota, no longer listed")]) : null]),
          ...rankFlags(r, true)])),
        td(2, usageCell(r.gpu_hours, idle, parts, max, sum, { strip: idle, extra: [
          r.is_root ? el("small", { class: "pai-rank-unattributed" }, [t(`未归属 ${hrs(r.unattributed_gpu_hours)} GPU·h`, `${hrs(r.unattributed_gpu_hours)} GPU-h unattributed`)]) : null,
          detail,
        ].filter(Boolean) })),
        td(3, meterCell(r.occupancy_pct, { title: occTitle, sub: occSub, subTone: ownCoverage && r.quota_coverage_pct < 50 ? "warn" : null })),
        td(4, computeCell(r.hardware_efficiency_pct, r.measured_gpu_hours, r.effective_gpu_hours, r.gpu_hours)),
        td(5, now),
        td(6, r.workloads == null ? "—" : String(r.workloads)),
      ]);
    };
    return el("table", { class: "pai-rank-table feature" }, [rankHead(cols),
      el("tbody", { class: "ranked" }, rows.map(row)),
      root ? el("tbody", { class: "unranked" }, [
        el("tr", { class: "group" }, [el("th", { colspan: String(cols.length), scope: "rowgroup" }, [
          el("span", { class: "pai-rank-chip" }, [t("根配额 · 不参与排名", "Root quota · unranked")]),
          el("span", {}, [t("部分用量已计入上方 Feature", "Some usage is also counted in the features above")])])]),
        row(root)]) : null]);
  }

  function userTable(data, colorOf, rows) {
    const all = data.users || [];
    const sum = all.reduce((a, u) => a + (u.gpu_hours || 0), 0);
    const max = Math.max(0, ...all.map((u) => u.gpu_hours || 0)) || 1;
    const cols = [["#", "c-rank"], [t("用户", "User"), "c-name"],
      [t("占用 GPU·小时", "Occupied GPU-hours"), "c-usage", t("调度卡数 × 运行时长。彩色分段按原始提交 Quota，斜纹为池内借用；百分比为占本窗口合计", "Scheduled GPUs × running time, split by submission Quota; hatched is borrowing within the owned pool; % is the share of the window total")],
      [t("占用期间计算效率", "Compute while occupied"), "c-metric c-compute", t("按已观测 GPU 时间加权的计算利用率，缺测不计零", "Compute utilization weighted by measured GPU time; missing metrics are not zero")],
      [t("显存", "GPU memory"), "c-metric"],
      ["CPU", "c-metric", t("CPU 利用率（占 Pod limit）；下方为申请核数 × 时长", "CPU utilization of the Pod limit; below: requested cores × time")],
      [t("内存", "RAM"), "c-metric", t("内存利用率（占 Pod limit）；下方为申请量 × 时长", "RAM utilization of the Pod limit; below: requested GiB × time")],
      [t("任务", "Jobs"), "c-jobs num"]];
    const td = rankTd(cols);
    return el("table", { class: "pai-rank-table user" }, [rankHead(cols), el("tbody", {}, rows.map((u, i) => {
      // 接口按 (用户, 配额) 分组，每个配额只出现一次。
      const tags = (u.quotas || []).filter((q) => q.gpu_hours > 0 || q.oversold_gpu_hours > 0).sort((a, b) => b.gpu_hours - a.gpu_hours);
      const parts = tags.map((q) => ({ v: q.gpu_hours, color: colorOf(q.quota_id), title: `${q.quota_name} · ${hrs(q.gpu_hours)} GPU·h` }));
      parts.push({ v: u.oversold_gpu_hours, idle: true, title: t(`闲时资源 ${hrs(u.oversold_gpu_hours)} GPU·h`, `Idle-time ${hrs(u.oversold_gpu_hours)} GPU-h`) });
      return el("tr", { "data-refresh-key": u.user_id, class: u.gpu_hours ? null : "zero" }, [
        td(0, rankBadge(i + 1, u.gpu_hours > 0)),
        td(1, el("div", { class: "pai-rank-name" }, [el("div", {}, [
          link(u.username, href("user", u.user_id)),
          tags.length ? el("span", { class: "pai-rank-tags" }, [...tags.slice(0, 3).map((q) => el("span", { title: q.quota_name }, [
            el("i", { style: `--c:${colorOf(q.quota_id)}` }), q.quota_name])), tags.length > 3 ? el("span", {}, ["+" + (tags.length - 3)]) : null]) : null]), ...rankFlags(u, false)])),
        td(2, usageCell(u.gpu_hours, u.oversold_gpu_hours || 0, parts, max, sum, { extra: [rowDetails(u, "user")] })),
        td(3, computeCell(u.hardware_efficiency_pct, u.measured_gpu_hours, u.effective_gpu_hours, u.gpu_hours)),
        td(4, meterCell(u.gpu_memory_mean, { text: pct(u.gpu_memory_mean) })),
        td(5, meterCell(u.cpu_util_mean, { text: pct(u.cpu_util_mean) })),
        td(6, meterCell(u.ram_util_mean, { text: pct(u.ram_util_mean) })),
        td(7, String(u.workloads ?? "—")),
      ]);
    }))]);
  }

  // 本窗口汇总：两种维度共用。资源池口径取根配额（容量含全部子配额）。
  function rankSummary(data) {
    const fs = data.features || [];
    const root = data.root_quota;
    const cluster = data.cluster || {};
    const current = data.current_pool || {};
    const known = data.totals?.gpu_hours != null;
    const add = (k) => data.totals?.[k] || 0;
    const total = known ? add("gpu_hours") : null, idle = add("oversold_gpu_hours");
    const measured = add("measured_gpu_hours"), effective = add("effective_gpu_hours");
    const users = (data.users || []).filter((u) => u.gpu_hours > 0).length;
    const stat = (label, value, subs, extra, cls) => el("div", { class: "pai-rank-stat" + (cls ? " " + cls : "") }, [
      el("span", {}, [label]), el("b", {}, [value]), extra || null, ...subs.filter(Boolean)]);
    const small = (text, tone) => el("small", { class: tone || null }, [text]);
    const meter = (v) => v == null ? null : el("span", { class: "meter" }, [el("i", { style: `width:${Math.max(0, Math.min(100, v))}%` })]);
    const cover = root ? root.quota_coverage_pct : null;
    return el("div", { class: "pai-rank-stats" }, [
      stat(t("占用 GPU·小时合计", "Total occupied GPU-hours"), hrs(total), [total == null ? small(t("该窗口无任务历史", "No task history in this window"))
        : small(t(`其中借用 ${hrs(idle)}`, `${hrs(idle)} borrowed`))],
        total ? usageBar([{ v: total - idle, color: "var(--accent)" }, { v: idle, idle: true }], total) : null, "total"),
      stat(t("全池计算均值（估算）", "Pool compute (est.)"), pct1(cluster.task_utilization_estimate_pct), [
        small(t(`窗口 GPU 占用率 ${pct1(cluster.task_occupancy_pct)}`, `Window occupancy ${pct1(cluster.task_occupancy_pct)}`)),
        small(t(`时间覆盖 ${share(cluster.task_estimate_coverage_pct)}`, `${share(cluster.task_estimate_coverage_pct)} coverage`)),
        cover != null && cover < 95 ? small(t(`配额覆盖不足 ${share(cover)}`, `${share(cover)} quota coverage`), "warn") : null], meter(cluster.task_utilization_estimate_pct)),
      stat(t("占用期间计算效率", "Compute while occupied"), measured ? pct1(effective / measured * 100) : "—", [
        small(t(`指标覆盖 ${total ? share(measured / total * 100) : "—"}`, `${total ? share(measured / total * 100) : "—"} measured`))]),
      stat(t("当前池占用（任务）", "Current pool occupancy (tasks)"), current.capacity_gpu != null ? `${gpus(current.occupied_gpu)} / ${gpus(current.capacity_gpu)}` : "—", [
        current.fresh ? small(t(`其中借用 ${gpus(current.borrowed_gpu)}`, `${gpus(current.borrowed_gpu)} borrowed`))
          : small(t("快照陈旧或采集失败", "Snapshot stale or failed"), "warn")], meter(current.occupancy_pct), current.fresh ? null : "stale"),
      rankState.dimension === "user"
        ? stat(t("活跃用户", "Active users"), known ? String(users) : "—", [
          known ? small(`${plural(fs.filter((f) => f.gpu_hours > 0).length, "个活跃 Feature", "active feature")} · ${plural(add("workloads"), "个任务", "job")}`) : null])
        : stat(t("活跃 Feature", "Active features"), known ? String(fs.filter((f) => !f.is_root && f.gpu_hours > 0).length) : "—", [
          known ? small(`${plural(users, "位用户", "user")} · ${plural(add("workloads"), "个任务", "job")}`) : null]),
    ]);
  }

  function rankNotices(data) {
    const root = data.root_quota;
    const out = [];
    if (data.first_hour == null || data.first_hour >= data.until) out.push(["warn", t("该窗口尚无任务观测历史，任务用量显示为“—”，不代表零使用。", "No task history was observed in this window; usage shows “—”, not zero.")]);
    if (rankState.dimension === "feature" && root && !root.quota_coverage_pct) out.push(["", t("该窗口没有配额历史，配额占用率未知。", "No quota history in this window; occupancy is unknown.")]);
    if (!data.quota_fresh) out.push(["warn", t("当前配额快照陈旧或采集失败，“当前”数值仅供参考。", "The current quota snapshot is stale or failed; current values are for reference only.")]);
    if (data.truncated) out.push(["warn", t("结果达到上限，表格与导出只含已返回的数据。", "Results are truncated; the table and export contain only returned rows.")]);
    const nodes = out.map(([tone, text]) => note(text, "pai-note " + tone));
    if (rankState.dimension === "feature" && data.root_quota && !data.feature_attribution?.fresh) {
      const a = data.feature_attribution || {};
      const reason = a.state === "stale" ? t("成员归属已过期", "Member attribution is stale")
        : a.state === "error" ? t("成员归属读取失败", "Member attribution could not be read") : t("成员归属尚未就绪", "Member attribution is not ready");
      nodes.push(el("div", { class: "pai-note pai-rank-warning warn", role: "status" }, [
        el("span", {}, [reason + t("，排行暂仅含直接提交。", "; ranking temporarily includes direct submissions only.")]),
        el("button", { type: "button", class: "pai-rank-detail-link", onclick: () => {
          const detail = document.querySelector(".pai-rank-method");
          if (detail) { rankState.methodOpen = true; detail.open = true; detail.querySelector("summary").focus(); }
        } }, [t("查看详情", "Details")]),
      ]));
    }
    return nodes.length ? el("div", { class: "pai-rank-notices" }, nodes) : null;
  }

  // Full attribution context belongs inside the reporting disclosure; failures also get a visible short notice.
  function attributionNote(data) {
    const a = data.feature_attribution || {};
    const name = data.root_quota?.quota_name || "training";
    const when = a.fetched_at ? minuteClock(a.fetched_at, data.timezone) : null;
    const lead = a.fresh ? t(`Feature 用量 = 直接提交 + 从 ${name} 归入。`, `Feature usage = direct + attributed from ${name}.`)
      : a.state === "stale" ? t(`成员角色快照陈旧，${name} 任务暂不归入 Feature。`, `Member roles are stale; ${name} tasks are not attributed to features.`)
      : a.state === "error" ? t(`成员角色读取失败，${name} 任务暂不归入 Feature。`, `Member roles could not be read; ${name} tasks are not attributed to features.`)
      : t(`暂无成员角色数据，${name} 任务暂不归入 Feature。`, `No member role data yet; ${name} tasks are not attributed to features.`);
    const body = a.fresh
      ? t(`提交到 ${name} 的任务，只在提交者当前工作空间角色唯一匹配一个 Feature 时计入；无匹配或匹配多个时保留为未归属，不均分。`,
        `A task submitted to ${name} counts toward a feature only when the submitter's current workspace roles uniquely match one feature; otherwise it stays unattributed and is never split.`)
      : t(`Feature 目前只含直接提交，${name} 用量全部保留为未归属；数据恢复后按当前角色重新计算。`,
        `Features currently show direct submissions only, and all ${name} usage stays unattributed. It is recalculated with current roles once data recovers.`);
    const meta = [
      el("span", { class: "key" }, [t("历史窗口同样按当前角色重算，不代表任务运行时的角色", "Past windows are recalculated with current roles, not the roles at run time")]),
      el("span", {}, [t(`${name} 行与 Feature 有重叠，请勿相加`, `The ${name} row overlaps the features; do not add them up`)]),
      el("span", { class: "mono", title: a.error ? t(`错误：${a.error}`, `Error: ${a.error}`) : null }, [
        when ? t(`成员归属更新时间 ${when}（${reportZone(data)}）`, `Member attribution updated ${when} (${reportZone(data)})`) : t("成员归属尚未成功更新", "Member attribution has not been updated successfully")]),
    ];
    return el("div", { class: "pai-note pai-rank-attr " + (a.fresh ? "info" : "warn") }, [
      el("p", {}, [el("b", {}, [lead]), " ", body]), el("div", { class: "pai-rank-attr-meta" }, meta)]);
  }

  function rankMethod(dimension, data) {
    const items = dimension === "feature" ? [
      t("直接提交子 Quota 的任务归属该 Feature；提交根 Quota 的任务，通过 RAM UserId 对应的当前工作空间自定义角色和配额 allowedRoles，唯一匹配后额外归入 Feature。无匹配、多 Feature 或身份数据失效时保留未归属，不均分、不重复分配。", "Child submissions belong to that feature. Root submissions also count toward the unique feature matched by RAM UserId, current workspace custom roles and quota allowedRoles. Missing, ambiguous or stale membership stays unattributed."),
      t("根配额单列且不参与排名，其任务小时仍为直接提交量；与 Feature 归属用量重叠。全局合计每个任务只计一次。历史按当前角色重算，不代表任务运行时的历史角色。父子配额容量不可相加。", "The root is unranked and retains direct task hours, overlapping feature attribution. Global totals count each task once. History uses current roles, not historical membership. Parent/child capacities must not be added."),
      t("GPU·小时 = 调度卡数 × 采集器观测到的运行时长（每轮约 2 分钟，长间隔最多计两倍降级周期，失败快照不累加）。借用作为总占用的子集，计入团队和个人 GPU 时间；提交 Quota 的原有计数可能不包含它。", "Occupied GPU-hours = scheduled GPUs × observed running time (≈2-min rounds, long gaps capped, failed snapshots add nothing). Borrowing is part of occupied GPU time, not extra pool capacity; submission-quota counters may exclude it."),
      t("配额占用率 = 已观测配额用量 GPU·小时 ÷ 同期配额容量 GPU·小时，API 记账可能不含池内借用；配额变更按观测时长加权。根配额的用量含全部子配额，而它的任务小时只含直接提交。", "Quota occupancy = observed used GPU-hours ÷ capacity GPU-hours over the same intervals, API counters may exclude pool borrowing; changes are time-weighted. Root usage includes children, root task hours only direct submissions."),
      t("配额历史从启用该统计起积累，任务 GPU·小时沿用已有历史，两者覆盖区间可能不同。", "Quota history starts when this report was enabled; task-hour history can be longer."),
      t("计算效率 = 有效计算 GPU 时间 ÷ 有指标的占用 GPU 时间；每卡分钟样本最多代表 60 秒，缺测不外推为整小时。“当前用量 / 配额”是最新快照。", "Compute efficiency = effective GPU time / measured occupied GPU time; each per-card minute sample represents at most 60 seconds, never a whole missing hour. “Current used / quota” is the latest snapshot."),
      t("页面数值按显示精度四舍五入，同一行内的拆分已对齐合计；跨行相加可能有少量尾差，精确值见 CSV。", "Figures are rounded for display. Splits within a row add up to its total; sums across rows may be off slightly. The CSV keeps exact values."),
    ] : [
      t("归属为任务提交者（RAM Owner），不代表共享容器内的逐进程使用人。", "Attribution is the submitter (RAM owner), not processes inside shared containers."),
      t("GPU·小时 = 调度卡数 × 采集器观测到的运行时长；用户用量条保留原始提交 Quota 分段，斜纹为闲时借用（自有资源）。", "Occupied GPU-hours = scheduled GPUs × observed running time; user bars retain submission Quota segments, hatched is borrowing within the owned pool."),
      t("有效 GPU·小时按单卡计算利用率加权；CPU、内存为申请量 × 时长，利用率为占 Pod limit 的百分比。缺测不计零。", "Effective GPU-hours are compute-weighted; CPU and RAM are requested amounts × time, utilization is relative to the Pod limit. Missing metrics are unknown."),
    ];
    items.push(t("全池计算均值（估算）和窗口 GPU 占用率分别用监控工作空间任务的有效计算卡时、占用卡时除以同期物理池容量卡时。借用只计一次。仅统计任务和单卡指标完整、数量不超过物理容量的观测段，同时显示时间覆盖率。普通与闲时 Pod 映射未确认时，不能将对应物理卡判为空闲。计算利用率不代表 FLOPS 或训练吞吐效率。",
      "Pool compute and window occupancy divide effective and occupied GPU-hours, respectively, by physical capacity GPU-hours over the same valid intervals. Borrowing is included once. Only complete, capacity-consistent observations contribute. Time coverage is shown separately. GPUs cannot be declared idle until regular and borrowed Pod mappings are confirmed. GPU utilization does not measure FLOPS or training throughput efficiency."));
    items.push(t(`每周起点：${weekRule(data)}。历史按 UTC 小时汇总，保留 32 天；周界未对齐 UTC 整点时，边界小时按重叠时长估算。CSV 包含时区、周界、分母和覆盖率。`,
      `Weeks start ${weekRule(data)}. History uses UTC-hour buckets, kept for 32 days; partial boundary hours are estimated by overlap. CSV includes timezone, week rule, denominators and coverage.`));
    return el("details", { class: "pai-rank-method", open: rankState.methodOpen ? "" : null,
      ontoggle: (e) => { if (e.target.isConnected && !window.LiveDOM?.draft(e.target)) rankState.methodOpen = e.target.open; } }, [
      el("summary", { onclick: e => { rankState.methodOpen = !e.currentTarget.parentElement.open; } }, [t("统计说明与数据详情", "How it is computed · data details")]),
      dimension === "feature" && data.root_quota ? attributionNote(data) : null,
      el("div", { class: "pai-rank-report-data" }, [metaList([
        [t("报表生成时间", "Report generated"), `${minuteClock(data.generated_at, data.timezone)} (${reportZone(data)})`],
        [t("集群观测时长", "Pool observation hours"), `${rankNumber(data.cluster?.task_estimate_hours)} h`],
        [t("配额观测时长 / 覆盖率", "Quota observation hours / coverage"), `${rankNumber(data.root_quota?.observed_quota_hours)} h / ${share(data.root_quota?.quota_coverage_pct)}`],
        [t("指标覆盖 / 占用 GPU·小时", "Measured / occupied GPU-hours"), `${rankNumber(data.totals?.measured_gpu_hours)} / ${rankNumber(data.totals?.gpu_hours)}`],
        [t("有效计算 GPU·小时", "Effective GPU-hours"), data.totals?.measured_gpu_hours ? rankNumber(data.totals.effective_gpu_hours) : "—"],
      ])]),
      el("ul", {}, items.map((x) => el("li", {}, [x]))),
      el("div", { class: "pai-docs" }, [doc("quota", t("资源配额", "Resource quotas")), doc("idle")]),
    ]);
  }

  function rankLegend(data, colorOf) {
    const items = [];
    if (rankState.dimension === "user") {
      const seen = new Map();
      (data.users || []).forEach((u) => (u.quotas || []).forEach((q) => { if (q.gpu_hours > 0 && !seen.has(q.quota_id)) seen.set(q.quota_id, q.quota_name); }));
      [...seen].sort((a, b) => String(a[1]).localeCompare(String(b[1]))).forEach(([id, name]) => items.push(el("span", { class: "feature" }, [el("i", { style: `--c:${colorOf(id)}` }), name])));
      items.push(el("span", { title: OVERSOLD_TIP() }, [el("i", { class: "idle" }), t("其中借用", "Borrowed subset")]));
    } else {
      const name = data.root_quota?.quota_name || "training";
      items.push(el("span", {}, [el("i", {}), t("直接提交", "Direct")]),
        el("span", {}, [el("i", { class: "via" }), t(`从 ${name} 归入`, `Attributed from ${name}`)]),
        el("span", {}, [el("i", { class: "unattr" }), t("未归属", "Unattributed")]),
        el("span", { title: OVERSOLD_TIP() }, [el("i", { class: "strip" }), t("其中借用", "Borrowed subset")]));
    }
    const provisional = rankState.dimension === "feature" && data.root_quota && !data.feature_attribution?.fresh;
    items.push(provisional ? el("span", { class: "sort warn", title: t("成员角色不可用，排序暂不含根配额归属", "Member roles unavailable; the order excludes root attribution") },
      [t("临时排序：仅按直接提交 GPU·小时", "Provisional order: direct GPU-hours only")])
      : el("span", { class: "sort" }, [t("按 GPU·小时降序", "Sorted by GPU-hours")]));
    return el("div", { class: "pai-rank-legend" }, items);
  }

  function rankContent(data, failed, redraw) {
    const dim = rankState.dimension, w = data?.window || rankState.window;
    const rolling = !["week", "last_week"].includes(w);
    const segButton = (key, label, pressed, onclick, attr) => el("button", { type: "button", class: pressed ? "active" : null,
      "aria-pressed": String(pressed), [attr]: key, onclick }, [label]);
    const setWindow = (key) => { if (key && key !== rankState.window) { rankState.window = key; rankState.expanded = false; GM.render({ soft: true }); } };
    const controls = el("div", { class: "pai-tools pai-rank-controls" }, [
      el("div", { class: "pai-seg", role: "group", "aria-label": t("排行维度", "Ranking dimension") }, [["feature", "Feature"], ["user", t("用户", "User")]].map(([key, label]) =>
        segButton(key, label, dim === key, () => {
          if (rankState.dimension === key) return;
          rankState.dimension = key; rankState.expanded = false; redraw();
          document.querySelector(`.pai-rank [data-dim="${key}"]`)?.focus();
        }, "data-dim"))),
      el("div", { class: "pai-seg period", role: "group", "aria-label": t("统计周期", "Reporting period") }, [
        segButton("week", t("本周", "This week"), w === "week", () => setWindow("week"), "data-win"),
        segButton("last_week", t("上周", "Last week"), w === "last_week", () => setWindow("last_week"), "data-win"),
        el("select", { class: "pai-rank-roll" + (rolling ? " active" : ""), "aria-label": t("滚动时间窗", "Rolling window"),
          onchange: (e) => setWindow(e.target.value) }, [
          el("option", { value: "", selected: rolling ? null : "selected", disabled: "disabled" }, [t("滚动窗口", "Rolling")]),
          ...GM.state.meta.windows.map((k) => el("option", { value: k, selected: w === k ? "selected" : null }, [t(`近 ${k}`, `Last ${k}`)]))]),
      ]),
      data ? el("button", { type: "button", class: "pai-rank-export", onclick: () => exportRanking(data, rankState.dimension),
        title: t("导出当前维度与时间窗的 CSV（含分母与覆盖率）", "Export this view as CSV, with denominators and coverage") },
        [el("span", { "aria-hidden": "true" }, ["↓"]), t("导出 CSV", "Export CSV")]) : null,
    ]);
    const range = data ? el("div", { class: "pai-rank-range" }, [
      el("span", { class: "mono" }, [`${minuteClock(data.since, data.timezone)} → ${minuteClock(data.until, data.timezone)}`]),
      el("span", {}, [reportZone(data) + " · " + span(data.until - data.since) + (w === "week" ? t(" · 进行中", " · in progress") : "")]),
    ]) : el("div", { class: "pai-rank-range" }, [t("读取中…", "Loading…")]);
    const head = el("div", { class: "pai-panel-head pai-rank-head" }, [
      el("div", { class: "pai-rank-heading" }, [el("div", { class: "pai-rank-title" }, [
        el("h3", {}, [dim === "feature" ? t("Feature 排行", "Feature ranking") : t("用户排行", "User ranking")]),
        dim === "feature" && data?.root_quota && !data.feature_attribution?.fresh ? el("span", { class: "pai-rank-degraded", title: t("成员角色快照陈旧或读取失败，根配额任务暂不归入 Feature", "Member roles are stale or unavailable; root tasks are not attributed") },
          [t("归属降级", "Attribution degraded")]) : null]), range]),
      controls]);
    if (failed) return [head, note(t("排行读取失败", "Failed to load ranking"))];
    if (!data) return [head];
    const colorOf = featureColors(data);
    const rows = dim === "feature" ? data.features || [] : data.users || [];
    const body = [rankSummary(data), rankNotices(data)];
    if (!rows.length && !(dim === "feature" && data.root_quota)) body.push(el("div", { class: "pai-rank-empty" }, [t("该时间窗内还没有记录。", "No records in this window yet.")]));
    else {
      const shown = dim === "user" && !rankState.expanded ? rows.slice(0, RANK_PAGE) : rows;
      const known = dim === "feature" ? data.totals?.gpu_hours != null : rows.some((r) => r.gpu_hours != null);
      body.push(known ? rankLegend(data, colorOf) : null, el("div", { class: "pai-rank-scroll" }, [
        dim === "feature" ? featureTable(data) : userTable(data, colorOf, shown)]));
      if (shown.length < rows.length) body.push(el("button", { type: "button", class: "pai-rank-more",
        onclick: () => { rankState.expanded = true; redraw(); } }, [t(`显示全部 ${rows.length} 位用户`, `Show all ${rows.length} users`)]));
    }
    body.push(rankMethod(dim, data));
    return [head, ...body.filter(Boolean)];
  }

  async function rankingPanel(host) {
    const box = el("section", { class: "panel pai-panel pai-rank" });
    let data = null, failed = false;
    const draw = () => UI.live(box).replaceChildren(...rankContent(data, failed, draw));
    draw();
    host.appendChild(box);
    try { data = await API.paiRanking(rankState.window); } catch (e) {
      if (!host.isConnected) return;
      if (!GM.refreshFailed?.(host)) PageRecovery.show();
      failed = true; draw();
      return;
    }
    if (!host.isConnected) return;
    draw();
  }

  Object.assign(window.PaiUI, { rankingPanel, minuteClock, reportZone, hrs, share });
})();
