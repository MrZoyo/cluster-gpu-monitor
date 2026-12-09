// 首页：每个已启用模块一张入口卡片，各自显示来源新鲜度，不合并统计。卡片内容由模块的 homeCard 提供。
window.Views = window.Views || {};
window.Home = (() => {
  const el = UI.el;
  const t = (zh, en) => (I18n.getLocale() === "zh" ? zh : en);
  const note = (text) => el("p", { class: "note" }, [text]);
  const STATE = { ok: ["正常", "Healthy", "ok"], stale: ["数据陈旧", "Stale", "warn"], error: ["采集失败", "Failed", "bad"] };
  const chip = (state) => el("span", { class: "pai-chip " + STATE[state][2] }, [t(STATE[state][0], STATE[state][1])]);
  const stat = (k, v, hint) => el("div", { class: "mini-metric", title: hint || null }, [el("span", {}, [k]), el("b", {}, [v])]);
  // 每格一张卡：数值按利用率着色，"free" 为空闲，null 为未知。
  const strip = (values) => el("div", { class: "home-strip" }, values.map((v) => el("i", {
    class: v === "free" ? "free" : v == null ? "none" : "", style: typeof v === "number" ? `--c:${UI.utilColor(v).bg}` : "" })));
  function card(cls, eyebrow, title, desc, path, go) {
    const body = el("div", { class: "home-body" }, [note(t("读取中…", "Loading…"))]);
    const status = el("div", { class: "home-status" });
    const node = el("section", { class: "home-card " + cls }, [
      el("div", { class: "home-card-head" }, [el("div", {}, [el("div", { class: "eyebrow" }, [eyebrow]), el("h2", {}, [el("a", { class: "home-main-link", href: "#" + path }, [title])]), note(desc)]), status]),
      body,
      el("div", { class: "home-foot" }, [el("a", { class: "home-go", href: "#" + path }, [go])]),
    ]);
    return { node, body, status };
  }
  // 中文与拉丁字母之间留一个空格，模块名不论中英文都能拼进同一句话。
  const spaced = (text) => text.replace(/([一-鿿])(?=[A-Za-z0-9])|([A-Za-z0-9])(?=[一-鿿])/g, "$1$2 ");
  const join = (names, comma, and) => (names.length > 1 ? names.slice(0, -1).join(comma) + and + names.at(-1) : names[0]);

  Views.home = { async render(root) {
    GM.crumb(t("首页", "Home"), root);
    const names = Modules.enabled().map((m) => m.label());
    root.appendChild(el("section", { class: "home-head" }, [
      el("div", { class: "eyebrow" }, ["GPU MONITOR"]),
      el("h1", {}, [t("算力资源", "Compute resources")]),
      note(t(spaced(join(names, "、", "与") + "的用户身份和统计口径不同，分开展示，不合并计算。"),
        join(names, ", ", " and ") + " use different identities and accounting, so they are shown separately and never summed.")),
    ]));
    // 某个模块的卡片出错时只有它自己显示读取失败。
    const cards = Modules.home().map((m) => {
      try { return m.homeCard(root); } catch (error) {
        console.error(error);
        return { node: el("section", { class: "home-card" }, [el("h2", {}, [m.label()]), note(t("读取失败", "Load failed"))]) };
      }
    });
    root.appendChild(el("div", { class: "home-grid" }, cards.map((c) => c.node)));
    await Promise.allSettled(cards.map((c) => c.loaded));
  } };

  return { card, stat, strip, chip, note };
})();
