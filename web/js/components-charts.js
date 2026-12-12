// 共享 ECharts 图表、图例和交互。各页面继续从 UI 取用，入口先加载 components.js。
(() => {
  const { escapeHtml } = window.UI;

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

  Object.assign(window.UI, { lineChart, chartGroupAction, chartFocus, barChart });
})();
