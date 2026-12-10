# Slurm 监控

简体中文 | [English](SLURM.en.md) | [文档目录](README.md) | [项目首页](../README.md)

Slurm 模块默认关闭。启用后，每个页面读取一个集群的快照。配置多个集群时，从 Slurm 页顶部切换。总览按物理分组显示逐卡热图，每个节点块带 CPU 和内存的分配比例；热图下面的作业面板把运行中和排队中的作业画成一块块方格，一格一张卡，指到一个作业会标出它所在的节点和卡。没分出去的卡是空心格，排队作业申请的卡是虚线格，有闲置提醒的作业所占的卡带一圈提醒色。节点超过 24 台时热图换成不写数字的小方格，读数在悬停提示里。节点与作业可下钻。作业列表默认包含 CPU-only 作业，支持按 Partition、状态和资源类型筛选。

不创建 `config/slurm.toml`，或保持 `enabled = false`，即可继续使用原有页面。此时不注册 `/api/slurm/*`，页面上也没有 Slurm 入口。修改启用状态后须重启 Web。

节点、分区和记账的解析已用一个真实 Slurm 26.05 集群的输出核对；运行中作业的逐卡归属和卡指标采集目前只有构造样本测试，整套流程尚未在真实集群上闭环验证。

## 数据链路

控制侧服务定时读取 Slurm CLI，可选采集计算节点的逐卡指标。其 HTTP API `GET /v1/snapshot` 返回最近构建的版本化快照。Monitor 侧独立进程拉取快照并写入 `slurm.db`。网页读取 Monitor 的本地数据库，页面刷新和用户并发由这份数据库承接。

每个集群运行一个采集服务进程，它只读取数据。计算节点不部署常驻程序，逐卡指标由采集服务通过 SSH 读取。

| 数据 | 来源和口径 |
| --- | --- |
| 节点与分配 | `scontrol` JSON，含加速卡、CPU 和内存（`real_memory`、`alloc_memory`）。容量按执行节点去重。已分配、未分配与 DRAIN、DOWN 等节点状态各自展示。 |
| 作业与队列 | `squeue` JSON。显示 Slurm 状态、原因、Account、Partition、QoS，以及 CPU、内存与加速卡数量；内存取自 TRES 字符串里的 `mem`。待排数组沿用 Slurm 的合并记录口径。 |
| 逐卡指标 | 采集服务对配置的节点发起 SSH 只读查询，按节点的厂商使用 `nvidia-smi` 或 `ppu-smi` 读取计算利用率和显存。没有新鲜样本的格子显示未知。 |
| 作业和物理卡 | 明确配置每台主机的 Slurm GRES 槽位到卡 UUID 映射，再匹配当轮读到的设备。NVIDIA 节点对应 `gpu` GRES，PPU 节点对应 `ppu` GRES。卡索引、用户名和作业卡数均不足以确定对应关系。 |
| 历史曲线 | 本地快照保留 24 小时。曲线支持按节点、卡或作业查询。有采集缺口时曲线断开。 |
| 已结束作业和排行 | 可选的 `sacct` 窗口查询。排行累计已结束分配在统计窗口内的卡时，按用户和 Account 展示。挂起、重复和重排记录按分配标识处理，无法安全拆分的时段显示为遗漏。 |

队列能否完整读取取决于控制侧的采集身份。`jobs_complete` 默认关闭，网页将集群作业总数保留为未知，同时展示已有记录。核对跨用户读取权限和分区范围后才设置为 `true`。历史查询权限由 SlurmDBD 单独决定。网页内的用户名沿用 `privacy.mask_users`。

## 控制侧服务

1. 在 Slurm 控制节点，或其他装有本集群 Slurm 客户端的可信主机上，用专用服务身份运行采集服务。客户端版本须与集群匹配。首版适配 Slurm 26.05 的 `data_parser/v0.0.45`。
2. 复制 [slurm-source.example.toml](../config/slurm-source.example.toml) 为私有配置。填入集群 ID、监控的 GRES 名称和采集范围。逐卡指标需要填写 `telemetry_vendor`（`nvidia` 或 `ppu`，单个节点可用 `vendor` 覆盖）、允许查询的计算节点、SSH 身份及已核对的槽位映射。NVIDIA 适配按 `nvidia-smi` 的 CSV 输出实现，尚未在真实的 Slurm NVIDIA 集群上验证；未配置映射时照常显示逐卡指标，作业归属留空。`gres_names` 需要包含该厂商对应的 GRES 名称。每个节点只按一个厂商读取，启用 MIG 的 NVIDIA 卡未做适配。节点需要 Bash、GNU coreutils 和 util-linux `flock`，以限制探测时间并避免堆叠驱动查询。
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

`idle_enabled` 默认关闭。开启后，只有完整且新鲜的逐卡观测能推进闲置计时。当前保守地将任一卡的非零计算利用率或显存用量视为使用。首个有效零用量样本须在作业启动后两个轮询周期以内才进入从未使用的 30/60 分钟分支。已经观测到使用的作业进入 60/120 分钟分支。缺测或归属冲突中断连续计时。两档状态仅供网页查看。

### 集群文档链接

Slurm 页面底部列出四个文档链接：使用说明 `guide`、排队说明 `queue`、闲置规则 `idle`、卡时口径 `accounting`。默认都指向仓库自带的占位页 `./help/cluster.html` 的对应小节。在集群下加 `[clusters.docs]` 子表即可换成自己的地址：

```toml
[clusters.docs]
guide = "https://docs.example.com/slurm/guide"
accounting = ""   # 空字符串表示不显示这一条
```

没写的键保持默认。要整体不显示，在集群里写 `docs = false`，不要再写 `[clusters.docs]`。地址只接受 `https://` 开头，或以 `./`、`/` 开头的站内路径；`//`、`http:`、`javascript:`、空白、控制字符和反斜杠在加载配置时就会报错。链接由 overview 接口的 `docs` 字段下发，每次请求读取当前配置，改了配置不用重新采集。
