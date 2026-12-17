// Load before the application: this fallback must work without UI, I18n or ECharts.
window.PageRecovery = (function () {
  const script = document.currentScript.src;
  const assetRoot = new URL("../", script).href;
  const loadedVersion = script.match(/\/_frontend\/([a-f0-9]{64})\//)?.[1];
  let checkedAt = 0, checking = false;
  // Dismissals live only in this document. A later release gets its own notice.
  let dismissed = false, dismissedVersion = null;

  function isEnglish() {
    // The app may have failed before I18n.init() read the saved locale.
    try {
      const locale = localStorage.getItem("gpumon.locale");
      if (locale) return locale === "en";
    } catch (_) { /* Storage can be disabled. */ }
    return document.documentElement.lang.startsWith("en");
  }

  function message(english) {
    const platform = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "";
    const shortcut = /mac|iphone|ipad|ipod/i.test(platform) ? "Command+Shift+R" : "Ctrl+Shift+R";
    return english
      ? `The page could not load fully. Press ${shortcut} to force reload. If the problem persists, contact your administrator.`
      : `页面未能完整加载，请使用 ${shortcut} 进行强制重载刷新；如果依然不行，请联系管理员。`;
  }

  function notice(version) {
    const id = version ? "frontend-update" : "page-recovery";
    const english = isEnglish();
    const lang = english ? "en" : "zh-CN";
    let banner = document.getElementById(id);
    // Keep focus on the button across repeated failures and version polls.
    if (banner && banner.lang === lang && banner.dataset.version === version) return;
    if (!banner) {
      banner = document.createElement("div");
      banner.id = id;
      banner.className = "page-recovery";
      banner.setAttribute("role", version ? "status" : "alert");
      document.body.prepend(banner);
    }
    banner.lang = lang;
    // Never insert error details or server responses into the page.
    if (version) {
      banner.dataset.version = version;
      banner.textContent = english ? "A new frontend version is available. Reload when ready."
        : "前端已有新版本，可在方便时重载刷新。";
      const reload = document.createElement("button");
      reload.type = "button";
      reload.className = "page-reload";
      reload.textContent = english ? "Reload" : "重载刷新";
      reload.onclick = () => location.reload();
      banner.appendChild(reload);
    } else {
      banner.textContent = message(english);
    }
    const close = document.createElement("button");
    close.type = "button";
    close.className = "page-close";
    close.title = english ? "Close" : "关闭";
    close.setAttribute("aria-label", close.title);
    close.textContent = "×";
    close.onclick = () => {
      if (version) dismissedVersion = version;
      else dismissed = true;
      banner.remove();
    };
    banner.appendChild(close);
  }

  function show() {
    if (dismissed) return;
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", show, { once: true });
      return;
    }
    document.getElementById("frontend-update")?.remove();
    notice();
  }

  function refreshLocale() {
    if (document.getElementById("page-recovery")) notice();
    const update = document.getElementById("frontend-update");
    if (update) notice(update.dataset.version);
  }

  async function checkVersion() {
    if (!loadedVersion || checking || Date.now() - checkedAt < 60000) return;
    checking = true; checkedAt = Date.now();
    try {
      const response = await fetch(new URL('/api/frontend-release', location.origin), {
        credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return;
      const data = await response.json();
      if (data.protocol !== 1 || typeof data.version !== "string" || !/^[a-f0-9]{64}$/.test(data.version)) return;
      if (data.version === loadedVersion || data.version === dismissedVersion) {
        document.getElementById("frontend-update")?.remove();
      } else if (!document.getElementById("page-recovery")) {
        notice(data.version);
      }
    } catch (_) { /* A failed version check must not interrupt data refresh. */ }
    finally { checking = false; }
  }

  // Capture resource failures for this build only. Runtime errors and promise
  // rejections can come from unrelated scripts or already usable views.
  window.addEventListener("error", ({ target }) => {
    const url = target?.tagName === "SCRIPT" ? target.src
      : target?.tagName === "LINK" && target.rel === "stylesheet" ? target.href : null;
    if (url?.startsWith(assetRoot) && /^(js|vendor|css)\//.test(url.slice(assetRoot.length))) show();
  }, true);
  // A syntax error in the entry script can leave the page without an init handler.
  document.addEventListener("DOMContentLoaded", () => { if (!window.GM?.init) show(); }, { once: true });
  return { show, refreshLocale, checkVersion };
})();
