# v0.8.1 GPU 分配率与计算负载

2026-12-13

PAI 和 Slurm 首页保留四栏。GPU 分配率下方显示已分配卡数和总卡数，任务或作业计算均值下方显示全池均值。右侧两栏显示运行和排队数量。总览将三个百分比并列，方便对照。

- **GPU 分配率**只看调度分配。即使计算读数为 0%，已分配的卡也照常计入。缺少卡数或容量时显示「—」。
- **任务或作业计算均值**只纳入能归属到运行任务或作业的有效 GPU 读数，按卡等权。
- **全池计算均值**沿用原有计算口径。Slurm 取所有有新鲜读数的卡，包括未分配的卡。PAI 将监控工作空间内运行任务的单卡计算读数之和除以物理池总卡数，标注为估算。缺测时可展开查看原因。

例如，512 张卡已分配 448 张，作业计算均值为 32%。若逐卡数据完整且其余卡计算读数均为零，GPU 分配率为 87.5%，全池计算均值为 28%。

PAI 排行同时展示所选窗口的任务占用率和全池计算均值估算，便于区分已占用卡时和实际计算负载。详细定义见 [PAI 指南](PAI.md) 和 [Slurm 指南](SLURM.md)。

从 v0.8.0 升级可只更新前端资源。采集器、接口、数据库和配置均无变化。更早的版本请先查看 [v0.8.0 升级说明](RELEASE_0.8.0.md)。

## English

The four columns on the PAI and Slurm home cards show GPU allocation with card counts, task or job compute with the pool mean, running work and queued work. The overview places all three percentages side by side.

- **GPU allocation** counts assigned cards even when compute is zero. Unknown counts or missing capacity yield a dash.
- **Task or job compute** averages fresh readings attributable to running workloads, giving each GPU equal weight.
- **Pool compute** keeps the previous calculation. Slurm averages all freshly sampled cards, including unallocated ones. PAI divides the sum of running workload readings in the monitored workspace by physical pool capacity. The estimate includes an explanation when unavailable.

With 448 of 512 GPUs allocated, allocation is 87.5%. If job compute averages 32%, every card has a reading and the other cards measure zero, pool compute is 28%.

PAI rankings show occupancy and estimated pool compute over the selected window. See the [PAI guide](PAI.en.md) and [Slurm guide](SLURM.en.md).

Updating the frontend assets alone is sufficient from v0.8.0. Collectors, APIs, databases and configuration are unchanged. For earlier versions, see the [v0.8.0 upgrade notes](RELEASE_0.8.0.md#english).
