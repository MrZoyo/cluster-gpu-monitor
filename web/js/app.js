// 应用外壳：全局状态、hash 路由、顶栏、健康灯、自动刷新、图表尺寸管理。平台相关的内容都来自模块登记表（modules.js）。
window.GM = (function () {
  const state = { meta: null, window: "24h", theme: "dark" };
  let renderGeneration = 0;
  let charts = [];        // 当前视图的 ECharts 实例，切换视图前统一 dispose
  let refreshTimer = null;
  let draftHost = null;
  let interaction = 0;

  function go(path) { location.hash = "#" + path; }
  // 启用了不止一个模块时根路径是首页；只有基础模块时根路径直接是它的总览，界面与没有模块时完全一致。
  function hasHome() { return Modules.enabled().length > 1; }
  function entryPath(module) { return module.base && !hasHome() ? "/" : module.path(); }
  function overviewPath() { return entryPath(Modules.base()); }
  function crumb(text, root) {
    if (window.LiveDOM?.draft(root)) { root._crumb = text; return; }
    const node = document.getElementById("crumb");
    node.textContent = text;
    node.title = text;
  }

  function buildLangSwitch() {
    const box = document.getElementById("langSwitch");
    if (!box) return;
    box.innerHTML = "";
    const btn = UI.el("button", {
      class: "lang-btn",
      title: I18n.getLocale() === 'zh' ? '切换语言 / Switch Language' : 'Switch Language / 切换语言',
      onclick: () => {
        const dropdown = box.querySelector(".lang-dropdown");
        if (dropdown) {
          dropdown.remove();
        } else {
          showLangDropdown(box);
        }
      },
    }, []);
    const icon = document.createElement("img");
    icon.src = "icons/globe.svg";
    icon.className = "topbar-icon";
    btn.appendChild(icon);
    box.appendChild(btn);
  }

  function showLangDropdown(container) {
    const dropdown = UI.el("div", { class: "lang-dropdown" }, [
      UI.el("div", {
        class: "lang-option" + (I18n.getLocale() === 'zh' ? ' active' : ''),
        onclick: () => { I18n.setLocale('zh'); dropdown.remove(); },
      }, ["中文"]),
      UI.el("div", {
        class: "lang-option" + (I18n.getLocale() === 'en' ? ' active' : ''),
        onclick: () => { I18n.setLocale('en'); dropdown.remove(); },
      }, ["English"]),
    ]);
    container.appendChild(dropdown);
    // 点击外部关闭
    setTimeout(() => {
      const close = (e) => {
        if (!container.contains(e.target)) {
          dropdown.remove();
          document.removeEventListener("click", close);
        }
      };
      document.addEventListener("click", close);
    }, 0);
  }
  function onResize(chart) {
    if (chart._draft) return;
    // A single-GPU view can replace its chart many times before navigation.
    charts = charts.filter(c => !c.isDisposed());
    charts.push(chart);
  }
  // 图表文字画在 canvas 上，等宽网页字体（style.css 的 @font-face，--mono 第一项）没到之前画的字不会自己重画：
  // 字体就绪后把页面上已有的 ECharts 图表 resize() 重画一次。之后新画的图直接用上它。
  // document.fonts 不可用、字体文件被拦截或加载失败时什么都不做，图表保持回退字体。
  function redrawChartsWhenFontsReady() {
    if (!document.fonts || typeof document.fonts.load !== "function") return;
    Promise.all([400, 500, 600].map((weight) => document.fonts.load(`${weight} 16px "IBM Plex Mono"`, "0123456789%/.:-")))
      .then((loaded) => {
        if (!window.echarts || !loaded.some((faces) => faces.length)) return;
        for (const dom of document.querySelectorAll("[_echarts_instance_]")) {
          const chart = echarts.getInstanceByDom(dom);
          if (chart && !chart.isDisposed()) chart.resize();
        }
      })
      .catch(() => {});
  }
  function disposeCharts() { charts.forEach((c) => { try { c.dispose(); } catch (e) {} }); charts = []; }

  function updateDemoBanner() {
    const title = document.getElementById("demo-banner-title");
    const text = document.getElementById("demo-banner-text");
    const link = document.getElementById("demo-banner-link");
    if (title) title.textContent = I18n.t('demo_banner_title');
    if (text) text.textContent = I18n.t('demo_banner_text');
    if (link) link.textContent = I18n.t('demo_banner_link');
  }

  function applyTheme() {
    document.body.dataset.theme = state.theme === "light" ? "light" : "dark";
  }

  function setTheme(theme) {
    state.theme = theme === "light" ? "light" : "dark";
    localStorage.setItem("gpumon.theme", state.theme);
    applyTheme();
    buildThemeSwitch();
    render();
  }

  // 返回 { module, view, params, redirect? }；首页不属于任何模块，module 为 null。
  function parseRoute() {
    const h = location.hash.replace(/^#/, "") || "/";
    const seg = h.split("/").filter(Boolean);     // ["cluster","h200"]
    const base = Modules.base();
    const entry = () => (hasHome() ? { module: null, view: "home", params: {} } : { module: base, ...base.route([]) });
    if (seg.length === 0) return entry();
    const named = Modules.get(seg[0]);
    // 未启用模块的地址一律回到入口页，不显示该模块的任何页面。
    if (named && !named.enabled) return { ...entry(), redirect: "/" };
    // 不带模块前缀的地址归基础模块；模块不认识的地址同样回到入口页。
    const module = named || base;
    try {
      const parsed = module.route(named ? seg.slice(1) : seg);
      if (parsed) return { module, ...parsed };
    } catch (error) {
      // An incomplete percent escape in a pasted URL must not break startup or polling.
      if (!(error instanceof URIError)) throw error;
    }
    return { ...entry(), redirect: "/" };
  }

  function refreshFailed(root) {
    const draft = window.LiveDOM?.draft(root);
    if (!draft) return false;
    draft._failed = true;
    return true;
  }
  function stale(show) {
    let banner = document.getElementById('refresh-stale');
    if (!show) { banner?.remove(); return; }
    if (!banner) {
      banner = UI.el('div', { id: 'refresh-stale', class: 'refresh-stale', role: 'status' });
      document.body.appendChild(banner);
    }
    banner.textContent = I18n.getLocale() === 'zh'
      ? '后台刷新失败，当前保留上次数据，可能已陈旧；正在等待下一次重试。'
      : 'Background refresh failed. Showing previous data, which may be stale; retrying on the next refresh.';
  }

  // Fetch into an isolated connected draft, then update the existing live nodes.
  async function render(opts) {
    const soft = !!(opts && opts.soft === true);
    const generation = ++renderGeneration;
    if (refreshTimer) clearTimeout(refreshTimer);
    draftHost?.remove(); draftHost = null;
    const route = parseRoute();
    if (route.redirect) { history.replaceState(null, "", "#" + route.redirect); }
    const view = document.getElementById("view");
    const root = UI.el("div", {}, []);
    // An initial error panel has no last-good data to preserve on the next retry.
    const current = view.firstElementChild;
    const background = soft && current && !current.hasAttribute("data-load-failed") && !!window.LiveDOM;
    const startedInteraction = interaction;
    let holder;
    if (background) {
      holder = document.createElement('div'); holder.hidden = true; holder.inert = true;
      root.setAttribute('data-refresh-draft', '');
      holder.attachShadow({ mode: 'open' }).appendChild(root);
      document.body.appendChild(holder); draftHost = holder;
    } else {
      view.replaceChildren(root);
      buildModuleNav(route);
      disposeCharts(); stale(false);
    }
    try {
      await Views[route.view].render(root, route.params);
      if (generation !== renderGeneration) return;
      if (root._failed) throw new Error('Background data unavailable');
      if (background && startedInteraction === interaction) {
        LiveDOM.commit(current, root);
        charts = charts.filter(c => !c.isDisposed());
        if (root._crumb != null) crumb(root._crumb);
        if (root._sourceHealth) Object.assign(state.sourceHealth ||= {}, root._sourceHealth);
        stale(false);
      }
    } catch (e) {
      if (generation !== renderGeneration) return;
      if (background) stale(true);
      else {
        root.setAttribute("data-load-failed", "");
        root.replaceChildren(UI.el("div", { class: "panel", role: "alert" }, [
          UI.el("h3", {}, [I18n.t('load_failed')]),
          UI.el("button", { type: "button", class: "view-retry", onclick: () => render() }, [I18n.t('retry')]),
        ]));
        console.error(e);
      }
    } finally {
      holder?.remove();
      if (draftHost === holder) draftHost = null;
    }
    if (generation !== renderGeneration) return;
    scheduleRefresh(route);
    pollHealth();
    window.PageRecovery?.checkVersion();
  }

  function scheduleRefresh(route) {
    if (refreshTimer) clearTimeout(refreshTimer);
    const seconds = route.module ? route.module.refresh?.(route.view, route.params) : 120;
    if (!seconds) return;
    refreshTimer = setTimeout(function tick() {
      // 正在输入搜索词时推迟刷新，避免打断输入。
      if (document.activeElement && document.activeElement.matches("#view input")) {
        refreshTimer = setTimeout(tick, 30000);
        return;
      }
      render({ soft: true });
    }, seconds * 1000);
  }

  // 模块切换放在顶栏：标题回首页，分段按钮切换模块；提示、时间窗和排行入口跟随当前模块。
  function buildModuleNav({ module, view, params }) {
    const box = document.getElementById("moduleNav");
    if (box) {
      const modules = hasHome() ? Modules.enabled() : [];
      box.hidden = !modules.length;
      box.replaceChildren(...modules.map((m) => UI.el("button", {
        class: m === module ? "active" : "", "aria-current": m === module ? "page" : null, onclick: () => go(m.path()) }, [m.label()])));
    }
    const notice = document.getElementById("sourceNotice");
    notice.textContent = module?.notice?.() || "";
    notice.hidden = !notice.textContent;
    document.querySelector(".topbar-window").hidden = !module?.window;
    // 首页通过模块卡片进入排行，不显示顶栏入口。
    const ranking = module?.ranking;
    document.getElementById("navRankText").textContent = ranking ? ranking.label() : I18n.t("user_ranking");
    const navRank = document.getElementById("navRank");
    navRank.hidden = !ranking;
    const onRanking = !!ranking?.active(view, params);
    navRank.classList.toggle("active", onRanking);
    navRank.title = onRanking ? (I18n.getLocale() === "zh" ? "再点一次返回总览" : "Click again to return to the overview") : "";
  }

  // 读快照的模块由视图在读取后写入顶栏状态灯，不额外轮询云端或快照接口。
  function setSourceHealth(source, sourceState, ts, root) {
    if (window.LiveDOM?.draft(root)) {
      (root._sourceHealth ||= {})[source] = { state: sourceState, ts }; return;
    }
    state.sourceHealth = state.sourceHealth || {};
    state.sourceHealth[source] = { state: sourceState, ts };
    pollHealth();
  }

  function buildWinSwitch() {
    const box = document.getElementById("winSwitch");
    box.innerHTML = "";
    state.meta.windows.forEach((w) => {
      const b = UI.el("button", {
        class: w === state.window ? "active" : "",
        onclick: () => {
          state.window = w;
          localStorage.setItem("gpumon.window", w);
          buildWinSwitch();
          render();
        },
      }, [w]);
      box.appendChild(b);
    });
  }

  function buildThemeSwitch() {
    const box = document.getElementById("themeSwitch");
    if (!box) return;
    box.innerHTML = "";
    [["dark", "moon.svg"], ["light", "sun.svg"]].forEach(([key, icon]) => {
      const b = UI.el("button", {
        class: key === state.theme ? "active" : "",
        title: I18n.t('theme_' + key),
        onclick: () => setTheme(key),
      }, []);
      const img = document.createElement("img");
      img.src = "icons/" + icon;
      img.className = "topbar-icon";
      b.appendChild(img);
      box.appendChild(b);
    });
  }

  // 当前页面的状态灯归属：模块页面用该模块的；首页用由快照写入状态的模块里状态最差的一个（相同时取靠前的），
  // 没有这类模块则用基础模块。
  const SEVERITY = { ok: 0, waiting: 1, partial: 2, stale: 2, error: 3, disabled: 3, unavailable: 3 };
  function healthOwner(route) {
    if (route.module) return route.module;
    const severity = (m) => {
      const s = state.sourceHealth?.[m.health.source || m.health.homeSource]?.state;
      return s ? SEVERITY[s] ?? 2 : 0;
    };
    // Keep the snapshot modules' normal priority. A failed home-only source must also be visible.
    const sources = Modules.enabled().filter((m) => m.health.source || (m.health.homeSource && severity(m) > 0));
    return sources.reduce((worst, m) => (severity(m) > severity(worst) ? m : worst), sources[0]) || Modules.base();
  }

  async function pollHealth() {
    window.PageRecovery?.checkVersion();
    const dot = document.getElementById("hdot");
    const txt = document.getElementById("htext");
    const generation = renderGeneration;
    const route = parseRoute(), owner = healthOwner(route);
    const { title, poll } = owner.health;
    const source = owner.health.source || (!route.module && owner.health.homeSource);
    if (source) {
      const scope = owner.health.label || owner.label();
      const zh = I18n.getLocale() === "zh";
      const health = state.sourceHealth?.[source];
      const tone = !health ? "" : health.state === "ok" ? "green" : SEVERITY[health.state] === 3 ? "red" : "yellow";
      const label = !health ? (zh ? "读取中…" : "Loading…")
        : { ok: zh ? "正常" : "healthy", partial: zh ? "部分缺失" : "partial", stale: zh ? "数据陈旧" : "stale",
          error: zh ? "采集失败" : "failed", unavailable: zh ? "读取失败" : "unavailable",
          waiting: zh ? "等待采集" : "waiting", disabled: zh ? "未启用" : "disabled" }[health.state] || health.state;
      dot.className = "dot " + tone;
      txt.replaceChildren(...[
        UI.el("span", { class: "health-count" }, [scope + " " + label]),
        health?.ts ? UI.el("span", { class: "health-age" }, [UI.ago(Math.floor(health.ts))]) : null].filter(Boolean));
      dot.parentElement.title = title ? title() : scope + (zh ? " 采集状态" : " collection status");
      return;
    }
    try {
      const health = await poll();
      if (generation !== renderGeneration) return;
      dot.className = "dot " + health.tone;
      txt.replaceChildren(...health.text);
      dot.parentElement.title = health.title;
    } catch (e) {
      if (generation !== renderGeneration) return;
      dot.className = "dot red"; txt.textContent = I18n.t('service_unreachable');
      dot.parentElement.title = txt.textContent;
    }
  }

  async function init() {
    I18n.init();
    state.theme = localStorage.getItem("gpumon.theme") === "light" ? "light" : "dark";
    applyTheme();
    // 各模块在启动时自行探测是否启用；探测失败只影响该模块。
    const [meta] = await Promise.allSettled([API.meta(), ...Modules.all().map(async (m) => m.init?.())]);
    const config = meta.value;
    const windows = config?.windows;
    state.meta = {
      ...config,
      windows: Array.isArray(windows) && windows.length && windows.every(w => typeof w === "string")
        ? windows : ["1h", "24h", "7d"],
      capacity_groups: Array.isArray(config?.capacity_groups) ? config.capacity_groups : [],
    };
    // 把"算力域 → 色带"映射交给 Palette，之后所有身份色都按 inventory 配置走
    UI.Palette.setGroups(state.meta.capacity_groups);
    // 恢复保存的时间窗，默认 24h
    const savedWindow = localStorage.getItem("gpumon.window");
    if (savedWindow && state.meta.windows.includes(savedWindow)) {
      state.window = savedWindow;
    } else if (!state.meta.windows.includes(state.window)) {
      state.window = state.meta.windows[1] || state.meta.windows[0];
    }
    buildLangSwitch();
    buildThemeSwitch();
    buildWinSwitch();
    updateDemoBanner();
    const interactive = Modules.all().map((m) => m.interactive).filter(Boolean).join(", ");
    for (const event of ['input', 'change', 'click']) document.getElementById('view').addEventListener(event, e => {
      if (event !== 'click' || e.target.closest(interactive)) interaction++;
    }, true);
    // 设置 navRank 文字
    document.getElementById("navRankText").textContent = I18n.t('user_ranking');
    window.addEventListener("hashchange", render);
    window.addEventListener("resize", () => charts.forEach((c) => { try { c.resize(); } catch (e) {} }));
    document.getElementById("title").onclick = () => go("/");
    // 在排行页再点一次返回所在模块的总览。
    document.getElementById("navRank").onclick = () => {
      const { module, view, params } = parseRoute();
      const ranking = module?.ranking;
      if (ranking) go(ranking.active(view, params) ? entryPath(module) : ranking.path);
    };
    // 点状态灯：由快照写入状态的模块展开页面上的数据来源，页面上没有则先进入该模块；其余回到模块总览。
    document.querySelector(".health").onclick = () => {
      const module = healthOwner(parseRoute());
      const sources = module.health.sourcesId && document.getElementById(module.health.sourcesId);
      if (sources) { sources.open = true; sources.scrollIntoView({ behavior: "smooth", block: "start" }); }
      else go(entryPath(module));
    };
    redrawChartsWhenFontsReady();
    await render();
    pollHealth();
    setInterval(pollHealth, 15000);
  }

  return { state, go, overviewPath, crumb, render, refreshFailed, setSourceHealth, onResize, buildLangSwitch, buildThemeSwitch, buildWinSwitch, updateDemoBanner, init };
})();

document.addEventListener("DOMContentLoaded", () => {
  GM.init().catch(error => { console.error(error); window.PageRecovery?.show(); });
});
