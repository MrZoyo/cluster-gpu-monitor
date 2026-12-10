# v0.7.0：新外观与可选 Slurm 监控（拉取或推送）

2026-12-10 发布。

本版汇总 v0.6.7 标签之后的两项主要变化：整站换成新外观；新增可选 Slurm 模块，Monitor 可以拉取集群侧
只读采集服务的快照，也可以接收集群主机推送的数据。Slurm 默认关闭；没有 `config/slurm.toml` 的安装只会
看到新外观，裸金属与 PAI 的页面结构、接口和数据都不变。

- **新外观**：每个区块是带细框、顶部一道墨线的方角版面，间距按统一的尺度。数字是页面的主角：标签在上，
  等宽数字在下，“30 / 64”的分母和百分号更小更淡。数字与拉丁字母使用 IBM Plex Mono（随站点提供三个
  Latin 子集 woff2，OFL 许可），中文仍用系统字体；图表文字同样使用这套字体，图例只列页面画出的内容。
  浅色主题换成暖色纸面和更清晰的利用率色带。启用 PAI 或 Slurm 时，首页按资源放卡片：PAI 与裸金属
  并排，Slurm 集群在下面一排；只启用裸金属时没有首页，和以前一样。主机页以主机名开头，每张卡一条细线；
  窄屏上的主机页和卡片页不再横向滚动。
- **Slurm 页面**：分总览、节点、作业，以及按需开启的已完成作业和排行。总览左侧是按物理分组的逐卡热图
  （超过 24 台节点时换成紧凑方格），右侧作业面板把运行和排队作业画成方格，一格一张卡，指到作业会标出
  它的节点和卡；作业列比一屏长时热图停在屏幕上，加速卡分配趋势横跨在两栏下面。节点和作业可下钻，单卡
  和作业有各自的曲线；已完成作业有结束状态条、按用户分道的时间线和按天分组的列表；排行按用户和 Account
  统计本周、上周的卡时。可选的闲置判断给出“闲置告警”和“达到取消阈值”两档，只在网页上显示。每个集群
  可配置四个文档链接，默认指向随站点提供的说明页 `help/cluster.html`。
- **拉取模式**：集群侧只读采集服务读取 `scontrol`、`squeue` 和可选的 `sacct`，经 SSH 读取 NVIDIA 或 PPU
  的逐卡指标，按配置的 GRES 槽位映射归属到作业；Monitor 侧采集进程拉取它的快照，写入独立的 `slurm.db`。
  Web 只读这个库，刷新页面不会查询 Slurm。
- **推送模式**：集群只能出站、跑不了采集服务时，由登录机等主机运行
  `contrib/slurm-push/gpumon_slurm_push.py`（单文件、只用标准库）。它只发送解析需要的字段，命令行、
  工作目录、脚本和环境变量不出集群，用共享密钥做 HMAC 签名后 POST 到 `/ingest/slurm/<集群 id>`。
  Monitor 侧采集进程在回环端口接收，先验签再解压，用与采集服务相同的解析函数生成快照。站点已有的逐卡
  数据可按 GRES 设备序号整理成摘要随同发送，不需要 UUID 映射。发送端的 User-Agent 是
  `gpumon-slurm-push/1`，因为有的 CDN 会直接拒收 Python 默认的客户端名；被拒时会报出应答的服务器。
  附带把查询和发送分给两个账号的 systemd 示例。
- **繁忙队列**：作业多于发送端的 `max_job_rows`（默认 5000）时不再失败。占卡的作业全部保留，其余按优先级
  省略，并发送整个队列的运行、排队总数；页面和趋势按总数计数，并写明只列出了其中多少个。记账超过
  5000 条已结束分配时同样先留分到卡的。发送前按 Monitor 的各项上限自查，不发会被拒收的信封。
- **没有显存的卡指标**：`card_memory = false` 的集群在悬停提示、表格、曲线和图例中都不显示显存；
  `idle_uses_memory = false` 时闲置只看计算利用率。闲置计时只用每张卡新鲜、此前未计入过的样本，
  `interval_s` 可设置集群自己的快照间隔（如推送间隔）。
- **接收端的上限**：线上正文 2 MiB、解压后 8 MiB、时间戳与本机时钟差 ±120 秒、同时读取 4 个连接，
  作业展开的节点名、卡序号和 JSON 结构在生成快照前都有上限。签名验过之前的拒绝按轮询周期汇总记一行日志。
