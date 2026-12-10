// 文档占位页跟随站点主题：读站点保存的选择（与 app.js 同一个键），没选过时和站点一样用深色；
// 浏览器不让读本地存储时，按系统的深浅色偏好。
(function () {
  let theme;
  try {
    theme = localStorage.getItem("gpumon.theme") === "light" ? "light" : "dark";
  } catch {
    theme = window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  document.body.dataset.theme = theme;
})();
