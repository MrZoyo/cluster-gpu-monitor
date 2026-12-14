# v0.9.0 Slurm 闲时占用与自动重排

2026-12-14

- 首页和总览在 GPU 分配率下方用蓝字标出闲时卡数。点击热力图图例里的“闲时”可隐藏或恢复已定位的闲时卡，统计数字和作业列表保持不变。
- 节点列表显示当前分配量，悬停查看容量。作业排队时显示申请量，分配后显示实配量。回转箭头表示允许自动重排，问号表示未知，关闭时不显示图标。
- 已完成作业和排行按每次分配的实际 QoS 标记闲时用量。闲时卡时已包含在总量中。排队作业的候选服务不计入占用。

升级时先更新 Web 和 Slurm 采集器，再更新推送脚本或拉取源服务。在 Monitor 侧为相应集群设置 `idle_time_qos`，列出所有闲时 QoS 的完整名称。未配置时沿用原有统计。旧快照缺少自动重排设置时保留未知。回退到旧版前移除新配置项。数据库结构不变。详见 [Slurm 指南](SLURM.md)。

## English

- Home and Overview show idle-time GPUs in blue under GPU allocation. Click “Idle-time” in the heatmap legend to hide or restore mapped idle-time GPUs. The totals and job list stay unchanged.
- Nodes show current allocations with capacity on hover. Jobs show requests while queued and actual allocations once assigned. A circular arrow indicates automatic requeue eligibility, a question mark indicates missing data, and disabled jobs have no icon.
- Finished jobs and rankings identify idle-time usage by each allocation’s QoS. Totals already include those card-hours. Queued candidates do not count as usage.

Upgrade Web and the Slurm collector before updating the sender or pull source. Set `idle_time_qos` on the Monitor side to the exact names of all idle-time QoS for each applicable cluster. Leaving it unset keeps the existing totals. Older snapshots show an unknown requeue setting. Remove the new setting before rolling back. The database schema is unchanged. See the [Slurm guide](SLURM.en.md).