- **模块与局部故障**：页面外壳和首页按登记表拼装各平台；一个模块的卡片或启动检查出错只影响它自己，
  后端模块挂载失败只记录日志并保持关闭。PAI 总览改为按名称读取当前轮次和相关来源，保留期内的旧任务
  再多也不会把当前轮次挤出页面。
- **在线示例**：新增三个虚构 Slurm 集群，其中 64 节点集群按推送模式构造（卡指标无显存，省略了部分排队
  作业并按总数计数）；文档占位页改为面向集群用户的说明，跟随站点的主题和语言。

详见 [Slurm 指南](SLURM.md)、[配置参考](CONFIGURATION.md#slurmtoml可选-slurm)、
[部署指南的 Slurm 推送入口](DEPLOYMENT.md#65-可选slurm-推送入口)与[接口说明](API.md#slurm-接口)。

**升级说明**：裸金属和 PAI 没有数据库结构变化，运行时依赖不变；锁文件中只有开发依赖 certifi 升到
2026.11.20（Dependabot 提醒，由 httpx 引入）。现有安装升级后不需要改配置：没有 `config/slurm.toml` 时
Slurm 保持关闭，不注册 `/api/slurm/*`，也不需要额外的进程或端口。本版同时改了后端和前端，须按后端流程
升级并重启 Web 与采集器，不能只做无重启的前端资源发布。要启用 Slurm，先装好 Monitor 侧采集进程和
`config/slurm.toml`，再重启 Web。发布标签不会自动升级生产实例。

**兼容性**：

- Slurm 模块面向 Slurm 26.05（`data_parser/v0.0.45`），集群侧客户端版本须与集群一致。节点、分区和记账的
  解析已用真实 26.05 输出核对；推送模式（PPU 逐卡摘要）已在一个真实集群上运行；拉取模式经 SSH 的卡指标、
  UUID 映射和 NVIDIA 适配目前只有构造样本测试，启用 MIG 的卡未做适配。
- 推送发送端在 Python 3.6 及以后的系统 Python 上运行，不需要安装任何包；Monitor 仍需要 Python 3.12+。
  两端时钟差须在 ±120 秒以内，接收端只监听回环地址，需要反向代理转发。
- 拉取模式的节点探测需要 Bash、`timeout` 和 `flock`。超时后探测脚本会自己结束整个进程组，所以 Ubuntu
  25.10 起默认的 Rust coreutils `timeout`（超时只结束直接子进程）也能用，不会再留下占着锁的设备查询（卡在内核里的调用除外）。

## English

Released on 2026-12-10.

This release collects two main changes since the v0.6.7 tag: a new look for the whole site, and an
optional Slurm module. The Monitor either pulls snapshots from a read-only source service on the
cluster side or receives data pushed from a cluster host. Slurm is off by default; an
installation without `config/slurm.toml` sees only the new look, and bare-metal and PAI pages,
APIs and data stay as they were.

- **New look:** every block is a square-cornered sheet with a thin frame and one ink rule along the
  top, spaced on one scale. Figures lead: label above, monospaced number below, with the
  denominator of "30 / 64" and the percent sign smaller and lighter. Numbers and Latin text use IBM
  Plex Mono (three Latin-subset woff2 files shipped with the site under the OFL); Chinese text
  keeps the system fonts. Charts use the same font, and legends list only what the page draws. The
  light theme gets a warmer paper and a clearer utilization scale. With PAI or Slurm enabled, the
  home page has a card per resource: PAI and bare metal side by side, the Slurm clusters in a row below; with bare
  metal alone there is no home page, as before. A host page opens with the host name and draws one
  thin line per card; host and card pages no longer scroll sideways on phones.
- **Slurm pages:** Overview, Nodes and Jobs, plus Finished jobs and Ranking when enabled. The
  overview has a per-card heatmap by hardware group on the left (compact squares above 24 nodes)
  and, on the right, a job panel that draws running and queued jobs one square per card; pointing
  at a job marks its nodes and cards. When the job column is longer than the screen the heatmap
  stays on screen, and the accelerator allocation trend runs below both columns. Nodes and jobs
  drill down, with curves per card and per job. Finished jobs come with a bar of end states, a
  timeline with a lane per user and a list grouped by day; the ranking sums card-hours by user and
  account for this week and last week. Optional idle tracking shows two levels, "Idle warning" and
  "At cancellation threshold", on the page only. Each cluster can name four doc links; by default
  they point at `help/cluster.html`, a page shipped with the site.
- **Pull mode:** a read-only source service on the cluster side reads `scontrol`, `squeue` and an
  optional `sacct`, reads NVIDIA or PPU card metrics over SSH and attributes cards to jobs through
  a configured GRES slot mapping. The Monitor-side collector pulls its snapshot into a separate
  `slurm.db`. Web only reads that database; a page refresh never queries Slurm.
- **Push mode:** when the cluster can only connect outward and cannot run the source service, a
  login node or similar host runs `contrib/slurm-push/gpumon_slurm_push.py` (one file, standard
  library only). It sends only the fields the parser needs, keeping command lines, working
  directories, scripts and environment inside the cluster, signs the envelope with a shared-secret
  HMAC and POSTs it to `/ingest/slurm/<cluster-id>`. The Monitor-side collector receives it on a
  loopback port, checks the signature before decompressing anything, and builds the snapshot with
  the same parsing functions as the source service. Per-card readings the site already has can be
  sent along as a digest keyed by the GRES device index, with no UUID mapping. The sender names
  itself `gpumon-slurm-push/1` in its User-Agent, since some CDNs reject Python's default client
  name, and a refusal names the answering server. Example systemd units split querying and sending
  between two accounts.
- **Busy queues:** a queue longer than the sender's `max_job_rows` (default 5000) no longer fails.
  Every job holding cards is kept, the rest are left out by priority, and the whole queue's running
  and pending totals are sent; the page and the trend count by those totals and say how many jobs
  are listed. Accounting past 5000 finished allocations likewise keeps those with cards first.
  Before sending, the sender checks the Monitor's limits and never sends an envelope the Monitor
  would refuse.
- **Card telemetry without memory:** a cluster with `card_memory = false` shows no card memory in
  tooltips, tables, charts or legends; with `idle_uses_memory = false`, idle is judged by compute
  utilization alone. The idle timer uses only fresh card samples not counted before, and
  `interval_s` sets a cluster's own snapshot interval, such as its push interval.
- **Receiver limits:** 2 MiB on the wire, 8 MiB decompressed, ±120 seconds between the timestamp
  and the receiver's clock, and four connections read at once; node names and card indices that
  jobs expand to, and the JSON structure, are bounded before a snapshot is built. Refusals before
  the signature holds are summarized in one log line per poll cycle.
- **Modules and local faults:** the page shell and home page are assembled from a registry of
  platforms. A failing home card or start-up check affects only its own module, and a backend
  module that fails to mount is logged and left off. The PAI overview now reads the current round
  and its sources by name, so retained jobs can no longer push the current round off the page.
- **Live demo:** three fictional Slurm clusters, one of them a 64-node cluster shaped like a push
  cluster (card telemetry without memory, some queued jobs left out and counted by the totals).
  The placeholder doc page now speaks to cluster users and follows the site's theme and language.

See the [Slurm guide](SLURM.en.md), the [configuration reference](CONFIGURATION.en.md#slurmtoml-optional-slurm),
the [Slurm push endpoint in the deployment guide](DEPLOYMENT.en.md#65-optional-slurm-push-endpoint) and
the [API reference](API.en.md#slurm-api).

**Upgrade notes:** there is no database schema change for bare metal or PAI, and runtime
dependencies are unchanged; in the lockfile only the development dependency certifi moves to
2026.11.20 (a Dependabot alert; it comes in through httpx). Existing installations need no
configuration change: without `config/slurm.toml`, Slurm stays off, registers no `/api/slurm/*`
route and needs no extra process or port. This release changes both backend and frontend, so it
takes a backend upgrade that restarts Web and the collectors; a no-restart frontend asset release
is not enough. To enable Slurm, install the Monitor-side collector and `config/slurm.toml` first,
then restart Web. Publishing a tag does not upgrade production instances.

**Compatibility:**

- The Slurm module targets Slurm 26.05 (`data_parser/v0.0.45`); the cluster-side client version
  must match the cluster. Node, partition and accounting parsing has been checked against real
  26.05 output, and push mode (with a PPU per-card digest) runs on one real cluster. Pull-mode card
  telemetry over SSH, the UUID mapping and the NVIDIA adapter are tested against constructed
  samples only; MIG-enabled cards are not supported.
- The push sender runs on the system Python 3.6 or later and needs no packages; the Monitor still
  needs Python 3.12+. The two clocks must agree within ±120 seconds, and the receiver listens on
  loopback only, behind a reverse proxy.
- Pull-mode node probes need Bash, `timeout` and `flock`. After a timeout the probe ends its whole
  process group itself, so the Rust coreutils `timeout` that Ubuntu ships from 25.10 (which ends
  only its direct child) works too and no longer leaves a device query holding the lock (short of a call stuck in the kernel).
