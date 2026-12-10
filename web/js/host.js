// 单机视图：系统指标 + 8 卡网格（瞬时/均值/使用人）+ 多卡利用率时序 + 该机使用人。
window.Views = window.Views || {};
window.Views.host = (function () {
  const { el, gpuCard, gpuPlaceholder, fmtPct, fmtGB, lineChart, Palette } = UI;

  async function render(root, params) {
    const w = GM.state.window;
    const ov = await API.overview(w);
    if (!root.isConnected) return;
    let host = null, cluster = null;
    for (const c of ov.clusters) {
      const h = c.hosts.find((x) => x.key === params.key);
      if (h) { host = h; cluster = c; break; }
    }
    if (!host) { root.innerHTML = `<p class='note'>${I18n.t('host_not_found')}</p>`; return; }
    GM.crumb(`${I18n.t('overview')} › ${cluster.name} › ${host.display_name}`, root);
    root.innerHTML = "";
    root.appendChild(el("span", { class: "back", onclick: () => GM.go(`/cluster/${cluster.key}`) }, [I18n.t('back_to', { name: cluster.name })]));
    // 主机名做页面标题，状态是标题旁的状态点 + 文字，不占一格大字读数
    const health = UI.hostHealth(host);
    const tone = { online: "ok", offline: "bad", overloaded: "warn", gpu_error: "warn", unknown: "warn" }[health] || "";
    root.appendChild(el("div", { class: "host-head" }, [
      el("h1", {}, [host.display_name]),
      el("span", { class: "pai-chip " + tone, title: UI.hostStatusDetail(host) }, [UI.hostStatus(host)]),
      el("span", { class: "host-head-meta" }, [cluster.name]),
    ]));

    // 系统指标 KPI
    const sys = host.system || {};
    const kpi = [
      [I18n.t('host_cpu_util'), fmtPct(sys.cpu_util_pct)],
      [I18n.t('host_load_cores'), `${sys.load1 ?? "—"} / ${sys.ncpu ?? "—"}`],
      [I18n.t('host_memory'), `${fmtGB(sys.mem_used_mib)} / ${fmtGB(sys.mem_total_mib)}`],
    ];
    root.appendChild(el("div", { class: "kpis" }, kpi.map(([k, v]) =>
      el("div", { class: "kpi" }, [el("div", { class: "v" }, UI.figure(v)), el("div", { class: "k" }, [k])]))));
    if (["overloaded", "gpu_error"].includes(UI.hostHealth(host))) root.appendChild(
      el("div", { class: "note probe-note" }, [UI.hostStatusDetail(host)]));
    if (host.last_error) root.appendChild(el("div", { class: "note" }, [I18n.t('host_last_error') + host.last_error]));

    // 8 卡网格
    const gridOffline = host.status !== "planned" && !host.online;
    const grid = el("div", { class: `panel host-gpus host-${UI.hostHealth(host)}`, title: UI.hostStatusDetail(host) }, [el("h3", {}, [I18n.t('host_gpu_title')]),
      el("div", { class: "cards" }, host.gpus.length
        ? host.gpus.map((g) => gpuCard(g, { host, offline: gridOffline, onClick: (x) => GM.go(`/gpu/${x.gpu_id}`) }))
        : Array.from({ length: host.gpu_count || 0 }, (_, i) => gpuPlaceholder(i, host.display_name)))]);
    root.appendChild(grid);

    if (host.status === "planned" || !host.gpus.length) {
      root.appendChild(el("div", { class: "panel" }, [
        el("h3", {}, [I18n.t('cluster_access_status')]),
        el("div", { class: "note" }, [I18n.localize(host.note_i18n ?? host.note) || I18n.t('host_planned_note')]),
      ]));
      return;
    }

    // 多卡利用率时序（每卡一条线）
    // 曲线和"当前使用人"并排：曲线占三分之二，表格不再摊满整行
    const split = el("div", { class: "host-split" });
    const chartPanel = el("div", { class: "panel" }, [el("h3", {}, [I18n.t('host_gpu_util_chart', { window: w })])]);
    const dom = el("div", { class: "chart" });
    chartPanel.appendChild(dom); split.appendChild(chartPanel); root.appendChild(split);
    const seriesData = await Promise.all(host.gpus.map((g) =>
      API.series("gpu", g.gpu_id, "util_gpu", w).then((s) => ({ name: "#" + g.index, points: s.points }))));
    if (!root.isConnected) return;
    // 同机多卡：唯一目标是把每条线区分开 → 色相分散、避开满载红（非分组相近色）
    // 每卡一色的细线（同色系的线分不开，图例也读不出谁是谁）；悬停一条线或上方的卡时只亮这一条，其余退淡
    const palette = Palette.seriesColors(seriesData.length);
    seriesData.forEach((s, i) => (s.color = palette[i]));
    const chart = lineChart(dom, seriesData, { max: 100, focus: true });
    grid.querySelectorAll(".cards > .card").forEach((node, i) => {
      const name = host.gpus[i] ? "#" + host.gpus[i].index : null;
      if (!name) return;
      node.addEventListener("mouseenter", () => chart.dispatchAction?.({ type: "highlight", seriesName: name }));
      node.addEventListener("mouseleave", () => chart.dispatchAction?.({ type: "downplay", seriesName: name }));
    });
    chart.resize();  // 修复超宽屏初始化时尺寸计算错误
    GM.onResize(chart);

    // 当前使用人（该机）
    const users = [];
    host.gpus.forEach((g) => (g.users || []).forEach((u) =>
      users.push({ gpu: g.index, username: u.username, comm: u.comm, mem: u.mem_used_mib })));
    const rows = [el("tr", {}, [el("th", {}, [I18n.t('table_card')]), el("th", {}, [I18n.t('table_user')]), el("th", {}, [I18n.t('table_process')]), el("th", {}, [I18n.t('table_memory')])])];
    users.sort((a, b) => (b.mem || 0) - (a.mem || 0)).forEach((u) =>
      rows.push(el("tr", {}, [el("td", {}, ["#" + u.gpu]), el("td", {}, [u.username || "?"]),
        el("td", {}, [u.comm || "—"]), el("td", { class: "num" }, [fmtGB(u.mem)])])));
    split.appendChild(el("div", { class: "panel" }, [el("h3", {}, [I18n.t('host_current_users_title')]),
      users.length ? el("table", {}, [el("tbody", {}, rows)]) : el("div", { class: "note" }, [I18n.t(host.gpus.some((g) => g.process_data_available === false) ? "gpu_process_unknown" : "host_no_processes")])]));
  }

  return { render };
})();
