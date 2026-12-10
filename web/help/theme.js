// 文档占位页跟随站点的主题和语言：读站点保存的选择（与 app.js、i18n.js 同一组键）。没选过时和站点一样，
// 主题用深色、语言用中文；浏览器不让读本地存储时，主题按系统的深浅色偏好，语言按浏览器语言。
// 脚本没运行时两种语言都显示。
(function () {
  const body = document.body;
  let theme, locale;
  try {
    theme = localStorage.getItem("gpumon.theme") === "light" ? "light" : "dark";
    locale = localStorage.getItem("gpumon.locale") === "en" ? "en" : "zh";
  } catch {
    theme = window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    locale = /^zh\b/i.test(navigator.language || "") ? "zh" : "en";
  }
  body.dataset.theme = theme;

  const apply = () => {
    body.dataset.locale = locale;
    document.documentElement.lang = locale === "en" ? "en" : "zh-CN";
    document.title = body.dataset[locale === "en" ? "titleEn" : "titleZh"] || document.title;
  };
  apply();
  document.addEventListener("DOMContentLoaded", () => {
    for (const link of document.querySelectorAll("[data-switch-locale]")) {
      link.addEventListener("click", event => {
        event.preventDefault();
        locale = link.dataset.switchLocale === "en" ? "en" : "zh";
        try { localStorage.setItem("gpumon.locale", locale); } catch { /* 只在本页切换 */ }
        apply();
      });
    }
  });
})();
