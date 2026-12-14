# Slurm 监控

简体中文 | [English](SLURM.en.md) | [文档目录](README.md) | [项目首页](../README.md)

Slurm 模块默认关闭。启用后，每个页面读取一个集群的快照。配置多个集群时，从 Slurm 页顶部切换。
首页为每个集群显示 GPU 分配率、作业计算均值和运行、排队作业数。前两项下方分别显示已分配卡数 / 总卡数和全池计算均值。
Slurm 页分总览、节点、作业，以及按需开启的已完成作业和排行。总览顶部并列显示以下三个百分比，另列 CPU 和内存分配及作业数。

- **GPU 分配率**用 Slurm 已分配卡数（`allocated_gpus`）除以集群总卡数（`total_gpus`）。已分配的卡即使计算为 0% 也计入。
  卡数未知或总卡数为零时，分配率未知。未分配的卡能否立即调度还受节点状态和资源限制影响。
- **作业计算均值**只平均能唯一归属到当前作业且采样有效的卡，每张卡等权。没有可用读数时显示“—”。
- **全池计算均值**（`compute_pct`）平均所有仍在时效内的单卡计算读数，含未分配的卡。分母是实际有读数的卡数
  （`compute_sampled`）。缺测卡不补零，因此采样不全时不能直接用分配率乘作业计算均值推算。

总览左边按物理分组显示逐卡热图，每个节点块带 CPU 和内存的分配比例；右边的作业面板把运行中和排队中的作业画成一块块方格，一格一张卡，指到一个作业会标出它所在的节点和卡。作业面板比一屏长时，热图在滚动时停在屏幕上。加速卡分配趋势横跨在两栏下面。没分出去的卡是空心格，排队作业申请的卡是虚线格，有闲置提醒的作业所占的卡带一圈提醒色。节点超过 24 台时热图换成不写数字的小方格，读数在悬停提示里。节点与作业可下钻，单卡和作业有各自的曲线。作业列表默认包含 CPU-only 作业，支持按 Partition、状态和资源类型筛选。

不创建 `config/slurm.toml`，或保持 `enabled = false`，即可继续使用原有页面。此时不注册 `/api/slurm/*`，页面上也没有 Slurm 入口。修改启用状态后须重启 Web。

节点、分区和记账的解析已用一个真实 Slurm 26.05 集群的输出核对。推送模式（含 PPU 逐卡摘要和按 GRES 序号的作业归属）已在一个真实 Slurm 26.05 集群上运行。拉取模式的采集服务、它经 SSH 读取的卡指标和 UUID 映射，以及 NVIDIA 适配，目前只有构造样本测试，尚未在真实集群上闭环验证。

## 闲时占用与自动重排

在 Monitor 的 `config/slurm.toml` 中，为需要区分服务的 `[[clusters]]` 列出全部闲时 QoS 名称，例如
`idle_time_qos = ["opportunistic", "cpu-opportunistic"]`。按完整名称匹配。未配置时不划分服务。
该设置与低利用率提醒 `idle_enabled` 独立。

