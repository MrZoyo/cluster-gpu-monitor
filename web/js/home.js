// 首页：每个已启用模块一张入口卡片，各自显示来源新鲜度，不合并统计。卡片内容由模块的 homeCard 提供。
window.Views = window.Views || {};
window.Home = (() => {
  const el = UI.el;
  const t = (zh, en) => (I18n.getLocale() === "zh" ? zh : en);
  const note = (text) => el("p", { class: "note" }, [text]);
  const STATE = { ok: ["正常", "Healthy", "ok"], stale: ["数据陈旧", "Stale", "warn"], error: ["采集失败", "Failed", "bad"] };
  const chip = (state) => el("span", { class: "pai-chip " + STATE[state][2] }, [t(STATE[state][0], STATE[state][1])]);
  const stat = (k, v, hint, sub) => el("div", { class: "mini-metric", title: hint || null }, [
    el("span", {}, [k]), el("b", {}, UI.figure(v)),
    sub == null ? null : el("small", { class: "home-metric-sub" }, [sub]),
  ]);
  // 每格一张卡：数值按利用率着色，"free" 为空闲，null 为未知。
  // 8 格一组（常见的一台 8 卡机，或一柜 8 台），组间多留一点空，读出机器的节奏。
  const cell = (v) => el("i", { class: v === "free" ? "free" : v == null ? "none" : "", style: typeof v === "number" ? `--c:${UI.utilColor(v).bg}` : "" });
  const strip = (values, size = 8) => el("div", { class: "home-strip" }, Array.from({ length: Math.ceil(values.length / size) }, (_, i) =>
    el("span", { class: "home-strip-g" }, values.slice(i * size, i * size + size).map(cell))));
  function card(cls, eyebrow, title, desc, path, go) {
    const body = el("div", { class: "home-body" }, [note(t("读取中…", "Loading…"))]);
    const status = el("div", { class: "home-status" });
    const node = el("section", { class: "home-card " + cls }, [
      // 副标题只进悬停提示；元素保留（读屏可读），视觉上隐藏
      el("div", { class: "home-card-head" }, [el("div", {}, [el("div", { class: "eyebrow" }, [eyebrow]), el("h2", {}, [el("a", { class: "home-main-link", href: "#" + path, title: desc }, [title])]), el("p", { class: "note tip-source" }, [desc])]), status]),
      body,
      el("div", { class: "home-foot" }, [el("a", { class: "home-go", href: "#" + path }, [go])]),
    ]);
    return { node, body, status };
  }
  // 中文与拉丁字母之间留一个空格，模块名不论中英文都能拼进同一句话。
  const spaced = (text) => text.replace(/([一-鿿])(?=[A-Za-z0-9])|([A-Za-z0-9])(?=[一-鿿])/g, "$1$2 ");
  const join = (names, comma, and) => (names.length > 1 ? names.slice(0, -1).join(comma) + and + names.at(-1) : names[0]);

  // 上排并排的两张纸：容器查询按纸宽决定一排四个还是 2×2；数字比预想的长（如 "1024 / 2048"）、
  // 一排四个仍放不下时，这里量出读数网格横向溢出，给 .home-grid 加 .home-stats-stacked，两张纸一起改成 2×2。
  // 每次先去掉再量，窗口缩放、后台刷新换了数字都会重量；量和改都放到下一帧，不在 ResizeObserver 回调里改尺寸。
  function fitStats(grid) {
    if (!grid.isConnected) return;
    grid.classList.remove("home-stats-stacked");
    const over = [...grid.querySelectorAll(":scope > .home-card:not(.slurm-home-card) .home-stats")]
      .some((stats) => stats.scrollWidth > stats.clientWidth + 1);
    grid.classList.toggle("home-stats-stacked", over);
  }
  function watchStats() {
    const grid = document.querySelector("#view .home-grid");
    if (!grid) return;
    if (!grid._statsWatch) {
      let frame = 0;
      grid._statsWatch = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => fitStats(grid)); };
      if (window.ResizeObserver) new ResizeObserver(grid._statsWatch).observe(grid);
      new MutationObserver(grid._statsWatch).observe(grid, { childList: true, characterData: true, subtree: true });
    }
    fitStats(grid);
  }

  function markFailed(node) {
    const previous = node.hasAttribute("data-home-ready");
    const message = previous
      ? t("读取失败，保留上次数据", "Refresh failed. Showing previous data.")
      : t("读取失败", "Load failed");
    const warning = el("span", { class: "pai-chip bad home-load-error", role: "status" }, [message]);
    const status = node.querySelector(".home-status");
    if (status) status.replaceChildren(warning);
    else if (!node.querySelector(".home-load-error")) node.appendChild(warning);
    if (!previous) node.querySelector(".home-body")?.replaceChildren();
  }

  function loadCard(module, root) {
    let card;
    try {
      card = module.homeCard(root);
    } catch (error) {
      card = { node: el("section", { class: "home-card" }, [el("h2", {}, [module.label()])]),
        loaded: Promise.reject(error) };
    }
    const { node, loaded } = card;
    node.setAttribute("data-refresh-key", "home:" + module.key);
    const done = Promise.resolve(loaded).then(() => node.setAttribute("data-home-ready", ""), () => {
      if (!root.isConnected) return;
      markFailed(node);
      if (window.LiveDOM?.draft(root)) LiveDOM.retain(node, markFailed);
      const source = module.health.source || module.health.homeSource;
      if (source) GM.setSourceHealth(source, "unavailable", null, root);
    });
    return { node, done };
  }

  Views.home = { async render(root) {
    GM.crumb(t("首页", "Home"), root);
    const names = Modules.enabled().map((m) => m.label());
    const caveat = t(spaced(join(names, "、", "与") + "的用户身份和统计口径不同，分开展示，不合并计算。"),
      join(names, ", ", " and ") + " use different identities and accounting, so they are shown separately and never summed.");
    // 说明句进标题的悬停提示；元素保留但视觉隐藏
    root.appendChild(el("section", { class: "home-head" }, [
      el("h1", { title: caveat }, [t("算力资源", "Compute resources")]),
      el("p", { class: "note tip-source" }, [caveat]),
    ]));
    // 某个模块的卡片出错时只有它自己显示读取失败。
    const cards = Modules.home().map((m) => loadCard(m, root));
    root.appendChild(el("div", { class: "home-grid" }, cards.map((c) => c.node)));
    await Promise.all(cards.map((c) => c.done));
    // 色带的说明句（"每格一张…"）改成色带的悬停提示，原句视觉隐藏
    root.querySelectorAll(".home-card").forEach((card) => {
      const source = card.querySelector(".home-strip ~ .note, .slurm-home-strip > .note, .slurm-home-clusters + .note");
      if (!source) return;
      source.classList.add("tip-source");
      card.querySelectorAll(".home-strip").forEach((s) => { s.title = source.textContent; });
    });
    // 后台刷新时 root 是草稿，提交到页面后才能量：放到下一帧
    requestAnimationFrame(watchStats);
  } };

  return { card, stat, strip, chip, note };
})();
