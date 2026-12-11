# Cluster GPU Monitor

简体中文 | [English](README.en.md)

<p align="center">
  <a href="https://github.com/MrZoyo/cluster-gpu-monitor/releases/tag/v0.7.1">
    <img src="docs/assets/badges/release.svg" alt="当前发布版：Cluster GPU Monitor v0.7.1">
  </a>
</p>

<p align="center">
  <a href="https://github.com/MrZoyo/cluster-gpu-monitor/actions/workflows/test.yml">
    <img src="docs/assets/badges/ci.svg" alt="GitHub Actions 测试入口">
  </a>
  <a href="https://www.python.org/">
    <img src="docs/assets/badges/python.svg" alt="Python 3.12 或更高版本">
  </a>
  <a href="LICENSE">
    <img src="docs/assets/badges/license.svg" alt="MIT 许可证">
  </a>
</p>

用一台中心机，通过 SSH 采集多台 NVIDIA / AMD GPU 服务器，把长期利用率、用户 GPU·小时和
空占情况存进 SQLite。目标节点无需安装 agent，也不要求 Slurm、Kubernetes 或 root 权限。

也可启用阿里云 PAI 监控，查看配额、节点、DSW/DLC 任务和用户用量；或启用 Slurm 监控，查看节点、
作业队列和逐卡热图。各类资源分别统计。两个模块默认关闭，不启用时保留原有裸金属页面与安装流程。
Slurm 数据可由集群侧的只读采集服务提供给 Monitor 拉取，也可由集群主机上的标准库脚本定时推送；计算节点都不部署常驻程序。