- 首页与总览在 GPU 分配率下方显示闲时卡数（`summary.idle_time_gpus`），已计入分配总数。作业列表不完整、占卡作业的 QoS 或分配数无法确认、节点与作业的分配总数不一致时显示“—”。排队申请不计入。
- 闲时数字和标签使用蓝色。热力图的浅蓝顶线标记唯一定位的闲时卡，底色表示计算利用率，提醒圈表示闲置告警。没有逐卡映射的闲时分配仍可计入总数。
- 点击热力图图例里的“闲时”，已定位的闲时卡会变成空心格，再点一次恢复。此操作只改变热力图，不改变分配率、作业列表或历史统计。空心格中可能有仍在使用的闲时卡，能否立即调度由 Slurm 决定。
- 节点列表显示已分配量，悬停查看总容量。节点详情在容量不同时补充总量。已分配的卡全部确认属于闲时作业时，只显示蓝色“闲时 8”这样的单个数值。混用时另标其中的闲时卡数。
- 作业列表在排队时显示申请量，分配后显示实配量。两者不同时可悬停或打开详情查看申请量。实配量未知时显示“—”。
- 作业列表可按服务和重排设置组合筛选，也可搜索 QoS。排队作业显示候选服务，常规和闲时都可接受时显示“常规或闲时”。开始分配后按实际 QoS 判断。已完成作业按每次分配的记账 QoS 标记。
- 作业旁的灰色回转箭头表示开启自动重排，关闭时不显示图标。问号表示未知，悬停可查看原因。
- 自动重排读取 `squeue` 返回的 `requeue`，表示作业是否允许重排。实际处理取决于集群策略，重排后脚本从头执行，断点恢复由应用负责。旧快照或旧发送端缺少该字段时显示未知。推送模式需同时更新发送脚本和监控端，拉取模式需更新源服务和监控端。已完成作业不从重启次数反推重排设置。

## 数据链路

控制侧服务定时读取 Slurm CLI，可选采集计算节点的逐卡指标。其 HTTP API `GET /v1/snapshot` 返回最近构建的版本化快照。Monitor 侧独立进程拉取快照并写入 `slurm.db`。网页读取 Monitor 的本地数据库，页面刷新和用户并发由这份数据库承接。

每个集群运行一个采集服务进程，它只读取数据。计算节点不部署常驻程序，逐卡指标由采集服务通过 SSH 读取。

