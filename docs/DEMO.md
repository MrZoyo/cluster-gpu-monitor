# Demo 指南

简体中文 | [English](DEMO.en.md) | [文档目录](README.md) | [在线演示](https://mrzoyo.github.io/cluster-gpu-monitor/)

Demo 工具生成虚构拓扑、用户名和 GPU 历史，不需要任何 GPU 节点。它既可用于本地体验，也可
把真实前端导出为纯静态站点。

> 不要把真实 inventory、settings 或生产数据库用于公开静态导出。导出的 JSON 会包含输入
> 数据中的显示名称、主机元数据、用户名和进程名。

## 本地运行虚构数据

下面使用临时状态目录，不会覆盖仓库中的真实配置：

```bash
uv sync

DEMO_ROOT="$(mktemp -d)"
uv run python scripts/gen_demo_db.py \
  --scale small --days 3 \
  --db "$DEMO_ROOT/data/demo.db" \
  --inventory "$DEMO_ROOT/config/inventory.demo.yaml"

cp "$DEMO_ROOT/config/inventory.demo.yaml" "$DEMO_ROOT/config/inventory.yaml"
sed 's#path = "data/gpumon.db"#path = "data/demo.db"#' \
  config/settings.example.toml > "$DEMO_ROOT/config/settings.demo.toml"
cp "$DEMO_ROOT/config/settings.demo.toml" "$DEMO_ROOT/config/settings.toml"

GPUMON_ROOT="$DEMO_ROOT" uv run gpumon config-check
GPUMON_ROOT="$DEMO_ROOT" uv run gpumon web
```

打开 `http://127.0.0.1:8848/`。退出 Web 后可删除终端打印的临时目录；它不是项目运行所需
文件。

### 规模与时间范围

| 参数 | 拓扑 | 适用场景 |
| --- | --- | --- |
| `--scale small` | 2 个算力域、3 个集群、6 台主机、48 张 GPU | 快速体验与日常开发 |
| `--scale large` | 4 个算力域、9 个集群、32 台主机、256 张 GPU | 大页面与查询性能检查 |

3 天数据可以让 12h、24h、48h 和 72h 窗口都有可用曲线；更长窗口会正常显示“数据积累中”。
生成 31 天数据会产生数百万行乃至 GB 级数据库，只在确实需要验证月窗口时使用。

虚构数据覆盖满载、空占、离线、少卡、待接入、退役、AMD 和标签折叠等界面状态。
`--seed` 控制可复现随机数，默认值已经固定。

## 导出静态站点

在上一步生成数据后运行：

```bash
uv run python scripts/export_static_demo.py \
  --db "$DEMO_ROOT/data/demo.db" \
  --inventory "$DEMO_ROOT/config/inventory.demo.yaml" \
  --settings "$DEMO_ROOT/config/settings.demo.toml" \
  --out dist/demo

cd dist/demo
python3 -m http.server 8080
```

打开 `http://127.0.0.1:8080/`。输出目录已存在时，只有确认它由本工具标记后才能加
`--force` 覆盖。

导出器会：

1. 在最后一条样本的时间点调用真实 API 代码并保存 JSON 响应。
2. 复制未经改写的前端资源，注入一个把 `/api/*` 映射到 JSON 的小型 shim。
3. 把每条时序抽稀到最多 300 点，并按 scope / metric / window 打包。
4. 冻结页面相对时间，避免静态站几天后看起来像采集器已经离线。

静态站没有后端、SSH 或数据库写入能力；它只是某个时刻的只读快照。

加 `--with-pai` 可同时展示 PAI 新页面：4 个虚构节点、开发和训练配额、运行/排队/闲时任务、
单卡曲线和 Feature / 用户排行。数据由 `scripts/pai_demo.py` 独立生成，不读取 PAI 配置、凭证或生产库。
所有页面沿用醒目的虚构数据横幅。省略该参数时仍为纯裸金属演示，普通部署的 PAI 默认关闭行为不变。

PAI 示例池有 32 张物理卡、20 张运行任务占用，其中 8 张为已定位的闲时借用。配额页面展示父配额任务落在子配额节点、借入/借出、暂停调度和关闭闲时共享等情况。当前快照刻意缺少一个 2 卡任务的计算指标，用于演示缺指标原因提示；悬停仍可查看已有显存值。排行使用较早的完整合成观测，与当前缺测快照分开，不用当前状态改写历史。

加 `--with-slurm` 可同时展示 Slurm 页面，数据由 `scripts/slurm_demo.py` 生成，不连接任何集群或采集源。
示例有三个集群：8 节点集群带硬件分组、已完成作业、排行和闲置提醒；3 节点集群不分组、没有这些可选功能，
也关掉了文档链接（`docs = false`），用来对照缺省时的页面；64 节点集群分 8 个机柜，用来展示紧凑热力图
和较长的作业列表。64 节点集群按推送模式的样子构造：卡指标不带显存（`card_memory = false`，闲置只看计算利用率），
作业多于发送端的行数上限，省略了 146 个排队作业并附带整个队列的运行、排队总数，页面因此提示只列出了一部分作业，
运行、排队数按总数显示。已完成作业用固定随机种子按导出时刻生成，约两周：8 节点集群含同名参数扫描
（`#01`–`#12`）和几种结束状态；64 节点集群有约六百条记录、十来个用户，明细覆盖两周，时间线画最近 7 天。
排行由同一批记录按真实接口的口径算出，本周、上周各有十来个用户；本周的人数取决于导出时刻是星期几。
文档链接走真实配置的默认值，指向随站点发布的占位页 `help/cluster.html`（集群没配自己的文档时用户看到的说明页，
其中闲置规则和卡时口径写的是本项目的算法）；导出时会一并复制 `help/` 和 `fonts/`。所有用户名和 Account 都是 `demo-*`，作业名以"演示 · "开头。两个参数可以一起使用。

## 发布到 GitHub Pages

仓库的 [demo workflow](../.github/workflows/demo.yml) 会生成 large / 3 天裸金属数据及虚构的 PAI 和 Slurm 示例、导出站点并
上传到 GitHub Pages。生成数据库和导出产物都不提交进 Git。

修改前端、API、Demo fixtures 或生成/导出脚本后，push 到 `main` 会触发工作流；也可以在
Actions 页面手工执行 `workflow_dispatch`。

## 防误操作机制

生成器和导出器默认 fail closed：

- 生成器拒绝覆盖真实运行文件、示例配置、危险路径和名为 `gpumon.db` 的数据库。
- `--force` 只能覆盖带正确 synthetic 标记的 Demo 数据。
- 导出器默认只接受状态为 complete 的生成库与配套标记清单。
- 导出目录不能是 home、仓库根、运行根或源码目录；递归覆盖只允许已标记的旧输出。
- `--allow-unmarked-inputs` 会绕过“必须由生成器创建”的限制，但不会解除危险路径保护。

`--allow-unmarked-inputs` 只用于人工构造且确认无真实信息的数据。不要为了省一步而对生产库
使用它。

## 过载与恢复示例

生成数据现在包含：主机可达但 GPU 查询慢、GPU 查询超时且旧值过期、查询恢复中、
短暂中断后保留最近数值和均值，以及主机不可达。状态与静态导出使用同一个冻结时钟，
黄色边框、卡片斜纹、过载图例、降频提示和未知值
由真实页面逻辑渲染。全部为合成数据，不向真实 GPU 发起查询。


PAI 演示默认同样使用北京时间周一 00:00；导出时可通过以下参数生成其他周界，
不读取真实 `pai.toml`：

```sh
--with-pai --pai-ranking-timezone America/New_York \
  --pai-ranking-week-start sunday --pai-ranking-reset-time 06:30
```
静态 demo 的时刻冻结于构建时；周界及时间显示使用同一组配置。

PAI 演示排行包含自有池内借用、窗口 GPU 占用率、全池计算均值估算、团队和个人占用时间及占用期间计算效率。
所有数值为合成数据，借用是总占用的子集，不增加物理容量；指标及时间覆盖率随结果一起展示。
