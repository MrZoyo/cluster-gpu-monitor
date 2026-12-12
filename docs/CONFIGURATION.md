# 配置参考

简体中文 | [English](CONFIGURATION.en.md) | [文档目录](README.md) | [项目首页](../README.md)

本文是字段手册。第一次运行先看 [README 快速开始](../README.md#快速开始)；采集与指标口径见
[架构与设计取舍](ARCHITECTURE.md)，生产安装见[部署指南](DEPLOYMENT.md)。

裸金属监控使用以下两个私有配置文件（`.gitignore` 已排除）：

| 文件 | 管什么 | 改完要做什么 |
| --- | --- | --- |
| `inventory.yaml` | 有哪些机器、怎么分组、怎么显示 | `systemctl restart gpumon-collector`（退役机器再加 `gpumon-web`） |
| `settings.toml` | 采集周期、保留天数、端口、隐私 | 重启对应服务（采集参数→collector，端口→web） |

可选 PAI 使用独立的 `config/pai.toml`，不加入 `settings.toml`。启用方式、字段与默认值见 [PAI 配置](PAI.md#配置)。`gpumon config-check` 校验裸金属配置；PAI 在采集器启动时单独校验。

可选 Slurm 同样使用独立的 `config/slurm.toml`，字段见下文 [slurm.toml](#slurmtoml可选-slurm)。

先从样例复制：

```bash
cp config/inventory.example.yaml config/inventory.yaml
cp config/settings.example.toml config/settings.toml
uv run gpumon config-check          # 任何改动后都先跑这个
```

`config-check` 会把最终生效的算力域、色带分配、每个集群的标签、每台机的期望卡数
全部打印出来。**配错了在这一步就能看见**，不用等网页。

---

## inventory.yaml

### 三层拓扑

层级是固定的三层，只要按这个结构填，网页、统计表、排行、配色全部自适应：

```
算力域 (capacity_group)     ← 最粗的分组，比如"自有" / "租用" / "某合作方"
  └─ 集群 (cluster)          ← 一批机器，通常同机房 / 同一批采购 / 同一个跳板
       └─ 服务器 (host)      ← 一台物理机
            └─ GPU           ← 首轮采集自动发现，不用手写
```

GPU 不需要在配置里声明——采集器第一次连上就会把卡的 UUID、型号、显存写进库。
你只需要填 `gpu_count` 作为**期望值**，用于"掉卡"检测。

### 最小可用配置

```yaml
version: 1

clusters:
  - key: my-cluster
    name: "我的集群"
    hosts:
      - { key: node-1, ssh_alias: node-1, display_name: "节点 1" }
```

没写 `capacity_groups`、没写 `capacity_group` 也能跑——会落到一个中性的兜底域
（默认叫"未分组"，名字可改，见 `defaults`）。

### 顶层字段

```yaml
version: 1                    # 配置格式版本，固定 1

defaults:
  gpu_count: 8                # 主机没写 gpu_count 时用这个
  poll_interval_s: 30         # 兼容字段；实际采集周期以 settings.toml 为准
  fallback_group_key: default     # 集群没写 capacity_group 时归到哪个域
  fallback_group_name: "未分组"    # 该兜底域在网页上的显示名
```

### 多语言自定义文案

下列字段既可写普通字符串，也可写「语言代码 → 翻译」映射：

| 位置 | 字段 |
| --- | --- |
| 标签库与内联标签 | `text`、`tooltip` |
| 算力域 | `description` |
| 集群、主机 | `note` |

语言代码应与前端 `web/js/i18n.js` 使用的 locale 一致；项目默认是 `zh` 和 `en`。
也可使用 `zh-CN` 这类带地区的代码。旧的单字符串写法完全兼容，会在所有界面语言下原样显示。

```yaml
badge_library:
  - key: self-built
    text:
      zh: "自建"                 # 第一条，也是缺少目标语言时的回退文案
      en: "Self-built"
    tooltip:
      zh: "本地自行装机"
      en: "Built locally"
```

前端先找当前 locale 的精确翻译，再找同一基础语言（如 `zh-CN` → `zh`），最后按 YAML
顺序使用第一条已有翻译。每个字段独立回退：例如 `text` 有两种翻译、`tooltip` 只写一种也能用。
映射和其中的翻译都不能为空。

### capacity_groups（算力域）

```yaml
capacity_groups:
  - key: own                  # 稳定标识，集群通过它引用
    name: "自有算力"          # 网页显示名，随便改
    sort_order: 1             # 排序，小的在前
    palette: lime             # 可选：指定色系
    description: "自购自管"   # 可选：显示在域标题下；也可写语言映射
    badges: [self-built]      # 可选：域级标签，见下面 badges 一节
```

**palette 可以不写。** 不写就按 `sort_order` 从内置色带里轮转分配，
保证每个域都有独立可辨的色系。内置八条：

| 色带 | 色调 | 色带 | 色调 |
| --- | --- | --- | --- |
| `lime` | 黄绿 → 绿 → 青蓝 | `rose` | 玫红 → 紫红 |
| `violet` | 品红 → 紫罗兰 | `teal` | 松绿 → 青 |
| `azure` | 青 → 宝蓝 | `indigo` | 靛蓝 → 群青 |
| `amber` | 琥珀 → 赭橙 | `slate` | 中性灰蓝 |

超过 8 个域也没问题：前端会按黄金角生成新色相，不会退化成一片灰。

色带内部还有两级区分：**同域的不同集群沿色带铺开色相，同集群的不同机器拉明度**。
所以一眼就能看出"这几台是一个集群的"。

> 利用率的红/橙/黄/绿/灰是**语义色**，含义固定，和算力域家族色是两套体系，互不干扰。

### clusters（集群）

```yaml
clusters:
  - key: cluster-a            # 稳定标识，历史按它关联，上线后别改
    name: "A 集群"            # 显示名，随时可改
    sort_order: 1
    capacity_group: own       # 引用上面的域 key；留空 = 兜底域
    status: active            # active（默认） / planned / retired
    note: "集群备注，显示在总览与集群页；也可写语言映射"
    badges: [...]             # 见下节
    hosts: [...]
```

### badges（自定义标签）

小胶囊标签，用来标注任何你想强调的属性。**算力域和集群都能挂**，写法完全一样
（主机不支持）。

推荐做法：把标签定义在顶层的 `badge_library` 里，各处只写 key 引用。这样
「自建」这类会出现在多个地方的标签只定义一次，改文案/tooltip 时所有引用处一起变。

```yaml
badge_library:
  - key: self-built
    text: "自建"                       # 必填；也可写语言映射
    mark: "◆"                          # 可选：前缀符号
    tone: cyan                         # 可选：cyan/gold/green/violet/neutral
    tooltip: "本地装机，账号自助申请"    # 可选：悬停说明；也可写语言映射
  - key: infiniband
    text: "InfiniBand"
    tone: green

capacity_groups:
  - key: own
    name: "自有算力"
    badges: [self-built]               # 算力域挂标签

clusters:
  - key: cluster-a
    name: "A 集群"
    badges: [self-built, infiniband]   # 集群引用同样两枚，取到的是同一份定义
```

只在一处用到的标签不必进库，直接内联；两种写法可以混着写，顺序按声明顺序：

```yaml
    badges:
      - self-built                                    # 库引用
      - { text: "ROCm", tone: gold, tooltip: "需要 ROCm 版框架" }   # 内联
```

- 一个域/集群可挂任意多枚，**超过 3 枚自动折叠成 `+N`**，悬停展开完整列表。
- `tone` 只接受这五个预设名，不接受任意 CSS 色值——这是有意的，防止标签色和
  利用率语义色/算力域家族色撞在一起。
- 引用了库里没有的 key 会在启动时报错并列出可选值，不会静默把标签丢掉。

> **从 v0.3.0 前的配置升级**：`configured_by: "运维组"` 已移除。它原本自动合成一枚
> `◆ 运维组 配置`。改成库里定义一枚、集群 `badges` 引用它即可；老字段留着会在启动时
> 报错并提示改法（不静默忽略，否则那枚标签会无声消失）。

### hosts（服务器）

```yaml
    hosts:
      - key: node-1                    # 稳定标识，历史按它关联，上线后别改
        ssh_alias: my-node-1           # ~/.ssh/config 里的别名
        display_name: "节点 1"         # 显示名，随时可改
        gpu_count: 8                   # 期望卡数，缺省取 defaults
        status: active                 # active（默认） / planned / retired
        vendor: amd                    # 可选；已知厂商时填写可跳过首次自动探测
        note: "待接入主机的悬停备注；也可写语言映射"
        meta:
          gpu_model: "AMD Instinct MI300X"   # 待接入占位卡上显示的型号
```

**必填字段**：`key`、`ssh_alias`、`display_name`。其余都有默认值。

`key` 和 `ssh_alias` 的分工很关键：

- **`key` 是历史的锚点**，库里所有采样都挂在它上面，**永远不要改**。
- **`ssh_alias` 是怎么连上去**，可以随时改。换部署机、加跳板、改 IP，
  只改 ssh config 和这个字段，`key` 不动 → **历史曲线连续不断**。

**跨网段 / 内网机器怎么接**：在部署机的 `~/.ssh/config` 里用 `ProxyJump` 声明跳板，
`inventory.yaml` 只写内网机器的别名。采集器执行 `ssh <别名>` 时 ssh 会自动走跳板。

```sshconfig
# ~/.ssh/config（部署机上，采集器用户的配置）
Host my-bastion
  HostName 1.2.3.4
  User root

Host my-node-1
  HostName 10.0.1.100         # 内网地址
  User ubuntu
  ProxyJump my-bastion        # ← 真正的跳板声明在这里
```

然后 `inventory.yaml` 里直接写 `ssh_alias: my-node-1`，不需要额外字段。

**`meta.gpu_model` 什么时候需要写**：只在 `status: planned` 待接入占位时需要——
因为机器还连不上、采不到数据，占位卡要显示"8 张 NVIDIA H100"就得从 `meta` 读。
正常在线机器的型号来自采集（`nvidia-smi -L` / `rocm-smi --showproductname`），
存进数据库后就算 `meta` 没写、机器离线了，网页照样显示型号——只要它活着时被采集过至少一次。

### status 的三个值

| 值 | 采集器 | 网页 | 数据库 | 用在什么时候 |
| --- | --- | --- | --- | --- |
| `active` | 正常探测 | 正常显示 | 正常写入 | 默认 |
| `planned` | 不探测 | 显示占位卡（灰色 `--`） | 无 | 机器还没到 / 还没拿到权限，先把位置占上 |
| `retired` | 停止探测 | 整台隐去 | **历史一行不删** | 机器退租下架 |

**退役机器不要从 inventory 里删条目。** 删了配置、库里的历史行还在，
网页反而会挂一张永久离线的幽灵卡。标 `retired` 才是正确做法：
采集器不再连它，网页各处（总览 / 集群页 / 主机页 / 健康灯 / 使用人排行）都不再出现它，
但历史数据完整保留，日后要对账随时能查。

标完 `retired` 需要重启**两个**服务：`gpumon-collector`（停止探测）和
`gpumon-web`（清掉 inventory 的缓存）。

### vendor 与 AMD

`vendor` 留空时，远端探测脚本按顺序试 `nvidia-smi` → `amd-smi` → `rocm-smi`，
哪个真能跑通就用哪个。首次成功后会持久缓存厂商；首次识别 NVIDIA 时可能额外执行
一次 `nvidia-smi -L`，AMD 主机还可能先尝试排在前面的工具。更换 GPU 厂商时应更新 inventory 的 vendor。

厂商已知且固定时，建议显式填写 `nvidia` 或 `amd`，减少目标机上的 SMI 调用。只有厂商未知、
硬件可能更换，或需要同一份 inventory 自动适配不同机器时才留空：

```yaml
      - { key: nvidia-1, ssh_alias: nvidia-1, display_name: "NVIDIA-1", vendor: nvidia }
      - { key: amd-1, ssh_alias: amd-1, display_name: "AMD-1", vendor: amd }
```

显式填写还可以避免误判，例如机器同时装有多套厂商工具，或者驱动存在但当前没有可用卡。

> AMD 支持是按 `rocm-smi` / `amd-smi` 的官方输出格式实现并用构造样本做了单测的，
> **尚未在真实 AMD 硬件上验证**。接第一台 AMD 机器时，建议先跑
> `./scripts/probe_one.sh <alias>` 看原始输出，确认 `##VENDOR` / `##AMDSMI_*` 段有内容。

---

## settings.toml

```toml
[collector]
poll_interval_s = 30        # 正常采集与主机心跳间隔
ssh_connect_timeout_s = 15   # SSH 建连超时
ssh_total_timeout_s = 20    # SSH 超时基线；GPU 阶段会加上建连与清理预算
max_concurrency = 8         # 同时 SSH 几台。机器多可以调大，注意跳板机承受能力
cpu_sample_gap_s = 1        # 远端两次读 /proc/stat 的间隔，用于算 CPU 利用率
ssh_output_limit_bytes = 4194304 # 单机单轮输出上限（最高 16 MiB），超限终止 SSH
gpu_slow_s = 15            # GPU 阶段达到此耗时后降频
gpu_timeout_s = 20         # GPU 阶段整体超时，随后最多 2 秒清理
gpu_backoff_s = 60         # 异常主机 GPU 查询的最小间隔
gpu_recover_s = 10          # 恢复必须小于此耗时
gpu_recover_count = 2      # 连续快速成功次数

[retention]
raw_days = 35               # 原始样本保留天数（最低 31 天）
rollup_5m_days = 30         # 5 分钟聚合保留天数
rollup_1h_days = 400        # 1 小时聚合保留天数

[db]
path = "data/gpumon.db"     # 相对项目根

[web]
host = "127.0.0.1"          # 反代后面就保持 127.0.0.1；要直接访问改 0.0.0.0
port = 8848
enable_docs = false          # 生产关闭 /docs、/redoc、/openapi.json
enable_gpu_summary = true   # 默认开启近期摘要 API；修改后重启 Web
max_query_concurrency = 4    # 昂贵查询并发上限
query_queue_timeout_s = 1    # 查询槽位满时排队上限；超时返回 503
query_timeout_s = 12         # 单个 SQLite 查询连接的执行上限
enable_query_stats = false   # 本机诊断接口，默认关闭
stats_cache_ttl_s = 15       # 历史统计短缓存；0 表示关闭
ranking_user_limit = 200     # 排行最多返回多少人

[privacy]
mask_users = false          # true 时使用人显示成 a***e

[backup]
enabled = true              # 是否启用定时备份（外部调度器调用 --scheduled 时检查）
keep_count = 3              # 保留最近几个备份
```

### Web 查询边界

Web 默认只同时执行 4 个昂贵统计查询；槽位满后最多等 1 秒，单个 SQLite 只读连接
最多执行 12 秒。超出任一边界会返回带 `Retry-After` 的 HTTP 503，而不是继续堆积线程和
内存。历史均值、时序和排行按 15 秒短缓存复用，排行超过 200 人时只返回前 200 名并在
响应/UI 标明截断。小规格宿主建议保留这些默认值；大部署应先在数据库副本测量，再逐项调大。

`enable_docs=false` 只关闭 FastAPI 的交互式文档和 OpenAPI JSON，不影响仪表盘 API。
开发环境需要调试接口时可显式设为 `true`。

`enable_gpu_summary=true` 默认开启近期摘要接口；设为 `false` 并重启 Web 后返回 404。
旧配置缺少此字段时仍默认开启。功能关闭时不会返回缓存数据。详见[摘要 API](API.md)。

### 备份配置

程序内部没有定时器。原生部署由 systemd timer 在每天 04:00 调度；Docker Compose 部署由
宿主的唯一外部调度器调用一次性 backup 服务。

- `enabled`: 是否启用定时备份。设为 `false` 时外部调度器仍可触发，但
  `gpumon backup --scheduled` 会安全跳过；手工 `gpumon backup` 不受影响。
- `keep_count`: 保留最近几个备份文件。默认 3 个，即最多恢复到 3 天前。

备份先由 SQLite backup API 写入同目录临时文件，通过 `quick_check`、设为 `0600`
并 fsync 后才原子改名；只有新备份成功发布后才会清理旧文件。

写入前先确认磁盘放得下整库副本：数据库与 WAL 之和再加 20%，至少额外留 256 MiB。空间不足时
报错退出（`ENOSPC`），不创建备份文件（备份目录可能已被创建），也不清理旧备份；这是即时检查，
不预留空间，磁盘很小的部署可能因此需要先腾出空间。

每次备份会尽力清理自己的临时文件。定时或手工的 `gpumon backup` 完成后，还会清掉本功能以往留下的
无主 SQLite 伴生文件（`-wal` / `-shm` / `-journal`）：只删超过一天未改动、且主文件确已不存在的。
这项残留清理不删除任何数据库主文件，包括被中断的备份留下的临时副本（`.…db.tmp`）；这类文件
超过一天未更新时，命令会列出其中符合本功能命名规则的普通文件，由操作者确认后手工处理。成品备份仍只按 `keep_count` 轮换。
维护脚本显式指定的其他目录不做残留清理。

**原生部署修改备份时间**只更新 systemd timer，避免 settings 与实际调度产生两个真相来源：

```bash
# 编辑 timer（OnCalendar 一行）
sudo systemctl edit --full gpumon-backup.timer

# 示例：改成每天早上 8 点
# OnCalendar=*-*-* 08:00:00

# 重新加载并重启 timer
sudo systemctl daemon-reload
sudo systemctl restart gpumon-backup.timer
```

手动备份：`uv run gpumon backup`（立即备份一次，按 `keep_count` 清理旧备份）。
Docker 的手工与定时命令见 [Docker Compose 指南](DOCKER.md#7-备份与定时调度)。

### 保留天数怎么定（有个坑）

三张表各管一段时间范围，查询时按窗口自动选表：

- **≤24h 的窗口**走 5 分钟聚合表
- **>24h 的窗口**走 1 小时聚合表（不碰原始表，所以长窗口也很快）
- **使用人排行扫原始 `sample_proc` 表**

最后这条是坑所在：**`raw_days` 必须 ≥ 你想用的最长时间窗 + 余量**。
现在配置下限为 31 天，默认 `raw_days = 35`，在 30 天窗口之外再留 5 天余量。
旧版配置若仍写 7/14/30 天，`config-check` 和服务启动会直接拒绝，避免“近 1 月使用人
排行”无提示地少算。升级前先把真实 `settings.toml` 调到至少 31，推荐保持 35。

`rollup_1h_days` 同理要大于最长窗口，默认 400 天留了充足余量。

### 并发与跳板

`max_concurrency` 是同时发起的 SSH 数。机器多的时候想调大，但要注意：
如果这些机器都走同一个跳板，跳板的 `MaxSessions` / `MaxStartups` 会先成为瓶颈，
表现是部分机器随机超时。稳妥做法是先小步调大（8 → 16），观察
`/api/collector/status` 里有没有新增的超时。

配置校验还要求 `max_concurrency * ssh_output_limit_bytes <= 64 MiB`，避免同时保留过多
SSH 输出。解析后每台最多保留 4096 条进程样本，整轮最多 65536 条；异常超量时优先
保留 GPU/主机指标，省略该机进程明细并在采集状态里给出告警。

## slurm.toml（可选 Slurm）

可选 Slurm 使用独立的 `config/slurm.toml`（或环境变量 `GPUMON_SLURM_CONFIG` 指向的文件），从
[slurm.example.toml](../config/slurm.example.toml) 复制。文件不存在或 `enabled = false` 时不注册 Slurm 路由。
它在 Monitor 侧采集进程启动时校验；数据链路、推送和闲置判断的细节见 [Slurm 指南](SLURM.md)。

| 顶层键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 改动后重启 Web |
| `db_path` | `data/slurm.db` | 相对路径从 `GPUMON_ROOT` 解析 |
| `poll_interval_s` | `120` | 拉取间隔，30–900 秒；也是没写 `interval_s` 的集群的快照间隔 |
| `request_timeout_s` | `8` | 拉取请求超时，1–30 秒 |
| `stale_after_s` | `480` | 多久没有新快照算陈旧，60–3600 秒；至少是 `poll_interval_s` 和每个 `interval_s` 的两倍 |
| `retention_hours` | `24` | 快照保留时长，1–72 小时 |
| `ranking_timezone` | `Asia/Shanghai` | 排行和已完成作业按这个时区划分周和天 |
| `inbox_host` / `inbox_port` | `127.0.0.1` / `9897` | 推送接收地址，只接受回环地址；有 `inbox = true` 的集群时才监听 |

每个 `[[clusters]]`（最多 16 个）：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `id`、`name` | 必填 | `id` 与采集服务或推送端一致 |
| `group_label` | “硬件分组” | 节点分组在页面上的叫法，可写[多语言映射](#多语言自定义文案) |
| `source_url` + `token_env` / `replay_file` / `inbox = true` + `secret_env` | 三选一 | 拉取采集服务 / 读回放文件 / 接收推送；`secret_env` 指向的密钥至少 32 字节 |
| `gres_names`、`group_feature_prefix`、`jobs_complete` | `["gpu", "ppu"]`、`""`、`false` | 推送集群在 Monitor 侧解析时用；拉取集群由采集服务的配置决定 |
| `card_memory` | `true` | 卡指标没有显存时设 `false`，页面不显示显存 |
| `idle_uses_memory` | `true` | 设 `false` 后闲置只看计算利用率 |
| `interval_s` | 不设 | 这个集群的快照间隔（如推送间隔），30–900 秒 |
| `history_enabled`、`ranking_enabled` | `false` | 已完成作业和排行，需要记账数据 |
| `idle_enabled` | `false` | 闲置判断，需要 `jobs_complete = true` |
| `[clusters.docs]` / `docs = false` | 占位页 | 页面底部四个文档链接，见[集群文档链接](SLURM.md#集群文档链接) |

集群侧采集服务另有 [slurm-source.example.toml](../config/slurm-source.example.toml)，推送发送端的配置见
[contrib/slurm-push](../contrib/slurm-push/README.md)。

---

## 改完之后

| 改了什么 | 要做什么 |
| --- | --- |
| 加机器 / 加集群 / 改显示名 / 改标签 | `systemctl restart gpumon-collector` |
| 标了 `retired` | `systemctl restart gpumon-collector gpumon-web` |
| 改采集参数（周期 / 超时 / 并发） | `systemctl restart gpumon-collector` |
| 改端口 / 监听地址 / 隐私开关 | `systemctl restart gpumon-web` |
| 改保留天数 | 下次自动清理生效，或 `uv run gpumon rollup-once` |
| 只改了 `web/` 下的前端文件 | 什么都不用做，刷新浏览器即可 |

验证改动生效：

```bash
uv run gpumon config-check                      # 配置层面
curl -s 127.0.0.1:8848/api/collector/status     # 每台机在线 / 卡数 / 最近错误
curl -s 127.0.0.1:8848/api/health               # 最近一次采样多久之前
```

详细行为、依赖、统计口径与升级步骤见 [GPU 响应慢时的采集保护](ADAPTIVE_PROBING.md)。

## 查询性能与诊断

使用 `gpumon web` 时，可在 `[web]` 中设置 `enable_query_stats = true`，重启 Web 后从受认证的
`GET /api/query-stats` 查看诊断。默认不注册此路由。它不属于匿名摘要，请保留反向代理认证。
旧版本会拒绝未知配置项，回滚前请删除该设置。

- `routes` 按固定路由模板保留每条最近 256 次 HTTP 请求的平均耗时和 P95（毫秒）、请求数与
  5xx 数。耗时从请求进入 Web 到响应结束，包含排队、查询和序列化。静态文件和诊断请求不计入。
- `caches` 按裸金属历史查询类别报告进程启动以来的 `hits`、`misses`、`coalesced`、当前条目数和
  正在执行的查询数。命中率分母包括上述三种请求。关闭短缓存后直接查询，不增加这些计数。
  同一时间桶内，相同查询共用首次读取，只有实际查询占用数据库并发名额。失败不入缓存。
  等待结果最多 `query_timeout_s` 秒，超时返回 503，可稍后重试。
- 仅保留进程内统计，重启清零。诊断响应不含原始 URL、查询参数、用户名、作业 ID 和 SQL。

可在开发机执行 `uv run python scripts/benchmark_queries.py --cards 64 --repeats 20`。
脚本在临时目录生成独立的聚合数据，逐项核对七次单窗口查询与批量查询，另外测量单月全局均值的耗时。
可选 8、64、128、512 卡。该测试只衡量本地查询，不代表线上并发能力。