集群里跑不了采集服务、Monitor 也连不进集群时，改用[推送模式](#推送模式)：集群主机定时把原始输出推给 Monitor，解析在 Monitor 侧完成，写进同一个 `slurm.db`。

| 数据 | 来源和口径 |
| --- | --- |
| 节点与分配 | `scontrol` JSON，含加速卡、CPU 和内存（`real_memory`、`alloc_memory`）。容量按执行节点去重。已分配、未分配与 DRAIN、DOWN 等节点状态各自展示。 |
| 作业与队列 | `squeue` JSON。显示 Slurm 状态、原因、Account、Partition、QoS，以及 CPU、内存与加速卡数量；内存取自 TRES 字符串里的 `mem`。待排数组沿用 Slurm 的合并记录口径。 |
| 逐卡指标 | 采集服务对配置的节点发起 SSH 只读查询，按节点的厂商使用 `nvidia-smi` 或 `ppu-smi` 读取计算利用率和显存。没有新鲜样本的格子显示未知。 |
| 作业和物理卡 | 明确配置每台主机的 Slurm GRES 槽位到卡 UUID 映射，再匹配当轮读到的设备。NVIDIA 节点对应 `gpu` GRES，PPU 节点对应 `ppu` GRES。卡索引、用户名和作业卡数均不足以确定对应关系。 |
| 历史曲线 | 本地快照保留 24 小时。曲线支持按节点、卡或作业查询。有采集缺口时曲线断开。 |
| 已结束作业和排行 | 可选的 `sacct` 窗口查询。一轮最多保留 5000 条已结束分配，多出时先留分到加速卡的，再留结束得晚的，省略条数见 `sources.accounting.omitted`；只要分到卡的记录都在，卡时排行不受影响。排行累计已结束分配在统计窗口内的卡时，按用户和 Account 展示。挂起、重复和重排记录按分配标识处理，无法安全拆分的时段显示为遗漏。 |

队列能否完整读取取决于控制侧的采集身份。`jobs_complete` 默认关闭，网页将集群作业总数保留为未知，同时展示已有记录。核对跨用户读取权限和分区范围后才设置为 `true`。历史查询权限由 SlurmDBD 单独决定。网页内的用户名沿用 `privacy.mask_users`。

## 控制侧服务

1. 在 Slurm 控制节点，或其他装有本集群 Slurm 客户端的可信主机上，用专用服务身份运行采集服务。客户端版本须与集群匹配。首版适配 Slurm 26.05 的 `data_parser/v0.0.45`。
2. 复制 [slurm-source.example.toml](../config/slurm-source.example.toml) 为私有配置。填入集群 ID、监控的 GRES 名称和采集范围。逐卡指标需要填写 `telemetry_vendor`（`nvidia` 或 `ppu`，单个节点可用 `vendor` 覆盖）、允许查询的计算节点、SSH 身份及已核对的槽位映射。NVIDIA 适配按 `nvidia-smi` 的 CSV 输出实现，尚未在真实的 Slurm NVIDIA 集群上验证；未配置映射时照常显示逐卡指标，作业归属留空。`gres_names` 需要包含该厂商对应的 GRES 名称。每个节点只按一个厂商读取，启用 MIG 的 NVIDIA 卡未做适配。节点需要 Bash、coreutils 的 `timeout` 和 util-linux `flock`，以限制探测时间并避免堆叠驱动查询。GNU 版和 Ubuntu 25.10 起默认的 Rust 版 `timeout` 都可以：后者超时只结束直接子进程，探测脚本会自己结束整个进程组。卡在内核里的驱动调用仍可能留下来并占着锁，在它退出之前，这台节点的探测都会因拿不到锁而失败，读数显示未知。
3. 以一个进程启动服务。默认绑定回环地址。跨主机访问可经受控代理转发 HTTPS，或由服务绑定私网地址并配置 TLS。生产的 Monitor 客户端须能验证服务端证书，Bearer token 由双方的运行环境提供。

```sh
uv run python -m gpumon.slurm.source_cli --config config/slurm-source.toml
```

后台按轮询限频，命令和输出有上限，节点遥测并发也有上限。API 请求读取已序列化的快照。首轮节点、作业和分区数据尚未齐备时返回 503。失败后保留已有数据和对应的来源时间。

## Monitor 侧

1. 复制 [slurm.example.toml](../config/slurm.example.toml) 为 `config/slurm.toml`。设置 `enabled = true`，并令集群 ID 与控制侧一致。节点分组在页面上默认叫“硬件分组”，可用 `group_label` 改成自己的叫法。它可以写普通字符串，也可以写「语言代码 → 翻译」映射，规则见[配置参考](CONFIGURATION.md#多语言自定义文案)。
2. 配置 `source_url` 和 `token_env`。离线开发可以用 `replay_file` 读取版本 1 的快照 JSON。相对路径从 `GPUMON_ROOT` 解析。用于观察实时状态的回放样本需要使用当前采样时间。
3. 先执行一轮 Monitor 侧拉取，再启动 Web 和常驻拉取进程。

```sh
uv run python -m gpumon.slurm.collector --once
uv run python -m gpumon.slurm.collector
# 另一个终端使用相同的配置和 GPUMON_ROOT
uv run gpumon web --host 127.0.0.1 --port 8848
```

Monitor 路径包括 `/api/slurm/status`、`/api/slurm/{id}/overview` 和 `/api/slurm/{id}/series`。在现有受保护的站点中访问这些路径。`history` 和 `ranking` 需要在控制侧配置非零 `accounting_lookback_hours`，再分别打开 Monitor 的 `history_enabled`、`ranking_enabled`。两者的响应都带 `timezone`，即 `ranking_timezone`，页面用它划分周和天。

`idle_enabled` 默认关闭，且只在 `jobs_complete = true` 时起作用（看不全队列就无法判断作业是否结束）。开启后，只有完整且新鲜的逐卡观测能推进闲置计时：作业的每张卡都要有样本，且样本时间比这张卡上一次计入的样本新，重复的同一份样本不算新观测；比快照时间早两个快照间隔以上的样本也不用，因为闲置时长按快照时间累计。默认保守地将任一卡的非零计算利用率或显存用量视为使用；集群设 `idle_uses_memory = false` 后只看计算利用率，显存读数缺失也不影响计时。作业的第一次有效观测（此前缺测、显示未知的轮次不算）若是零用量，且样本时间在作业启动后两个快照间隔以内，才进入从未使用的 30/60 分钟分支；推送集群按卡样本中最早的采样时间算，拉取集群按快照时间算。快照间隔默认是 `poll_interval_s`，集群可用 `interval_s` 单独设置。已经观测到使用的作业进入 60/120 分钟分支。缺测或归属冲突中断连续计时。两档状态仅供网页查看。

设备指标里没有显存的集群，设 `card_memory = false`：页面上的悬停提示、逐卡表格、曲线和图例都不显示显存，推送模式下显存为空也不算指标缺失。这类集群通常还要设 `idle_uses_memory = false`，否则闲置计时一直是未知。

### 逐卡读数和作业归属

队列确认作业已占卡时，`assigned_cards` 保留物理分配。若最近一次采样早于本次作业启动、启动时间未知或样本已过期，
overview 里该卡的 `job_sample` 为 `false`。作业计算均值、方格、详情、曲线和闲置判断均排除这笔读数。
仍在时效内的样本继续用于物理卡热图和全池计算均值。曲线接口返回集群的 `interval_s`，未配置时才用全局
`poll_interval_s`。相邻点超过两个间隔时曲线断开。

### 周排行的覆盖范围

排行响应的 `source_state` 表示最近一次记账来源的健康状态。`latest_query.omitted` 是这一轮省略的记录数，
`latest_query.card_rows_omitted` 是其中可能占卡的记录数，缺少分类时保留未知。推送端遇到任何占用 GRES
或无法确认设备数的行都会保守计入。多轮查询的时间段会重叠，同一条记录也可能已在库中。
页面单列本轮省略数，不把它累加到周榜的 `omitted` 或 `conflicts`。

采集器在 `slurm.db` 里合并有重叠的记账查询区间，保留 32 天内的区间。仅省略了确定未占卡记录的查询仍可覆盖该时段。
后续完整查询可填补缺口，补齐的截断区间不再触发截断提示。若省略行的资源字段缺值，按可能占卡处理。
页面按 `ranking_timezone` 的周一零点划分统计周。本周检查到最新记账查询时间，
上周检查到下周一零点。`coverage.state` 的 `complete` 表示查询区间连续覆盖，`partial` 表示部分覆盖，
`unknown` 表示无足够的区间证据。若来源正常但无法确认连续覆盖，排行的 `state` 返回 `partial`。
覆盖度只反映查询时间范围和截断情况，查看全部用户记账的权限仍需单独核实。

上周榜保留跨周结束的分配，只累计落在上周的卡时。完全在本周开始的分配不占上周榜的 50,000 条查询额度，
也不计入上周的冲突数。排名查询使用 SQLite 的 `json_extract` 读取旧库中的启动时间，无需改写已有作业记录。

升级时先更新 Monitor。采集器初始化时增建 `accounting_ranges` 表，Web 只读旧库时显示覆盖未知。
拉取模式的新版采集服务自动带上查询窗口。推送模式默认兼容旧 Monitor，在接收端升级后于发送端的 JSON 配置加入
`"report_accounting_window": true`，等下一次实际执行 `sacct` 后开始记录区间。旧信封和离线回放缺少窗口时不推算覆盖度。
回退接收端前去掉发送端这一配置项，缓存的窗口字段也会随之停止发送。

### 集群文档链接

Slurm 页面底部列出四个文档链接：使用说明 `guide`、排队说明 `queue`、闲置规则 `idle`、卡时口径 `accounting`。默认都指向仓库自带的占位页 `./help/cluster.html` 的对应小节。在集群下加 `[clusters.docs]` 子表即可换成自己的地址：

```toml
[clusters.docs]
guide = "https://docs.example.com/slurm/guide"
accounting = ""   # 空字符串表示不显示这一条
```

没写的键保持默认。要整体不显示，在集群里写 `docs = false`，不要再写 `[clusters.docs]`。地址只接受 `https://` 开头，或以 `./`、`/` 开头的站内路径；`//`、`http:`、`javascript:`、空白、控制字符和反斜杠在加载配置时就会报错。链接由 overview 接口的 `docs` 字段下发，每次请求读取当前配置，改了配置不用重新采集。

## 推送模式

有的集群只允许在旧版系统 Python 上运行无依赖的标准库脚本，外部也不能连进集群。这时由集群主机定时推送，Monitor 侧的采集进程接收：

- 集群主机运行 [contrib/slurm-push](../contrib/slurm-push/README.md) 里的单文件脚本（Python 3.6 起可用）。它执行与采集服务相同的 `scontrol`、`squeue` 查询和可选的 `sacct`，只保留解析需要的字段，命令行、工作目录、脚本、环境变量和输出路径都不出集群。站点已有的逐卡数据可以整理成一份摘要随同发送。
- Monitor 侧采集进程在回环地址上监听，校验签名后用采集服务的同一套解析函数生成版本 1 快照，再写入 `slurm.db`。Web 进程不参与接收，也不多出写接口。

推送内容是一个 JSON 信封（`kind = "gpumon-slurm-raw"`，`version = 1`），含 `cluster_id`、`collected_at`，`sections` 下是 `nodes`、`partitions`、`jobs`（各带 `at`、`ok`、data parser、集群名、警告、错误数和保留下来的原始记录；警告只有空队列的 `Zero jobs to dump` 保留原文，其余只以 `null` 占位）以及可选的 `accounting`（`sacct --parsable2` 原文），另有可选的 `telemetry`。很忙的集群不会因此失败：作业多于发送端的 `max_job_rows`（默认 5000，即 Monitor 的上限）时，发送端先去掉 Monitor 本来就跳过的已结束记录，再按顺序保留：占着设备且不在排队的作业（全部保留）、申请设备的排队作业、其他不在排队的作业、其他排队作业，同类按作业号从小到大；省略的条数随 `jobs` 部分的 `omitted` 发来，同时带上整个队列的运行和排队总数（`running_total`、`pending_total`），进入快照和 overview 接口（`sources.jobs.omitted`、`running`、`pending`），页面和曲线上的运行、排队作业数按总数显示，总览和作业页提示“作业太多，只列出 N 个中的 M 个；占卡的作业都在”。占设备的作业都在，所以逐卡归属和闲置判断照常有效；只有这些作业本身就超过上限时，`jobs` 部分才按失败发送。发送前，发送端还按 Monitor 的各项上限（8 MiB JSON、2 MiB 压缩后、JSON 值的个数、快照大小的上界 8 MiB）自查，超出时继续按同样的顺序省略作业，不会发出 Monitor 会拒收的信封。`ok` 为 false 的部分记为采集失败，若还带着发送端保留的上次记录，记录照用，没有记录时这一部分为空并标为失败；节点、作业、分区三部分缺任何一个，整次推送都被拒绝，已有快照保留。逐卡摘要里的 `index` 就是 `telemetry.gres` 这一 GRES 的 Slurm 设备序号，作业的 `gres_detail` 序号直接对应到卡，不需要 UUID 映射表；同一张卡被两个作业认领时，两边都不归属。每一轮都必须先取逐卡摘要、再查询队列：`sampled_at` 比 `jobs` 部分的 `at` 晚 5 秒以上的卡，读数照常显示，但不归属任何作业，因为它可能已属于这份队列里还没有的作业。

请求是 `POST /ingest/slurm/{cluster_id}`，正文为 JSON，可用 gzip 压缩。请求头 `X-Gpumon-Timestamp` 是 Unix 秒，`X-Gpumon-Signature` 是 HMAC-SHA256（共享密钥，`"{timestamp}\n{cluster_id}\n{正文按发送原样计算的 SHA-256 十六进制}"`）的十六进制值。发送端的 `User-Agent` 是 `gpumon-slurm-push/1`：有的 CDN 会直接拒收 Python 默认的客户端名。Monitor 先验签再解压和解析；时间戳与本机相差超过 120 秒（两端时钟须在 ±120 秒以内；时钟偏差和密钥不对都回 401）、`collected_at` 不比已存快照新（409）、超过 150 秒的未来时间、线上正文超过 2 MiB 或解压后超过 8 MiB（413）都会被拒绝。所有作业的节点列表合计最多展开 65536 个节点名（64 × 1024，足够 5000 个作业各占六台节点，或 32 个作业各占满 1024 台），所有作业持有的卡序号合计最多 262144 个（1024 台 × 256 张，一张卡同一时刻只属于一个作业）；任一项超出时在生成快照之前就以 413 拒绝，并在日志里写明是哪一项。这两项上限只用于推送；采集服务读的是自己的控制器，不受限制。解析 JSON 之前，Monitor 先数一遍字符串以外的数组、对象和逗号，超出最大合法信封所需（按 1024 个节点、5000 个作业、128 个分区和逐卡摘要上限推算）也以 413 拒绝。逐卡摘要合计最多 16384 张卡，超出时整次推送 422（发送端会先把它按失败发送）。主机列表、GRES、TRES 等原始字符串超过 16384 个字符时按无法解析处理，不再拆分。成功返回 204。

Monitor 侧配置（每个集群三选一：`source_url`、`replay_file`、`inbox = true`）：

```toml
inbox_host = "127.0.0.1"   # 只接受回环地址
inbox_port = 9897

[[clusters]]
id = "example-slurm"
name = "Slurm"
inbox = true
secret_env = "GPUMON_SLURM_PUSH_SECRET"   # 存放共享密钥的环境变量，至少 32 字节
gres_names = ["gpu", "ppu"]
group_feature_prefix = ""
jobs_complete = false
card_memory = true
idle_uses_memory = true
interval_s = 120   # 推送间隔（秒）；不写则用 poll_interval_s
```

`gres_names`、`group_feature_prefix`、`jobs_complete` 的含义与采集服务配置相同，只对推送集群生效。有推送集群时，常驻采集进程自动开始监听；`--once` 只拉取 `source_url` 和 `replay_file` 集群，只有推送集群时直接报错退出。某个推送集群超过 `stale_after_s` 没有成功推送，采集进程把它标为失败。签名验过之前就被拒的请求（401、404、411、413 等）不逐条记 WARNING，每个轮询周期汇总一行；验签之后的拒绝照常逐条记录。`interval_s` 设成该集群的推送间隔（30 到 900 秒，300 秒也可以），不写则用 `poll_interval_s`：闲置计时把超过两个间隔的空档当作中断，`stale_after_s` 也至少是它的两倍。推送的卡样本可以比上一次推送还早（例如每 120 秒推送、样本已有 130 秒），只要比这张卡上次计入的样本新，就算新观测。

接收端口不要直接暴露。接收端同时最多读取 4 个连接的请求，再多的连接直接回 503 并关闭；解压、校验、解析和写库一次只处理一份信封。这样一个慢速客户端只占一个名额，但占满 4 个名额仍能挡住正常推送，所以前面的反向代理必须：

- 只把 `POST /ingest/slurm/*` 转发到这个回环端口，其余路径和方法一律不转发；
- 先完整缓冲请求体，收齐后再转发，不能边收边转；
- 把请求体上限设为 2 MiB；
- 给请求头和请求体的读取设超时；
- 按来源地址限制请求频率和并发连接数。

以 nginx 为例（主机名为占位）：

```nginx
# In the http block: per-address rate and connection limits for the push path.
limit_req_zone $binary_remote_addr zone=slurm_push:1m rate=10r/m;
limit_conn_zone $binary_remote_addr zone=slurm_push_conn:1m;

server {
    listen 443 ssl;
    server_name monitor.example.com;
    client_header_timeout 10s;

    location ~ ^/ingest/slurm/[A-Za-z0-9][A-Za-z0-9_.-]*$ {
        limit_except POST { deny all; }
        limit_req zone=slurm_push burst=5 nodelay;
        limit_conn slurm_push_conn 2;
        client_max_body_size 2m;
        client_body_buffer_size 2m;
        client_body_timeout 10s;
        proxy_request_buffering on;
        proxy_pass http://127.0.0.1:9897;
        proxy_send_timeout 10s;
        proxy_read_timeout 30s;
    }
}
```

## 生产部署

仓库自带的 systemd 单元和 Compose 只运行裸金属服务。和 PAI 一样，Slurm 的 Monitor 侧采集进程由部署方另行安装；
同一个进程负责拉取（`source_url`）和接收推送（`inbox = true`）。部署时应：

- 用独立的无登录服务账号运行 `python -m gpumon.slurm.collector`，`GPUMON_ROOT` 和 `GPUMON_SLURM_CONFIG` 与 Web 相同。
  `db_path` 可写绝对路径，放在独立数据目录（例如 setgid 的 `/var/lib/gpumon-slurm`，属组为 Web 所在的组）；
  UMask 0027 让 Web 能读库、WAL 和 SHM。一个数据库同时只能有一个采集进程，第二个会报错退出。
  采集进程运行期间一直开着写连接，WAL 和 SHM 因此保留。最后一个读写连接关闭时（例如采集进程正常退出、`--once`
  跑完），SQLite 会删掉这两个文件，只读的 Web 无法重建，Slurm 接口返回 503，直到采集进程再次运行。
- 共享密钥（`secret_env`）或 Bearer token（`token_env`）只注入采集进程，例如 root 0600 的 `EnvironmentFile`；Web 不需要它们。
- 只有推送集群时，接收进程只在回环地址上收请求，不需要任何出站连接，可以再加 `IPAddressDeny=any`、`IPAddressAllow=localhost`；
  拉取集群需要能连到采集服务。
- 按集群规模设内存上限：空闲进程约 45 MiB；解析上限附近的信封（1024 节点、5000 个作业）时峰值约 250 MiB。几十台节点的集群远低于此。
- Web 在启动时按配置决定是否注册 Slurm 路由，所以先放好 `config/slurm.toml` 再重启 Web；之后每个请求读当前配置，
  改文档链接这类设置不用重启。回滚到不含 Slurm 的旧版时，停掉 Slurm 采集进程，保留数据库和配置。
- 推送入口用反向代理转发，Caddy 的写法见[部署指南](DEPLOYMENT.md#65-可选slurm-推送入口)，nginx 的写法见上一节。

```ini
# /etc/systemd/system/gpumon-slurm-collector.service（示例，按自己的布局改路径）
[Unit]
Description=GPU Monitor Slurm collector
After=network.target

[Service]
Type=simple
User=gpumon-slurm
Group=gpumon
WorkingDirectory=<ROOT>/current
Environment=GPUMON_ROOT=<ROOT>
Environment=GPUMON_SLURM_CONFIG=<ROOT>/config/slurm.toml
# GPUMON_SLURM_PUSH_SECRET=... 或 GPUMON_SLURM_SOURCE_TOKEN=...；root 0600
EnvironmentFile=/etc/gpumon-slurm/collector.env
ExecStart=<ROOT>/current/.venv/bin/python -m gpumon.slurm.collector
Restart=on-failure
RestartSec=30
UMask=0027
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/gpumon-slurm
MemoryMax=384M

[Install]
WantedBy=multi-user.target
```
