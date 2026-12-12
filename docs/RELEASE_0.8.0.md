# v0.8.0 · 统计一致性、刷新隔离与查询性能

[English](#english) · [上一版本](RELEASE_0.7.1.md)

本版同时更新采集器、Web 后端和前端资源。升级需使用完整版本，不能只替换网页文件。

## 会影响读数的变化

- **裸金属**。总览均值和全局均值都按各卡有效观测秒数加权。比如一张卡在 300 秒内维持 100%，另一张卡
  只观测到 30 秒且为 0%，总览将显示 90.9%。悬停可查看覆盖率。未启用主机不参与均值或曲线。
  最新一轮未出现的卡不再显示旧进程。旧样本重新聚合时保留小数，单窗口和批量查询统一舍入。
- **PAI**。完整成功的空任务列表可以确认无任务，物理空闲仍需节点和 Pod 信息佐证。
  任务用量按列表的观测时间累计，任务从完整列表中消失后暂停计时。滚动排行精确回溯
  所选时长，边界小时按重叠比例估算。首页和总览统一使用运行任务调度量，调度量和申请量同时缺失时
  保持未知。原始指标开始清理后，剩余样本不再覆盖已完成的小时统计。详见 [PAI 指南](PAI.md)。
- **Slurm**。保留卡的物理分配，作业读数排除作业启动前的样本。曲线采用各集群配置的采样周期。
  本周新启动的作业不占上周排行的查询额度，跨周作业只计入相应时段。已补齐的截断不再触发提示。
  周排行分开报告最近来源健康、查询窗口覆盖和截断。旧数据缺少查询区间时，覆盖显示未知，
  即使最近一次采集成功，排行也可能显示部分覆盖。详见 [Slurm 指南](SLURM.md)。

## 运行和维护

- 首页单个来源读取失败时，该卡片保留上次数据并明确提示，其他来源继续刷新。快速切换单卡指标时只绘制
  最后选中的指标。后台刷新新增的图表支持交互。
- 总览在读取实时快照时判断在线状态。一次七窗口查询只需两次聚合查询。相同请求等待同一缓存结果时，
  只占用一个数据库查询名额。
  PAI 状态可复用采集轮次生成且仍有效的摘要。可按需启用[查询诊断](CONFIGURATION.md#查询性能与诊断)，默认关闭。
- 独立的存储查询、Slurm 解析和前端模块可分别维护，无需前端构建步骤。
  `bash scripts/test-browser.sh` 运行浏览器回归，依赖见 [CI](../.github/workflows/test.yml)。
  `uv run python scripts/benchmark_queries.py` 使用临时合成数据核对批量查询结果并测量耗时。

## 升级与回滚

1. 按[部署指南](DEPLOYMENT.md)保留前一版本并备份配置及各启用模块的数据库。原配置可以继续使用。
2. 更新 Monitor 和配套采集器。启动时为 PAI 增建 `metric_retention`，为 Slurm 增建 `accounting_ranges`。
   旧数据继续保留，不回填过去缺失的采样、记账覆盖或已过期的小时细节。
3. Slurm 推送场景先升级 Monitor，再更新发送端。如需记录记账覆盖，在新版发送端配置
   `"report_accounting_window": true`，等待下一次实际记账查询。默认关闭，兼容旧接收端。
4. 回滚时先移除发送端的上述选项及 Web 配置中新增的 `enable_query_stats`（如有），再切回配套的旧版本。
   新表可保留。历史窗口结果可能随读数规则变化。

## English

Version 0.8.0 updates the collectors, Web backend and frontend together. Use a full release for this upgrade.

- **Bare metal** uses valid observation seconds for the overview and global mean. Coverage appears in the
  tooltip. Historical series exclude inactive hosts. Current users exclude cards missing from the latest
  probe. Recomputed legacy rollups retain fractional averages. Single and batched reads use the same rounding.
- **PAI** distinguishes empty successful workload lists from missing data. Rolling windows use the requested
  duration with proportional boundary hours. Usage is measured when the workload list is read and
  pauses while a job is missing from a complete list. The home card and overview agree on allocations, including
  unknown counts. Expiring raw points cannot replace a complete hour with partial totals.
  See the [PAI guide](PAI.en.md).
- **Slurm** excludes pre-start readings from jobs and uses the configured per-cluster sampling interval.
  A job that starts this week cannot exhaust last week's ranking limit. Jobs crossing the boundary
  contribute only their overlapping time. Repaired truncations no longer trigger warnings.
  Rankings separate source freshness from reporting-window coverage and truncation. Older snapshots may
  yield unknown coverage and a partial ranking even when the most recent collection succeeded.
  See the [Slurm guide](SLURM.en.md).
- Home cards recover independently. Only the latest GPU metric selection updates its chart. Charts created
  during background refresh remain interactive. The frontend still requires no build step.
- A live read uses one SQLite snapshot. Seven historical windows share two aggregate queries. Identical
  concurrent cache misses share one database slot. The PAI collector prepares a status summary with an expiry.
  [Query diagnostics](CONFIGURATION.en.md#query-performance-and-diagnostics) are optional and off by default.
- Run `bash scripts/test-browser.sh` with the [CI test dependencies](../.github/workflows/test.yml).
  Run `uv run python scripts/benchmark_queries.py` for a synthetic local comparison.

Keep the previous release and back up configuration and all enabled databases before upgrading.
Existing settings remain valid. The PAI and Slurm writers add `metric_retention` and `accounting_ranges`
respectively. Missing observations and expired detail cannot be recovered. Upgrade Monitor before enabling
`"report_accounting_window": true` on a new Slurm push sender. This setting defaults to false. Remove it
and the optional Web setting `enable_query_stats` before reverting to older versions. The extra tables can remain.
