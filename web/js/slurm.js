// Slurm views read local snapshots. Resource allocation and device measurements have separate fields.
window.Views = window.Views || {};
window.SlurmUI = (() => {
  const { el } = UI;
  const {
    t, href, link, note, number, count, omittedJobs, instant, clock, age, resourcePair,
    setDocs, docsRow, chip, select, meanPct, computePct,
  } = window.SlurmUI.common;
  const { nodesPanel, nodeDetail, jobsPanel, jobDetail, sourcesPanel } = window.SlurmUI.details;
  const { spotlight, overviewPanel } = window.SlurmUI.overview;
  const { historySpot, historyPanel, rankingPanel } = window.SlurmUI.accounting;
  // 启动时由状态接口填入：已配置的集群、采集间隔，以及最近打开的集群。
  const site = { clusters: [], pollInterval: null, selected: null };
  const uiByCluster = new Map();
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

  async function render(root, { cluster, tab = "overview", id } = {}) {
    const clusterList = site.clusters;
    cluster = cluster || clusterList[0]?.id;
    if (!cluster) return;
    const info = clusterList.find(entry => entry.id === cluster) || { id: cluster, name: cluster };
    const raw = await API.slurmOverview(cluster);
    if (!root.isConnected) return;
    const ui = uiFor(cluster);
    const features = raw.features || {};
    setDocs(raw.docs ?? null);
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
      else await overviewPanel(root, cluster, raw, ui);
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
    const loaded = Promise.allSettled(site.clusters.map(info => API.slurmOverview(info.id)))
      .then(results => {
        // Keep useful clusters when one fails. With none left, let Home handle the failed card.
        if (results.every(result => result.status === "rejected")) throw results[0].reason;
        if (root.isConnected) draw(results.map(result => result.status === "fulfilled" ? result.value : { state: "error" }));
      });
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
