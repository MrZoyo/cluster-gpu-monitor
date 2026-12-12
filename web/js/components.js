// 通用渲染辅助：颜色映射、格式化、DOM、ECharts 主题。
window.UI = (function () {
  // 利用率 → 颜色（分段，一眼区分忙闲）。返回 {bg, dark} dark 表示用深色文字。
  // 热力格用实色填充，颜色就是档位；格内数字取 ink（每档都 ≥4.5:1）。
  // 空闲是一块退后的浅灰（深色下是深灰），数字用正文墨色；在用 / 偏忙 / 繁忙用深墨字，满载用白字。
  // 深色的彩色档与品牌绿 #76b900 对应，满载红压暗一档（白字对比度 4.6:1）；浅色调过明度，保证墨字可读。
  const UTIL_DARK = ["#3d4046", "#76b900", "#ef9100", "#df6500", "#d93a32"];
  // 浅色档：干净的绿、琥珀、橙、红，略降饱和；空闲档是与纸色同调的浅灰。色相顺序、阈值与深色相同，
  // 墨字对比度依次约 6.3 / 8.6 / 5.5，满载白字约 4.9，都 ≥4.5:1。
  const UTIL_LIGHT = ["#e3e1dc", "#5ea83a", "#eba21e", "#e2682c", "#cf3a30"];
  const INK_ON = ["var(--ink)", "#111315", "#111315", "#111315", "#ffffff"];
  function utilColor(v) {
    if (v == null) return { bg: null, dark: true, ink: null };       // 无数据
    const light = !!(document.body && document.body.dataset.theme === "light");
    const c = light ? UTIL_LIGHT : UTIL_DARK;
    const level = v >= 90 ? 4 : v >= 70 ? 3 : v >= 40 ? 2 : v >= 10 ? 1 : 0;  // 阈值 10/40/70/90 不变
    return { bg: c[level], dark: level !== 4 && (level !== 0 || light), ink: INK_ON[level], level };
  }
  // 热力格的内联样式：填充色 + 格内字色
  const utilStyle = (v) => { const u = utilColor(v); return u.bg ? `--util-color:${u.bg};--util-ink:${u.ink}` : ""; };
  const fmtPct = (v) => (v == null ? "—" : Math.round(v) + "%");
  // Older backends omit util_coverage. Preserve a measured zero, omit an unknown percentage.
  const utilCoverageHint = (ratio) => Number.isFinite(ratio)
    ? I18n.t("util_coverage_hint", { pct: Math.round(ratio * 1000) / 10 }) : null;
  // 读数排版："30 / 64" 的分母、"28%" 的百分号退成浅墨，主数字是版面的主角。
  // 只拆显示，不改文字内容（textContent 与原字符串一致）。
  function figure(value) {
    const text = String(value == null ? "—" : value);
    const slash = text.indexOf(" / ");
    if (slash > 0) return [text.slice(0, slash), el("span", { class: "fig-den" }, [text.slice(slash)])];
    const unit = /^(-?[\d.,]+)(%)$/.exec(text);
    if (unit) return [unit[1], el("span", { class: "fig-unit" }, [unit[2]])];
    return [text];
  }
  // "a · b · c" 拆成整段不断行的 span.hs-seg，"·"跟着前一段：放不下时按段折行，不留孤字、不用省略号截断。
  // 段与段之间是普通空格，textContent 与原字符串一致。
  const segments = (text) => String(text).split(" · ").flatMap((part, i, all) =>
    [i ? " " : null, el("span", { class: "hs-seg" }, [i < all.length - 1 ? part + " ·" : part])]).filter(Boolean);
  const fmtGB = (mib) => (mib == null ? "—" : (mib / 1024).toFixed(0) + "G");
  const clusterVar = (i) => `var(--c${i % 6})`;

  function escapeHtml(value) {
    const escaped = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => escaped[char]);
  }

  // ── 全站配色体系 ─────────────────────────────────────────────
  // 两类颜色，目标不同、策略相反：
  //  1) 身份/归属色（Palette.*）：表达"这是哪个算力域/集群/机器"。
  //     同算力域用同一色系，域内各集群按色相分散，集群内各机拉明度。
  //     用于总览集群、cluster 页、ranking——一屏内多集群共存时便于归堆。
  //  2) 区分色（Palette.seriesColors）：表达"这是第几条线"，唯一目标是最大化区分。
  //     色相尽量分散，且避开满载红(#e52020)以免与利用率语义色混淆。
  //     用于同机多卡时序等"都属同一实体、只需分开"的场景。
  // utilColor（利用率语义色）与此无关，全站不变。
  const Palette = (function () {
    // 每条色带 = 一个算力域：h0→h1 色相区间 + 基准饱和/明度 + 机内明度步长。
    // 色带跨度要够宽，否则域内多集群落在同一片色里难以区分；中点是该色带的身份色。
    // 色带按名字索引，由后端 /api/meta 的 capacity_groups[].palette 指定（inventory 可写死，
    // 不写则按域的 sort_order 轮转分配）——这里不再出现任何机构名。
    const BANDS = {
      lime:   { h0: 72,  h1: 200, s: 62, l: 47, step: 9 },   // 莱姆黄绿 → 纯绿 → 青蓝
      violet: { h0: 322, h1: 258, s: 56, l: 57, step: 11 },  // 品红 → 紫罗兰
      azure:  { h0: 188, h1: 232, s: 60, l: 52, step: 10 },  // 青 → 宝蓝
      amber:  { h0: 45,  h1: 22,  s: 68, l: 50, step: 9 },   // 琥珀金 → 赭橙（避开满载红）
      rose:   { h0: 350, h1: 315, s: 55, l: 56, step: 10 },  // 玫红 → 紫红
      teal:   { h0: 168, h1: 196, s: 52, l: 44, step: 9 },   // 松绿 → 青
      indigo: { h0: 252, h1: 224, s: 50, l: 58, step: 11 },  // 靛蓝 → 群青
      slate:  { h0: 210, h1: 240, s: 16, l: 55, step: 10 },  // 中性灰蓝（兜底/未分组）
    };
    const FALLBACK = BANDS.slate;
    // 域 key → 色带名，由 setGroups() 从后端元数据填充
    let bandOf = {};
    // 内置色带用尽后按黄金角生成新色相，保证第 9 个及以后的域也各不相同、不撞灰
    const GOLDEN = 137.508;
    const generated = {};
    function genBand(key, i) {
      if (!generated[key]) {
        const h = (18 + GOLDEN * (i + 1)) % 360;
        generated[key] = { h0: h, h1: (h + 38) % 360, s: 54, l: 52, step: 10 };
      }
      return generated[key];
    }
    const hsl = (h, s, l) => `hsl(${Math.round(h)}, ${Math.round(s)}%, ${Math.round(l)}%)`;
    const hsla = (h, s, l, a) => `hsla(${Math.round(h)}, ${Math.round(s)}%, ${Math.round(l)}%, ${a})`;
    // 浅色模式：身份色统一压暗，保证在白底上的对比（深色模式保持原亮度不变）。
    const isLight = () => !!(document.body && document.body.dataset.theme === "light");
    const L = (l) => (isLight() ? Math.max(28, l - 13) : l);

    // 域 key → 色带。优先用后端指定的色带名；没有映射时按域出现顺序生成，绝不落回灰色。
    function band(groupKey) {
      const named = bandOf[groupKey];
      if (named && BANDS[named]) return BANDS[named];
      if (groupKey == null || groupKey === "") return FALLBACK;
      const idx = Object.keys(bandOf).indexOf(groupKey);
      return genBand(groupKey, idx < 0 ? Object.keys(generated).length : idx);
    }

    // 由 app.js 在拿到 /api/meta 后调用：记录每个算力域用哪条色带
    function setGroups(groups) {
      bandOf = {};
      (groups || []).forEach((g) => { if (g && g.key) bandOf[g.key] = g.palette; });
    }

    // 集群在域内的色相：单集群取色带中点，多集群沿色带铺开
    const clusterHue = (b, ci, nC) => (nC <= 1 ? (b.h0 + b.h1) / 2 : b.h0 + (b.h1 - b.h0) * (ci / (nC - 1)));

    return {
      band,
      setGroups,
      // 算力域代表色（分组表头/eyebrow）：色带中点
      groupAccent(groupKey) {
        const b = band(groupKey);
        return hsl((b.h0 + b.h1) / 2, b.s, L(b.l));
      },
      groupTint(groupKey, a) {
        const b = band(groupKey);
        return hsla((b.h0 + b.h1) / 2, b.s, L(b.l), a == null ? 0.16 : a);
      },
      // 集群身份色（总览左边框/圆点、cluster 页）
      clusterColor(groupKey, ci, nC) {
        const b = band(groupKey);
        return hsl(clusterHue(b, ci, nC || 1), b.s, L(b.l));
      },
      // 机器色（ranking 堆叠条 / 明细表）：集群色相 + 机内明度偏移
      machineColor(groupKey, ci, nC, hi, nH) {
        const b = band(groupKey);
        const lOff = nH <= 1 ? 0 : (hi - (nH - 1) / 2) * b.step;
        return hsl(clusterHue(b, ci, nC || 1), b.s, L(b.l + lOff));
      },
      // n 条区分色：两条线时用墨灰 + 一个强调蓝；更多时用按主题调过明度的固定色表（避开满载红）。
      seriesColors(n) {
        const light = isLight();
        if (n <= 2) return (light ? ["#565c66", "#0b5cad"] : ["#a0a6ae", "#7fb2ff"]).slice(0, Math.max(1, n));
        const table = light
          ? ["#2f6fde", "#0e8f86", "#7a4fd6", "#b83280", "#9a7000", "#5b6675", "#3f8f2f", "#9a5b2e"]
          : ["#6ea8ff", "#3fc7bb", "#a78bfa", "#e77bb5", "#d6b24a", "#9aa6b5", "#7fd06b", "#d39a6a"];
        const out = [];
        for (let i = 0; i < n; i++) {
          const base = table[i % table.length];
          // 超过 8 条时从头再用一遍色表，压暗 / 提亮一档，仍可区分
          out.push(i < table.length ? base : `color-mix(in srgb, ${base} 70%, ${light ? "#000" : "#fff"})`);
        }
        return out;
      },
    };
  })();

  function cssVar(name, fallback) {
    const v = getComputedStyle(document.body).getPropertyValue(name).trim();
    return v || fallback;
  }

  // 折线图例的样例：一段 2px 横线，与曲线同形
  const LEGEND_LINE = "path://M0,0H14V2H0Z";
  const LEGEND_DASH = "path://M0,0H5V2H0ZM9,0H14V2H9Z";
  function chartTheme() {
    return {
      mono: cssVar("--mono", "monospace"),
      tooltipBg: cssVar("--tooltip-bg", "#111111"),
      tooltipBorder: cssVar("--tooltip-border", "#2f2f2f"),
      text: cssVar("--chart-text", "#a7a7a7"),
      split: cssVar("--chart-split", "#262626"),
      axis: cssVar("--chart-axis", "#5e5e5e"),
      bar: cssVar("--accent", "#76b900"),
    };
  }

  function el(tag, attrs, children) {
    const e = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === "class") e.className = attrs[k];
      else if (k === "style") e.style.cssText = attrs[k];
      else if (k.startsWith("on") && attrs[k]) {
        (e._uiEvents ||= {})[k.slice(2)] = attrs[k];
        e.addEventListener(k.slice(2), attrs[k]);
      }
      else if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    }
    (children || []).forEach((c) => {
      if (c == null) return;
      if (typeof c === "string" || typeof c === "number")
        e.appendChild(document.createTextNode(String(c)));
      else e.appendChild(c);
    });
    return e;
  }

  // 一个 GPU 状态块：深色底承载结构，利用率只用细状态条表达，避免大面积高饱和色。
  // GPU 占用状态：'idle'=无人，'held'=占着显存但 GPU 空闲（空占），'active'=在用。
  // 使用人已由后端过滤掉未占显存的进程；util<5% 视为空闲（含采样噪声）。
  function usageState(g) {
    const hasUser = (g.users || []).length > 0;
    if (!hasUser) return "idle";
    // 用近期(10min)平滑值判空占，与卡片大字一致：任务停后即算空占，训练间隙的瞬时 0 不误判。
    const util = g.util_recent != null ? g.util_recent : null;
    return (util != null && util < 5) ? "held" : "active";
  }

  function hostHealth(h) {
    if (h.status === "planned") return "planned";
    return ["online", "overloaded", "gpu_error", "offline", "unknown"].includes(h.health)
      ? h.health : (h.online ? "online" : "offline");
  }

  function lastResponseAge(h) {
    // 与后端可达性判断一致：优先心跳，旧数据回退到完整采样时间。
    const ts = h.last_heartbeat_ts || h.last_ok_ts;
    const now = Math.floor(Date.now() / 1000);
    return Number.isFinite(ts) && ts > 0 && ts <= now ? now - ts : null;
  }

  function duration(seconds) {
    const units = [[86400, "duration_days"], [3600, "duration_hours"],
      [60, "duration_minutes"], [1, "duration_seconds"]];
    const parts = [];
    for (const [size, key] of units) {
      const n = Math.floor(seconds / size);
      if (n) parts.push(I18n.t(key, {n}));
      seconds %= size;
      if (parts.length === 2) break;
    }
    return parts.join(" ") || I18n.t("duration_seconds", {n: 0});
  }

  function hostStatus(h) {
    const health = hostHealth(h);
    if (health === "offline") {
      const age = lastResponseAge(h);
      return age == null ? I18n.t("offline_duration_unknown") :
        I18n.t("offline_duration", {duration: duration(age)});
    }
    if (health === "overloaded" && h.gpu_status === "recovering") return I18n.t("gpu_recovering");
    return I18n.t({online: "online", offline: "offline", planned: "planned",
      overloaded: "gpu_overloaded", gpu_error: "gpu_error", unknown: "monitor_unknown"}[health]);
  }

  function hostStatusDetail(h) {
    const health = hostHealth(h);
    if (health === "offline" && lastResponseAge(h) != null) {
      return hostStatus(h) + " · " + I18n.t("offline_duration_hint");
    }
    if (health === "overloaded" || health === "gpu_error") {
      return hostStatus(h) + " · " + I18n.t("gpu_probe_cadence", {seconds: h.gpu_poll_interval_s || 60}) +
        " · " + I18n.t("gpu_last_sample", {time: ago(h.last_ok_ts)});
    }
    return hostStatus(h);
  }

  function gpuCard(g, opts) {
    opts = opts || {};
    const health = opts.host ? hostHealth(opts.host) : (opts.offline ? "offline" : "online");
    // 后端只为三分钟内的有效历史样本提供回退值；黄色边框提示，时间留在 tooltip。
    const previous = !g.now && g.util_recent == null &&
      ["online", "overloaded", "gpu_error"].includes(health) && g.last_sample?.util_recent != null;
    // 大字/底色显示近期(10min)平均利用率（含"连续空闲即置零"），抹平瞬时抖动；瞬时值仅留在 tooltip。
    const util = previous ? g.last_sample.util_recent : (g.util_recent ?? null);
    const { bg, ink } = utilColor(util);
    const pct = util == null ? 0 : Math.max(0, Math.min(100, Math.round(util)));
    // 离线：主机断连，实时值已陈旧（后端已置空 now）。显示"离线"而非"—"，与从未采到的 nodata 区分。
    const offline = health === "offline";
    const unknown = health === "unknown";
    const degraded = previous || health === "overloaded" || health === "gpu_error";
    // 空占：占着显存但 GPU 空闲。低调标记，与"完全没人用"区分。
    const held = !offline && !unknown && !degraded && !previous && usageState(g) === "held";
    const cls = "card" + (bg == null ? " nodata" : "") +
      (offline ? " offline" : "") + (unknown ? " unknown" : "") + (degraded ? " degraded" : "") + (held ? " held" : "");
    const nowText = offline ? I18n.t('offline') : unknown ? I18n.t('unknown_short') :
      (util == null ? (degraded ? I18n.t('gpu_delayed_short') : "—") : Math.round(util));
    // 满载 100 是利用率唯一的 3 位数，18px 下会撞上左上角 #index 与右上角状态点 → 收窄一档。
    const nowCls = "now" + (String(nowText).length >= 3 ? " now-wide" : "");
    const node = el("div", {
      "data-refresh-key": g.gpu_id == null ? String(g.index) : String(g.gpu_id),
      class: cls,
      style: bg ? `--util-color:${bg};--util-ink:${ink};--util-pct:${pct}%` : "",
      title: (opts.host ? hostStatusDetail(opts.host) + "\n" : "") +
        (g.last_sample ? I18n.t("gpu_last_value", {value: fmtPct(g.last_sample.util_gpu), time: ago(g.last_sample.ts)}) :
          offline ? I18n.t('gpu_offline', {index: g.index, name: g.name ? " " + g.name : ""}) : tooltipFor(g)),
      onclick: () => opts.onClick && opts.onClick(g),
    }, [
      el("span", { class: "idx" }, ["#" + g.index]),
      el("span", { class: nowCls }, [nowText]),
      held ? el("span", { class: "held-mark", title: I18n.t('held_tooltip') }, []) : (bg ? el("span", { class: "signal" }) : null),
      !offline && g.avg != null ? el("span", { class: "avg" }, [I18n.t('avg') + " " + Math.round(g.avg)]) : null,
    ]);
    return node;
  }

  function gpuPlaceholder(index, label) {
    return el("div", {
      class: "card planned",
      title: `${label || I18n.t('planned_gpu')} #${index}`,
    }, [
      el("span", { class: "idx" }, ["#" + index]),
      el("span", { class: "now" }, ["--"]),
      el("span", { class: "avg" }, [I18n.t('planned')]),
    ]);
  }

  // 一卡上最多列几个使用人。共享卡（尤其推理机）可能有十几个进程，
  // 全列出来 title 会长到盖住半屏。
  const MAX_TOOLTIP_USERS = 8;

  function tooltipFor(g) {
    const n = g.now || {};
    // 占显存的进程 ps 可能解析不到用户名（进程刚退出/无权限），显示"未知"而非留空；去重避免多个"未知"重复。
    const uniq = [...new Set((g.users || []).map((u) => u.username || I18n.t('unknown_user')))];
    const names = uniq.slice(0, MAX_TOOLTIP_USERS).join(", ") +
      (uniq.length > MAX_TOOLTIP_USERS ? ` ${I18n.t('and_n_more', {n: uniq.length})}` : "");
    const state = usageState(g);
    const usageLine = state === "idle" ? I18n.t('usage_idle')
      : (state === "held" ? I18n.t('usage_held', {names}) : I18n.t('usage_active', {names}));
    return [
      `GPU #${g.index} ${g.name || ""}`,
      `${I18n.t('recent_util_10min')}: ${fmtPct(g.util_recent)}`,
      `${I18n.t('instant_util_short')}: ${fmtPct(n.util_gpu)}`,
      g.avg != null ? `${I18n.t('window_avg_short')}: ${Math.round(g.avg)}% (${I18n.t('coverage', {pct: Math.round((g.coverage || 0) * 100)})})` : `${I18n.t('window_avg_short')}: ${I18n.t('data_accumulating')}`,
      `${I18n.t('memory')}: ${fmtGB(n.mem_used_mib)}/${fmtGB(g.mem_total_mib)}`,
      n.temp_c != null ? `${I18n.t('temperature')}: ${n.temp_c}℃  ${I18n.t('power')}: ${n.power_w != null ? Math.round(n.power_w) + "W" : "—"}` : "",
      usageLine,
    ].filter(Boolean).join("\n");
  }

  // 表格单元格：带背景色条的数值
  function utilCell(v, cov) {
    if (v == null) return el("td", { class: "num", title: I18n.t('data_accumulating') }, ["—"]);
    const { bg } = utilColor(v);
    const txt = Math.round(v) + "%";
    const pct = Math.max(0, Math.min(100, Math.round(v)));
    const span = el("span", {
      class: "cellbar",
      style: `--util-color:${bg};--util-pct:${pct}%`,
    }, [txt]);
    const td = el("td", { class: "num", title: cov != null ? I18n.t('coverage', {pct: Math.round(cov * 100)}) : "" }, [span]);
    return td;
  }

  // 同一组的几张图（如逐卡曲线的计算、显存两张）共用一个高亮状态：一张图里高亮某条线，组里每张图都只亮这一条；
  // 鼠标离开线、离开图或图例时整组一起恢复。组成员按 DOM 上的 data-chart-group 现找，后台刷新替换了节点也不会失联。
  // 不再借用 ECharts 的 emphasis 状态（轴提示在图内空白处也会把整列数据设成 emphasis，八条线一起变粗）：
  // 折线的 emphasis 一律关掉，单线突出由这里按整组状态显式写每条线的线宽和透明度。
  function chartFocus(group, name) {
    focusState.set(group, name ?? null);
    for (const node of document.querySelectorAll(`[data-chart-group="${CSS.escape(group)}"]`)) {
      const chart = window.echarts && echarts.getInstanceByDom(node);
      const style = node._focusStyle;
      if (!chart || chart.isDisposed() || !style) continue;
      const names = (chart.getOption()?.series || []).map((s) => s.name);
      const hit = name != null && names.includes(name);
      chart.setOption({ series: names.map((n) => ({ lineStyle: { width: hit && n === name ? style.wide : style.base, opacity: hit && n !== name ? style.blur : 1 } })) });
    }
  }
  // 下一帧统一设置整组状态：name 为 undefined 时只按当前状态补一次（不覆盖已经排上的设置）
  const focusState = new Map(), focusPending = new Map();
  function scheduleFocus(group, name) {
    if (name !== undefined || !focusPending.has(group)) focusPending.set(group, name);
    if (focusPending.get(`${group}:frame`)) return;
    focusPending.set(`${group}:frame`, requestAnimationFrame(() => {
      const next = focusPending.get(group);
      focusPending.delete(group);
      focusPending.delete(`${group}:frame`);
      const target = next === undefined ? focusState.get(group) ?? null : next;
      if (next === undefined && target == null) return;
      chartFocus(group, target);
    }));
  }
  // 旧接口：表格行等外部元素高亮某条线
  function chartGroupAction(group, action) { chartFocus(group, action && action.type === "highlight" ? action.seriesName : null); }

  // 图例画成会换行的普通图例（窄屏不再分页、不切半个字），图的上边距按图例行数留。
  // 行数按名字长度估（等宽 11.5px 约 7px 一字）；容器宽度变了或后台刷新换了数据都会重算。
  function legendRows(names, width) {
    if (!names || names.length < 2) return 0;
    if (!width) return 1;
    let rows = 1, x = 0;
    for (const name of names) {
      const item = 14 + 5 + Math.ceil(String(name).length * 7.2);
      if (x && x + item > width) { rows++; x = 0; }
      x += item + 20;
    }
    return rows;
  }
  // 第一行图例约 14px 高，往下每行再加 14px 字高和 20px 行距；最后留 26px 给纵轴名
  const gridTop = (rows) => (rows ? 40 + (rows - 1) * 34 : 26);
  function fitLegend(dom) {
    const instance = window.echarts && echarts.getInstanceByDom(dom);
    if (!instance || instance.isDisposed() || !dom.clientWidth || !dom._legendNames) return;
    const rows = legendRows(dom._legendNames, dom.clientWidth);
    if (rows !== dom._legendRowsDrawn) { dom._legendRowsDrawn = rows; instance.setOption({ grid: { top: gridTop(rows) } }); }
  }
  // 图的容器尺寸变了（同一行又加进一张图、窗口缩放、后台刷新后版面变化）就重算画布，画布不会再压到旁边的格子上。
  function watchSize(dom) {
    if (dom._sizeWatch || !window.ResizeObserver) return;
    let frame = 0;
    dom._sizeWatch = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const instance = window.echarts && echarts.getInstanceByDom(dom);
        if (!instance || instance.isDisposed() || !dom.clientWidth) return;
        if (instance.getWidth() !== dom.clientWidth || instance.getHeight() !== dom.clientHeight) instance.resize();
        fitLegend(dom);
      });
    });
    dom._sizeWatch.observe(dom);
  }
  const pad2 = (n) => String(n).padStart(2, "0");
  let autoGroups = 0;

  // ECharts 折线时序通用配置。series: [{name, points:[[ts,v]], color}]
  // 悬停提示全站一套：等宽的 "MM-DD HH:mm"、数值从高到低排；0–100 的百分比图取整写成 "82%"。
  // opts.format 可换数值写法，opts.sortTooltip=false 按系列顺序排。
  // opts.focus：悬停线或图例时该线加粗、其余退后（opts.blur 是退后的透明度）；只在图里看数值时所有线保持细线。
  // opts.group：同组的图共用一个高亮状态。
  function lineChart(dom, series, opts) {
    opts = opts || {};
    const theme = chartTheme();
    // 有 focus 的图都进一个组（没指定组时自成一组），悬停 / 图例 / 外部高亮都走同一套组状态
    const group = opts.group || (opts.focus ? (dom._autoGroup ||= `line-${++autoGroups}`) : null);
    if (group) dom.setAttribute("data-chart-group", group);
    dom._focusStyle = opts.focus ? { base: 1.25, wide: opts.emphasisWidth || 2, blur: opts.blur ?? 0.18 } : null;
    dom._legendNames = series.length > 1 ? series.map((s) => s.name) : null;
    const rows = legendRows(dom._legendNames, dom.clientWidth);
    if (dom.clientWidth) dom._legendRowsDrawn = rows;
    const chart = window.LiveDOM ? LiveDOM.chart(dom) : echarts.init(dom);
    watchSize(dom);
    const percent = opts.max === 100 && /%/.test(opts.yName ?? "%");
    const format = opts.format || (percent ? (v) => `${Math.round(v)}%`
      : (v) => Number(v).toLocaleString(undefined, { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 1 }));
    const sorted = opts.sortTooltip !== false;
    const mono = theme.mono.replace(/"/g, "'");
    const tooltip = {
      trigger: "axis",
      // triggerEmphasis=false：轴提示只读数，不把整列数据点都设成高亮（否则八条线一起变粗，糊成一片）
      axisPointer: { type: "line", lineStyle: { color: theme.axis }, triggerEmphasis: false },
      backgroundColor: theme.tooltipBg, borderColor: theme.tooltipBorder, borderWidth: 1, extraCssText: "box-shadow:none;border-radius:2px",
      textStyle: { color: cssVar("--ink", "#f7f7f7"), fontSize: 12 }, confine: true,
      formatter: (params) => {
        const list = (Array.isArray(params) ? params : [params]).filter((p) => p && Array.isArray(p.value) && p.value[1] != null);
        if (sorted) list.sort((a, b) => b.value[1] - a.value[1]);
        const at = params && (Array.isArray(params) ? params[0] : params);
        const time = at ? new Date(at.axisValue) : null;
        const head = time && !isNaN(time) ? `${pad2(time.getMonth() + 1)}-${pad2(time.getDate())} ${pad2(time.getHours())}:${pad2(time.getMinutes())}` : "";
        return `<div style="font-family:${mono};font-size:11px;opacity:.7;margin-bottom:4px">${head}</div>` +
          `<div style="display:grid;grid-template-columns:auto auto;column-gap:18px;row-gap:1px">` +
          list.map((p) => `<span>${p.marker}${escapeHtml(p.seriesName)}</span><span style="text-align:right;font-family:${mono};font-variant-numeric:tabular-nums">${escapeHtml(format(p.value[1]))}</span>`).join("") +
          `</div>`;
      },
    };
    if (typeof chart.on === "function") {
      // 后台刷新换了数据之后，按当前宽度再核一次图例行数
      if (dom._legendNames) chart.on("finished", () => requestAnimationFrame(() => fitLegend(dom)));
      if (group) {
        // 等 ECharts 自己处理完这次悬停再统一设置整组的状态（放到下一帧、只认最后一次），
        // 否则它内部的移入 / 移出处理会把刚设好的高亮冲掉，两张图状态不一致。
        const later = (name) => scheduleFocus(group, name);
        chart.on("mouseover", { componentType: "series" }, (event) => later(event.seriesName));
        chart.on("mouseout", { componentType: "series" }, () => later(null));
        // 图例悬停、主机卡片悬停都是派发带 seriesName 的 highlight / downplay 动作；
        // 轴提示派发的是不带 seriesName 的成批动作，忽略（emphasis 已关，它本来也不再改变线的样子）
        chart.on("highlight", (event) => { if (event && event.seriesName != null) later(event.seriesName); });
        chart.on("downplay", (event) => { if (event && event.seriesName != null) later(null); });
        // 鼠标直接从线上移出图（没经过空白处），也让整组恢复
        chart.getZr().on("globalout", () => later(null));
      }
    }
    chart.setOption({
      backgroundColor: "transparent",
      textStyle: { fontFamily: theme.mono },
      tooltip,
      // 图例画成与曲线同形的短线段；只有一条线时不画图例（标题已说明）
      legend: { show: series.length > 1, type: "plain", top: 0, right: 0, icon: LEGEND_LINE, itemWidth: 14, itemHeight: 2, itemGap: 20,
        data: series.map((s) => ({ name: s.name, icon: s.dashed ? LEGEND_DASH : LEGEND_LINE })),
        textStyle: { color: theme.text, fontSize: 11.5, fontFamily: theme.mono }, pageIconColor: theme.text, pageTextStyle: { color: theme.text, fontFamily: theme.mono } },
      grid: { left: 40, right: 18, top: gridTop(rows), bottom: 26 },  // 右边留出半个刻度字宽，末端的 "01:45" 不被裁
      // 跨零点的刻度写成"月-日"，不再出现孤零零的日期数字；轴标签用等宽数字
      xAxis: { type: "time", axisLine: { lineStyle: { color: theme.axis } }, axisTick: { show: true, length: 3, lineStyle: { color: theme.axis } }, splitLine: { show: false },
        axisLabel: { color: theme.text, fontFamily: theme.mono, fontSize: 11, margin: 10, hideOverlap: true, alignMaxLabel: "right", formatter: { year: "{yyyy}", month: "{MM}-{dd}", day: "{MM}-{dd}", hour: "{HH}:{mm}", minute: "{HH}:{mm}", second: "{HH}:{mm}:{ss}", millisecond: "{HH}:{mm}:{ss}" } } },
      // 0–100 的轴固定四等分（0/25/50/75/100），不出现 90 与 100 挤在一起
      yAxis: { type: "value", min: 0, max: opts.max, interval: opts.interval || (opts.max === 100 ? 25 : undefined), name: opts.yName || "%", nameGap: 12, nameTextStyle: { color: theme.text, align: "right", fontFamily: theme.mono, fontSize: 11, padding: [0, 6, 0, 0] },
        axisLabel: { color: theme.text, fontFamily: theme.mono, fontSize: 11 }, splitNumber: 4, splitLine: { lineStyle: { color: theme.split, type: [2, 3] } } },
      series: series.map((s) => ({
        name: s.name, type: "line", showSymbol: false, connectNulls: false,
        smooth: false, sampling: "lttb",
        // opts.focus：悬停或外部高亮某条线时，其余线退后（主机详情、Slurm 逐卡曲线用）
        // triggerLineEvent：鼠标落在细线本身上也算悬停（不画数据点时，没有它就只能靠图例触发）
        triggerLineEvent: opts.focus ? true : undefined,
        // emphasis 一律关掉：单线突出由 chartFocus 显式改线宽 / 透明度
        emphasis: { disabled: true },
        // 线宽默认 1.25；个别要突出的线可以自己给 width
        lineStyle: Object.assign(s.color ? { color: s.color, width: s.width || 1.25 } : { width: s.width || 1.25 }, s.dashed ? { type: [4, 3] } : {}),
        // 面积只用一层很淡的平涂（不用渐变），只给标了 area 的那条线
        areaStyle: s.area ? { color: s.color, opacity: 0.08 } : undefined,
        itemStyle: s.color ? { color: s.color } : undefined,
        data: s.points.map((p) => [p[0] * 1000, p[1]]),
      })),
    });
    return chart;
  }

  function barChart(dom, labels, values, opts) {
    opts = opts || {};
    const theme = chartTheme();
    const chart = window.LiveDOM ? LiveDOM.chart(dom) : echarts.init(dom);
    chart.setOption({
      backgroundColor: "transparent",
      // 图里的字（类目轴的用户名、轴名、刻度）都走等宽栈；中文用户名按回退栈落到系统中文字体
      textStyle: { fontFamily: theme.mono },
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" }, backgroundColor: theme.tooltipBg, borderColor: theme.tooltipBorder, textStyle: { color: cssVar("--ink", "#f7f7f7") } },
      grid: { left: 150, right: 24, top: 10, bottom: 30 },
      xAxis: { type: "value", name: opts.xName || "", nameTextStyle: { color: theme.text, fontFamily: theme.mono }, axisLabel: { color: theme.text, fontFamily: theme.mono, fontSize: 11 }, splitLine: { lineStyle: { color: theme.split, type: [2, 3] } } },
      yAxis: { type: "category", data: labels, inverse: true, axisLabel: { color: theme.text, fontFamily: theme.mono }, axisLine: { lineStyle: { color: theme.axis } } },
      series: [{ type: "bar", data: values, itemStyle: { color: opts.color || theme.bar }, barMaxWidth: 22 }],
    });
    return chart;
  }

  function ago(ts) {
    if (!ts) return I18n.t('never');
    const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (s < 60) return I18n.t('ago_seconds', {n: s});
    if (s < 3600) return I18n.t('ago_minutes', {n: Math.floor(s / 60)});
    if (s < 86400) return I18n.t('ago_hours', {n: Math.floor(s / 3600)});
    return I18n.t('ago_days', {n: Math.floor(s / 86400)});
  }

  // 自定义标签：由 inventory 的 badges[] 驱动，算力域与集群共用同一套渲染
  // （库引用在后端展开成完整定义，前端只管画）。
  // 与算力域家族色解耦——标签表达的是"谁装的/什么属性"，不是"哪个域"，所以走独立的 tone 语义色。
  // 超过 MAX_BADGES 枚折叠成 "+N"，避免标签把标题挤爆。
  const MAX_BADGES = 3;
  const TONES = ["cyan", "gold", "green", "violet", "neutral"];

  function badge(b) {
    const tone = TONES.includes(b.tone) ? b.tone : "cyan";
    const text = I18n.localize(b.text_i18n ?? b.text);
    const tooltip = I18n.localize(b.tooltip_i18n ?? b.tooltip);
    return el("span", {
      class: "cfg-badge tone-" + tone,
      title: tooltip || text,
    }, [
      b.mark ? el("span", { class: "cfg-badge-mark" }, [b.mark]) : null,
      el("span", { class: "cfg-badge-who" }, [text]),
    ].filter(Boolean));
  }

  // owner: 带 badges[] 的对象 —— 集群或算力域都行
  function badgeRow(owner) {
    const list = (owner && owner.badges) || [];
    if (!list.length) return null;
    const shown = list.slice(0, MAX_BADGES);
    const rest = list.slice(MAX_BADGES);
    const kids = shown.map(badge);
    if (rest.length) {
      kids.push(el("span", {
        class: "cfg-badge tone-neutral badge-more",
        title: rest.map((b) => {
          const text = I18n.localize(b.text_i18n ?? b.text);
          const tooltip = I18n.localize(b.tooltip_i18n ?? b.tooltip);
          return (b.mark ? b.mark + " " : "") + text +
            (tooltip ? "  —  " + tooltip : "");
        }).join("\n"),
      }, ["+" + rest.length]));
    }
    return el("span", { class: "badge-row" }, kids);
  }

  const live = node => window.LiveDOM ? LiveDOM.live(node) : node;
  return { live, figure, segments, hostHealth, hostStatus, hostStatusDetail, utilColor, utilStyle, fmtPct, utilCoverageHint, fmtGB, clusterVar, escapeHtml, Palette, el, gpuCard, gpuPlaceholder, utilCell, lineChart, chartGroupAction, chartFocus, barChart, ago, badgeRow };
})();
