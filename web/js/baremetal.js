// 裸金属模块的登记：地址、首页卡片、顶栏状态灯和排行入口。页面本身在 overview / cluster / host / gpu / ranking 各文件。
(() => {
  const el = UI.el;
  const t = (zh, en) => (I18n.getLocale() === "zh" ? zh : en);
  const pct = (v) => (v == null ? "—" : Math.round(v) + "%");

  function homeCard(root) {
    const { card, stat, strip, chip, note } = Home;
    const bare = card("bm", "BARE METAL", t("裸金属", "Bare metal"), t("主机 · 单卡 · 历史统计 · 用户排行", "Hosts · GPUs · history · user ranking"), "/baremetal", t("进入裸金属 →", "Open bare metal →"));
    const loaded = API.overview(GM.state.window).then((ov) => {
      if (!root.isConnected) return;
      const s = ov.summary || {};
      const all = (ov.clusters || []).flatMap((c) => c.hosts || []).filter((h) => h.status !== "planned");
      const age = all.map((h) => h.last_ok_ts).filter(Boolean);
      const last = age.length ? Math.max(...age) : null;
      const online = s.hosts_online || 0;
      bare.status.replaceChildren(chip(online ? "ok" : "stale"), el("small", {}, [UI.ago(last == null ? last : Math.floor(last))]));
      bare.body.replaceChildren(
        el("div", { class: "home-stats" }, [
          stat(t("在线主机", "Online hosts"), `${online} / ${s.hosts_total ?? "—"}`),
          stat(t("在用 GPU", "Busy GPUs"), `${s.cards_busy ?? "—"} / ${s.cards_total ?? "—"}`),
          stat(t("瞬时利用率", "Utilization"), pct(s.util_now_avg)),
          stat(t(`${s.window || GM.state.window} 均值`, `${s.window || GM.state.window} avg`), pct(s.util_avg), UI.utilCoverageHint(s.util_coverage)),
        ]),
        strip(all.flatMap((h) => (h.gpus || []).map((g) => (h.online ? g.util_recent ?? null : null)))),
        GM.state.baremetalNotice ? el("div", { class: "pai-note" }, [GM.state.baremetalNotice]) : note(t("每格一张 GPU，颜色为近 10 分钟利用率。", "One square per GPU, colored by 10-minute utilization.")),
      );
    }).catch(() => {
      if (!root.isConnected) return;
      if (!GM.refreshFailed?.(root)) PageRecovery.show();
      bare.status.replaceChildren(chip("error"));
      bare.body.replaceChildren(note(t("裸金属数据读取失败", "Failed to read bare-metal data")));
    });
    return { node: bare.node, loaded };
  }

  // 状态灯：在线主机数与最近一次采样的新鲜度。
  async function pollHealth() {
    const [st, hl] = await Promise.all([API.collectorStatus(), API.health()]);
    const activeHosts = st.hosts.filter((h) => h.status !== "planned");
    const online = activeHosts.filter((h) => h.online).length;
    const total = activeHosts.length;
    const age = hl.last_sample_age_s;
    let tone = "green";
    if (total > 0 && activeHosts.every((h) => UI.hostHealth(h) === "offline")) tone = "red";
    else if (online < total || age == null || activeHosts.some((h) => UI.hostHealth(h) !== "online") || age > 90) tone = "yellow";
    return {
      tone,
      text: [
        el("span", { class: "health-count" }, [I18n.t('health_online_count', {online, total})]),
        el("span", { class: "health-age" }, [I18n.t('health_data_age', {time: UI.ago(hl.last_sample_ts)})])],
      title: activeHosts.map((h) =>
        `${h.display_name}: ${UI.hostStatus(h)} ${I18n.t('health_cards', {seen: h.gpus_seen ?? 0, expected: h.gpus_expected})}` +
        (h.last_error ? " (" + h.last_error + ")" : "")).join("\n"),
    };
  }

  Modules.register({
    key: "baremetal",
    base: true,
    enabled: true,
    order: 0,
    homeOrder: 20,
    window: true,
    interactive: ".sortable",
    label: () => t("裸金属", "Bare metal"),
    path: () => "/baremetal",
    route(seg) {
      if (seg[0] === "cluster") return { view: "cluster", params: { key: decodeURIComponent(seg[1]) } };
      if (seg[0] === "host") return { view: "host", params: { key: decodeURIComponent(seg[1]) } };
      if (seg[0] === "gpu") return { view: "gpu", params: { id: seg[1] } };
      if (seg[0] === "ranking") return { view: "ranking", params: {} };
      return { view: "overview", params: {} };
    },
    refresh: (view) => (view === "overview" ? GM.state.meta.poll_interval_s || 30 : null),
    notice: () => GM.state.baremetalNotice,
    health: { poll: pollHealth },
    ranking: { label: () => I18n.t("user_ranking"), path: "/ranking", active: (view) => view === "ranking" },
    homeCard,
  });
})();
