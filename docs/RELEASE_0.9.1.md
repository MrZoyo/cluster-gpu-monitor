# v0.9.1 看板加载提示与重试

2026-12-17

- 只有看板自身的脚本或样式加载失败、应用无法启动时，才显示强制刷新提示。点击右侧的 × 关闭后，同一页面不会因重复报错再次弹出。
- 视图加载失败时，点击“重试”即可重新获取数据。健康检查、PAI 排行和曲线读取失败时，在对应区域显示状态。后台刷新失败时仍保留上次数据，并提示数据可能已陈旧。
- 版本更新提醒也可以关闭。后续轮询发现另一版本时会再次提醒。

从 v0.9.0 升级只需[更新前端资源](frontend-releases.md)。已打开的标签页请刷新一次以加载新脚本。后端、采集器和数据库结构均无变化。

## English

- Force-reload notices now appear only when a dashboard script or stylesheet fails to load or the app cannot start. Select × to dismiss repeat alerts until the next page load.
- Select **Retry** to load a failed view again. Health checks, PAI rankings and charts report failures in place. Background refresh failures keep the last data visible with a stale-data warning.
- You can also dismiss an update notice. Polling will prompt again when a different version becomes available.

Upgrading from v0.9.0 only requires [updating the frontend assets](frontend-releases.en.md). Reload open tabs once to load the new scripts. The backend, collectors and database schema are unchanged.
