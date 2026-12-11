# v0.7.1：已完成作业时间线、Slurm 页头读数与 PAI 表格列距

2026-12-11 发布。

本版只改页面，修正 v0.7.0 的 Slurm 页面在真实集群上暴露的几处问题，并把 PAI 表格里挤在一起的几列拉开。
后端、接口、配置和数据库都没有变化。

- **已完成作业的时间线**：页面此前只取最新 200 条记录，却按至少 24 小时的窗口画。短作业多的集群上
  200 条只覆盖几个小时，细条全挤在图的右边，最后一个作业稍早一些的用户不在图里。现在一次取 1000 条
  （接口上限）；时间窗跟着记录的跨度走，最短 1 小时、最长 7 天；记录被截断时从这批记录里最早的结束时间
  起，不再在左边留一段看着没人用的空白。窗口不超过四天时，零点刻度之间加整点刻度，一小时左右的窗口用
  15 或 30 分钟刻度。页头写出这批记录覆盖的时间段。
- **Slurm 总览页头**：读数与 PAI 页头对齐，由六格变为七格。新增“计算均值（作业）”，只算运行作业占着的
  卡；原来的“实测计算均值”改名“集群利用率”，是全部有读数的卡的均值，首页卡片同步改名。不到 10% 时
  留一位小数，大集群上只有几张卡在跑时不再显示成 0%。
- **没有作业却有读数的卡**：卡的读数取自稍早的一段时间，作业列表是采集那一刻的队列。作业刚结束、下一批
  还没开始时，热力图上的卡还亮着，作业面板却是空的。这类卡现在在悬停提示里说明原因，作业面板也加一行
  写出有几张；一直不消失时提示可能有调度之外的进程在用卡。
- **PAI 表格列距**：用户表、任务表和配额详情表里，“计算均值”“显存均值”与左边右对齐的数字列只隔 14px，
  表头几乎相连。现在数字列与均值列之间、两个均值列之间都更宽。任务表列多，在 1500px 以下的窗口里
  任务名一栏的上限从 420px 收到 380px，整张表不比原来宽。
- **顶栏**：裸金属的“用户排行”改为“排行”，与 PAI、Slurm 一致。
- **在线示例**：64 节点集群的已完成作业不再截到 200 条，约六百条记录全部列出，时间线画最近 7 天。

**升级说明**：本版只有 `web/` 下的静态资源、文档、演示数据和测试有变化；后端代码、依赖、配置格式和
数据库结构与 v0.7.0 相同，只有包版本号不同。从 v0.7.0 升级可以只做无重启的前端资源发布；按后端流程
升级也可以，会重启 Web 与采集器。发布标签不会自动升级生产实例。

## English

Released on 2026-12-11.

This release changes pages only. It fixes several things the Slurm pages of v0.7.0 showed on a real
cluster and separates a few crowded columns in the PAI tables. The backend, the API, the
configuration and the databases are unchanged.

- **Finished-jobs timeline:** the page asked for the latest 200 records but drew them in a window of
  at least 24 hours. On a cluster with many short jobs 200 records cover a few hours, so every bar
  sat at the right of the plot, and a user whose last job was a little older was missing. The page
  now asks for 1000 records (the API maximum). The window follows the records, one hour at least
  and seven days at most, and when the list is truncated it starts at the oldest end time in it
  instead of leaving a stretch on the left that looks unused. Windows of up to four days get clock
  ticks between the midnight ticks, and windows of about an hour get ticks every 15 or 30 minutes.
  The page head states the period the records cover.
- **Slurm overview header:** the figures now match the PAI header, seven cells instead of six.
  "Compute mean (jobs)" is new and counts only the cards held by running jobs; the former
  "Measured compute" is now "Cluster utilization", the mean across all sampled cards, and the home
  card uses the same name. Values under 10% keep one decimal, so a large cluster with a few busy
  cards no longer reads 0%.
- **Cards with a reading and no job:** card readings cover a slightly earlier period, while the job
  list is the queue at the moment of collection. Right after a job ends and before the next one
  starts, cards are still lit on the heatmap while the job panel is empty. Such cards now say why
  in their tooltip, and the job panel adds one line with their number; the tooltip also notes
  that a card which stays lit may be used by a process outside the scheduler.
- **PAI table spacing:** in the user, workload and quota-detail tables the "Compute" and "Memory"
  mean columns sat 14px from the right-aligned number column on their left, their headers almost
  touching. The gaps between the number column and the mean columns, and between the two mean
  columns, are now wider. The workload table has many columns, so below 1500px the cap on its name
  column goes from 420px to 380px and the table is no wider than before.
- **Top bar:** the bare-metal "User Ranking" link reads "Ranking", as on the PAI and Slurm pages.
- **Live demo:** the finished jobs of the 64-node cluster are no longer cut to 200; all of its
  roughly six hundred records are listed, and the timeline shows the last 7 days.

**Upgrade notes:** only the static assets under `web/`, the docs, the demo data and the tests
change. Backend code, dependencies, configuration format and database schema are the same as in
v0.7.0; only the package version differs. From v0.7.0 a no-restart frontend asset release is
enough; a backend upgrade works too and restarts Web and the collectors. Publishing a tag does not
upgrade production instances.