[在线演示](https://mrzoyo.github.io/cluster-gpu-monitor/) ·
[文档目录](docs/README.md) ·
[配置参考](docs/CONFIGURATION.md) ·
[原生部署](docs/DEPLOYMENT.md) ·
[Docker Compose](docs/DOCKER.md)

v0.7.1 修正 Slurm 已完成作业的时间线，Slurm 总览页头新增“集群利用率”，并拉开 PAI 表格里挤在一起的几列；只改页面。v0.7.0 换上新外观（数字使用 IBM Plex Mono），并新增可选 Slurm 监控：Monitor 拉取集群侧采集服务的快照，或接收集群主机推送的数据。
见 [v0.7.1 发布说明](docs/RELEASE_0.7.1.md)、[v0.7.0 发布说明](docs/RELEASE_0.7.0.md)与 [Slurm 指南](docs/SLURM.md)。

## 为什么用它

常见的免 agent 看板擅长展示当前进程，但不保存长期历史；Prometheus / DCGM 栈能保存历史，
却需要在每台节点部署组件；HPC 计费系统通常依赖调度器。Cluster GPU Monitor 补上了中间这块：
**免 agent 采集、长期历史和按用户名归属同时成立。**

| 方案 | 免 agent | 长期历史 | 按用户归属 | 需要调度器 |
| --- | :---: | :---: | :---: | :---: |
| 多机实时看板 | 是 | 否 | 是 | 否 |
| DCGM + Prometheus | 否 | 是 | 有限 | 否 |
| HPC 作业计费 | 否 | 是 | 是 | 是 |
| **Cluster GPU Monitor** | **是** | **是** | **是** | **否** |

适合几台到几十台自管 GPU 服务器、没有统一调度器、需要用历史数据讨论扩容的团队。
上千节点遥测、秒级告警、配额或账单结算，应使用更完整的集群监控和调度系统。

## 核心能力

- **长期利用率**：12 小时到 1 个月的滚动平均，支持总览、集群、主机和单卡下钻。
- **用户 GPU·小时**：按操作系统用户名跨机器聚合，并按算力域、集群和主机拆分。
- **空占检测**：标出占用显存但近期利用率低于 5% 的 GPU。
- **多集群拓扑**：算力域 → 集群 → 主机三层结构，支持多语言标签与备注、待接入和软退役。
- **NVIDIA 与 AMD**：支持自动探测 `nvidia-smi`、`amd-smi` 或 `rocm-smi`；已知厂商时可在
  inventory 填写 `vendor`，跳过首次额外探测。
- **可选 PAI 监控**：只读云 API，经独立 SQLite 快照展示配额、物理卡、任务曲线与 Feature / 用户周排行，区分占用 GPU 时间、计算效率及池内借用（周界可配置）；默认关闭。
- **可选 Slurm 监控**：Monitor 拉取集群侧只读服务的快照，或接收集群主机推送的签名数据；页面展示节点热图、作业与队列（CPU-only 作业同列）、分配趋势、闲置提醒、已完成作业和卡时排行。计算节点不部署常驻程序，默认关闭。
- **页面异常提示**：加载失败或前后端不兼容时，提示按操作系统使用强制刷新快捷键。
- **轻量自托管**：SQLite、FastAPI、原生 JavaScript 和本地 ECharts，无前端构建步骤。

摘要接口供脚本和 agent 查询近期 GPU 利用率，默认启用，可通过
`[web] enable_gpu_summary = false` 关闭。字段、匿名入口和调用方式见[摘要 API](docs/API.md)。

## 快速开始

中心机需要 Python 3.12+、[uv](https://docs.astral.sh/uv/) 和系统 `ssh`；目标节点需要
`bash`、`ps`、coreutils 及厂商 SMI 工具。

```bash
git clone https://github.com/MrZoyo/cluster-gpu-monitor.git
cd cluster-gpu-monitor
uv sync

cp config/inventory.example.yaml config/inventory.yaml
cp config/settings.example.toml config/settings.toml
$EDITOR config/inventory.yaml

SSH_ALIAS=my-a-1                  # 改成 inventory 中的一条 ssh_alias
ssh "$SSH_ALIAS" true             # 确认可以免交互登录
uv run gpumon config-check        # 校验拓扑、期望卡数和运行参数
uv run gpumon initdb
uv run gpumon collect --once      # 先试采一轮
uv run gpumon web                 # http://127.0.0.1:8848/
```

`inventory.yaml` 中的 `ssh_alias` 必须对应中心机 `~/.ssh/config` 里的条目。跳板机、端口、
密钥和主机密钥策略都留在 SSH 配置中；采集器直接调用系统 `ssh`，不会覆盖这些设置。

从另一台电脑查看时，可先建立隧道：

```bash
ssh -N -L 8848:127.0.0.1:8848 <monitor-host>
```

然后打开 `http://127.0.0.1:8848/`。原生常驻运行、systemd、备份和 HTTPS 配置见
[部署指南](docs/DEPLOYMENT.md)；容器运行见 [Docker Compose 指南](docs/DOCKER.md)。

## 启用 PAI（可选）

按 [PAI 指南](docs/PAI.md)准备独立 CLI 身份、`config/pai.toml` 和采集进程。Web 只读快照，
不持有云凭证。普通安装不创建该配置，也不会注册 `/api/pai/*` 或显示 PAI 入口。
[在线演示](https://mrzoyo.github.io/cluster-gpu-monitor/)中的 PAI 数据完全虚构。

## 启用 Slurm（可选）

数据有两种来路，按集群的网络条件二选一，详见 [Slurm 指南](docs/SLURM.md)：

- **拉取**：在集群侧运行只读采集服务，Monitor 侧采集进程定时拉取它的快照。适合 Monitor 能连进集群的场合。
- **推送**：集群主机运行 [contrib/slurm-push](contrib/slurm-push/README.md) 里的单文件脚本（Python 3.6 起，
  只用标准库），定时把裁剪过的 Slurm 输出签名后 POST 到 Monitor；Monitor 侧采集进程在回环端口接收，
  前面用反向代理只转发 `POST /ingest/slurm/*`。适合集群只能出站、跑不了采集服务的场合。

两种方式都需要 `config/slurm.toml` 和一个常驻的 Monitor 侧采集进程。Web 只读本地快照，刷新页面不会查询
Slurm。普通安装不创建该配置，也不会注册 `/api/slurm/*` 或显示 Slurm 入口。

## 两种部署方式

| 方式 | 适合场景 | 指南 |
| --- | --- | --- |
| Python + systemd | 小规格宿主、需要完整 systemd 加固与原子 release 回滚 | [原生部署](docs/DEPLOYMENT.md) |
| Docker Compose | 快速安装、环境隔离、已有容器运维体系 | [Docker Compose 部署](docs/DOCKER.md) |

两种方式使用同一份 inventory、settings 和 SQLite 数据模型。容器版仍通过 SSH 采集远端 GPU，
不需要 NVIDIA Container Toolkit。切换部署方式前必须停止旧 collector，禁止两个 collector
同时写同一数据库。

## 工作方式

```text
GPU 节点（不安装 agent）
    ↑  ssh <alias> bash -s
采集器：GPU / 进程 / CPU / 内存 / load
    ↓
SQLite：原始样本 → 5 分钟聚合 → 1 小时聚合
    ↓
FastAPI /api/* → 原生 HTML + JavaScript + 本地 ECharts
```

- 远端脚本从 stdin 执行；仅保留私有查询锁，不保存脚本或遥测数据。
- 主机心跳独立于 GPU 查询；响应慢时显示疑似过载并自动降频，见[采集保护](docs/ADAPTIVE_PROBING.md)。
- 原始样本支持用户归属；两级聚合让长时间窗查询保持轻量。
- GPU 卡片同时区分近期状态与所选时间窗均值，避免训练步间的瞬时抖动误导判断。
- Web 与采集器可以使用不同系统账户；Web 只读 SQLite，也不需要读取 SSH 密钥。

查询窗口、数据生命周期、指标语义和安全边界见[架构与设计取舍](docs/ARCHITECTURE.md)。

## 最小配置

```yaml
version: 1

clusters:
  - key: training
    name: "训练集群"
    hosts:
      - key: node-1
        ssh_alias: gpu-node-1
        display_name: "GPU Node 1"
        gpu_count: 8
```

`key` 是历史数据的稳定标识，上线后不要修改；地址、端口和跳板变化时只调整 `ssh_alias`
及 `~/.ssh/config`。完整字段、标签、AMD、保留期、并发和查询边界见
[配置参考](docs/CONFIGURATION.md)。

## 生产部署与安全

`gpumon web` **没有内置认证**，默认只监听 `127.0.0.1`。对团队开放时必须放在带认证的
HTTPS 反向代理之后；仓库同时提供原生 systemd/Caddy 部署和 Docker Compose 部署。

生产部署建议：

- 隔离 collector / backup 与 Web 的权限；Web 不持有 SSH key，也不能写数据库。
- 把真实 `inventory.yaml`、`settings.toml`、口令 hash、DNS token 和私钥留在部署机。
- 使用不可变 release 或镜像、独立配置和数据目录，并保留可回滚的上一版本。
- 使用内置 SQLite 在线备份，不要直接复制正在写入的 WAL 数据库。

完整安装、HTTPS、日常运维、排障与回滚步骤见[原生部署指南](docs/DEPLOYMENT.md)或
[Docker Compose 指南](docs/DOCKER.md)。

## 文档

| 目标 | 简体中文 | English |
| --- | --- | --- |
| 选择文档 | [文档目录](docs/README.md) | [Documentation index](docs/README.en.md) |
| 使用 PAI 监控 | [PAI 指南](docs/PAI.md) | [PAI guide](docs/PAI.en.md) |
| 使用 Slurm 监控 | [Slurm 指南](docs/SLURM.md) | [Slurm guide](docs/SLURM.en.md) |
| 了解本版变更 | [v0.7.1 发布说明](docs/RELEASE_0.7.1.md) | [Release notes](docs/RELEASE_0.7.1.md#english) |
| 配置机器与运行参数 | [配置参考](docs/CONFIGURATION.md) | [Configuration reference](docs/CONFIGURATION.en.md) |
| 理解采集、存储与指标 | [架构与设计取舍](docs/ARCHITECTURE.md) | [Architecture and trade-offs](docs/ARCHITECTURE.en.md) |
| 生成或发布演示数据 | [Demo 指南](docs/DEMO.md) | [Demo guide](docs/DEMO.en.md) |
| 原生部署、运维与排障 | [部署指南](docs/DEPLOYMENT.md) | [Deployment guide](docs/DEPLOYMENT.en.md) |
| Docker Compose 部署 | [Docker 指南](docs/DOCKER.md) | [Docker guide](docs/DOCKER.en.md) |

## 已知边界

- 裸金属按远端操作系统用户名归属；PAI 按 RAM Owner / 提交者归属。两边不合并身份或用量，观测 GPU·小时不作为账单。
- NVIDIA 路径长期运行；AMD 解析器有构造样本测试，但尚未在真实 AMD 硬件上闭环验证。
- Slurm 模块面向 Slurm 26.05，逐卡指标支持 NVIDIA 和 PPU。推送模式（PPU 逐卡摘要）已在一个真实 Slurm 26.05 集群上运行；拉取模式的采集服务、它的 SSH 卡指标采集和 NVIDIA 适配目前只有构造样本测试。
  作业按 Slurm 用户名归属，不与裸金属或 PAI 合并。
- SQLite 适合小到中等规模的自管集群，不面向上千节点高频遥测。
- 项目没有内置登录、权限系统和告警引擎；访问控制由网络和反向代理负责。

## 开发

```bash
uv sync --extra dev
uv run pytest -q
python3 scripts/check_added_secrets.py --self-test
python3 scripts/check_added_secrets.py --staged
```

后端在 `src/gpumon/`，前端在 `web/`。提交问题或补丁前，请说明 GPU 厂商、SMI 版本、
复现命令和脱敏后的输出；不要提交真实拓扑、用户名、凭据或数据库。

## 许可

[MIT](LICENSE)
