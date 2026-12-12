// 从一份 PAI 快照整理节点、任务、用户和配额关系。
(() => {
  "use strict";
  const { t, isLow, num, mean, gpus, nouns, LONG_WAIT_S, STRATEGY, strategyText, QUEUE_CODES } = window.PaiUI;

  // 保留明确调度的零卡任务。只要一个运行任务卡数未知，包含它的合计也未知。
  const gpuOf = (w) => num(w.scheduled_gpu) ?? num(w.requested_gpu);
  const addCount = (a, b) => a == null || b == null ? null : a + b;
  const total = (list, get = (u) => u.gpus) => list.reduce((sum, item) => addCount(sum, get(item)), 0);

  function commonPrefix(names) {
    if (names.length < 2) return "";
    let p = names[0];
    for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
    return p;
  }

  // 派生当前视图模型：只基于快照中已有字段，不推断历史归属。
  function prepare(d) {
    d.estimateInfo = window.PaiEstimate?.explain(d) || {
      available: num(d.summary?.pool_compute_estimate) != null,
      reasons: [{ code: "estimate_unavailable", labelZh: "当前快照未满足估算条件", labelEn: "The snapshot does not meet estimation requirements" }],
    };
    const names = d.nodes.map((n) => n.NodeName);
    const prefix = commonPrefix(names);
    const short = (name) => (prefix.length >= 6 && name.length - prefix.length >= 4 ? "…" + name.slice(prefix.length) : name);
    const quotas = Object.fromEntries((d.quotas || []).map((q) => [q.quota_id, q]));
    const running = d.workloads.filter((w) => w.WorkloadStatus === "Running" && w.scheduled !== false);
    const unknownCount = running.some((w) => gpuOf(w) == null);
    const unlocatedGpu = running.some((w) => gpuOf(w) > (w.cards || []).length);
    const maxNodeGpu = Math.max(0, ...d.nodes.map((n) => num(n.GPU) || 0));
    const quotaOrder = (id) => { const i = (d.quotas || []).findIndex((q) => q.quota_id === id); return i < 0 ? 999 : i; };
    const cards = [];
    // 任务内 GPU → 物理卡：后端已配对，这里只是反查，供任务页悬停展示；落位陈旧时一并带上。
    const placedGpu = new Map();
    d.nodes.forEach((n) => {
      n.short = short(n.NodeName);
      // 节点绑定的子配额（根配额对所有节点都成立，不重复显示）；健康度 10000 = 100%。
      n.quotaIds = (n.bound_quotas || []).filter((id) => id !== d.quota_id);
      n.quotaNames = n.quotaIds.map((id) => quotas[id]?.quota_name || id);
      n.healthPct = num(n.health_rate) == null ? null : num(n.health_rate) / 100;
      n.unhealthy = !!n.ReasonCode || (n.healthPct != null && n.healthPct < 100);
      const assigned = n.cards.filter((c) => c.assignments.length).length;
      const requested = num(n.RequestGPU);
      // 后端同时核对普通与闲时 Pod；明确的 free_known 优先，未确认借用不能覆盖它成为空闲。
      const canBeFree = !unknownCount && (n.free_known ?? (n.mapping_state === "ok" && requested != null && requested <= assigned && !unlocatedGpu && !n.possibly_borrowed));
      n.cards.forEach((c) => {
        c.nodeName = n.NodeName;
        c.possiblyBorrowed = !c.assignments.length && n.possibly_borrowed === true;
        c.borrowed = c.assignments.some((a) => a.borrowed === true);
        c.state = c.assignments.length ? (c.compute ? "measured" : "assigned") : (canBeFree ? "free" : "unknown");
        c.stale = !!(c.compute && !c.compute.fresh) || c.assignments.some((a) => !a.fresh);
        c.low = c.state === "measured" && isLow({ fresh: c.compute.fresh, recent_mean: c.compute.recent, recent_n: c.compute.recent_n });
        const paired = c.compute || c.memory, held = c.assignments[0];
        if (paired?.pod_gpu != null && held) placedGpu.set([held.workload_id, held.pod, paired.pod_gpu].join("\u0000"),
          { short: n.short, index: c.index, byOrder: paired.by_order === true, fresh: held.fresh === true });
        cards.push(c);
      });
      n.assigned = assigned;
      n.free = n.cards.filter((c) => c.state === "free").length;
      n.owners = [...new Set(n.cards.flatMap((c) => c.assignments.map((a) => a.owner_name || "—")))];
      // 谁占哪几张卡（区分闲时借用）：节点格只显示人名，明细放悬停。
      const holders = new Map();
      n.cards.forEach((c) => c.assignments.forEach((a) => {
        const key = (a.owner_id ?? a.owner_name ?? "—") + "\u0000" + (a.borrowed === true);
        if (!holders.has(key)) holders.set(key, { name: a.owner_name || "—", borrowed: a.borrowed === true, indices: [], stale: false });
        const h = holders.get(key);
        if (!h.indices.includes(c.index)) h.indices.push(c.index);
        if (!a.fresh) h.stale = true;
      }));
      n.holders = [...holders.values()];
      n.workloadIds = [...new Set(n.cards.flatMap((c) => c.assignments.map((a) => a.workload_id)))];
    });
    d.nodes.sort((a, b) => quotaOrder(a.quotaIds[0]) - quotaOrder(b.quotaIds[0]) || a.NodeName.localeCompare(b.NodeName));
    d.workloads.forEach((w) => {
      w.quota = quotas[w.QuotaId]?.quota_name || w.QuotaId || "—";
      // 主机 CPU / 内存是 Pod 级指标（GPU 维度为空），与单卡指标分开。
      w.hostMetrics = w.metrics.filter((m) => m.metric === "cpu" || m.metric === "ram");
      w.metrics = w.metrics.filter((m) => m.metric === "compute" || m.metric === "memory");
      const hostLatest = (metric) => w.hostMetrics.filter((m) => m.metric === metric).map((m) => m.value);
      w.cpu = mean(hostLatest("cpu"));
      w.ram = mean(hostLatest("ram"));
      w.hostStale = w.hostMetrics.some((m) => !m.fresh);
      w.strategy = w.job?.oversold_type || null;
      w.specs = w.job?.specs || [];
      // 旧快照没有这些字段时保持未知（false），不臆测。
      // 排队态既看调度标志也看状态：曾出现 Status=Dequeued 但 IsScheduled=false、WorkloadStatus=Pending 的样本。
      w.queued = w.scheduled === false || ["Queuing", "Enqueued", "Pending"].includes(w.WorkloadStatus);
      // UseOversoldResource 只对已调度任务表示“实际使用闲时资源”；排队任务尚无占用。
      w.oversold = w.oversold === true && !w.queued;
      w.queuedFor = w.queued && w.enqueued_at ? Math.max(0, (d.now || Date.now() / 1000) - w.enqueued_at) : null;
      w.longWait = w.queuedFor != null && w.queuedFor >= LONG_WAIT_S;
      // 排队原因：平台给出的原因原样展示；页面只补两条能由快照直接证明的硬性规则，不做推测。
      w.blockers = [];
      if (w.queued) {
        const req = num(w.requested_gpu), cap = num(quotas[w.QuotaId]?.gpu_capacity);
        const forbidden = w.strategy === "ForbiddenQuotaOverSold", known = !!STRATEGY[w.strategy];
        if (w.queue_reason || w.queue_code) {
          const known = QUEUE_CODES[w.queue_code];
          w.blockers.push({ kind: "platform", level: "info", text: known ? t(...known) : (w.queue_reason || w.queue_code), raw: [w.queue_code, w.queue_reason].filter(Boolean).join(" · ") });
        }
        // 配额总量：只有“不接受闲时资源”时才能确定当前配置放不下；策略未知时只是风险。
        if (req != null && cap != null && req > cap) w.blockers.push(forbidden
          ? { kind: "quota", level: "hard", text: t(`申请 ${gpus(req)} 卡 > 配额 ${w.quota} 容量 ${gpus(cap)} 卡，且提交时选了“不接受闲时资源”：当前配置放不下`,
              `Requests ${nouns(gpus(req), "GPU")} > quota ${w.quota} capacity ${gpus(cap)} and idle resources are forbidden: cannot fit the current configuration`) }
          : known ? { kind: "quota", level: "info", text: t(`申请 ${gpus(req)} 卡 > 配额 ${w.quota} 容量 ${gpus(cap)} 卡：只能等闲时资源（已选“${strategyText(w.strategy)}”）`,
              `Requests ${nouns(gpus(req), "GPU")} > quota ${w.quota} capacity ${gpus(cap)}: waits for idle resources (${strategyText(w.strategy)})`) }
          : { kind: "quota", level: "risk", text: t(`申请 ${gpus(req)} 卡 > 配额 ${w.quota} 容量 ${gpus(cap)} 卡：配额内放不下，只能等闲时资源；提交策略未取得，若选了“不接受闲时资源”将一直排队`,
              `Requests ${nouns(gpus(req), "GPU")} > quota ${w.quota} capacity ${gpus(cap)}: needs idle resources; strategy unknown, stays queued if idle resources are forbidden`) });
        // 单 Pod 规格：DLC 用 worker 规格（总卡数可能是多 Pod 之和），DSW 是单实例。
        const pods = w.WorkloadType === "dsw" ? (req != null ? [{ type: "DSW", gpu: req }] : []) : w.specs;
        pods.filter((sp) => maxNodeGpu && num(sp.gpu) > maxNodeGpu).forEach((sp) => w.blockers.push({ kind: "node", level: forbidden ? "hard" : "risk",
          text: t(`${sp.type} 单个 Pod 申请 ${gpus(sp.gpu)} 卡 > 本配额节点单机 ${maxNodeGpu} 卡：这些节点都放不下` + (forbidden ? "，且不接受闲时资源" : "；闲时资源节点规格未核实"),
            `${sp.type} pod requests ${nouns(gpus(sp.gpu), "GPU")} > ${maxNodeGpu} per node in this quota` + (forbidden ? " and idle resources are forbidden" : "; idle-resource specs unverified")) }));
        if (w.WorkloadType === "dlc" && !w.job) w.blockers.push({ kind: "platform", level: "info", text: t("任务详情尚未取得：单 Pod 规格与提交策略未知", "Job detail not fetched yet: pod spec and strategy unknown") });
      }
      w.blocked = w.blockers.some((b) => b.level === "hard");
      w.unschedulable = w.blockers.some((b) => b.level === "hard" || b.level === "risk");
      const dims = new Map();
      w.metrics.forEach((m) => {
        const key = m.pod + "\u0000" + m.gpu;
        if (!dims.has(key)) dims.set(key, { pod: m.pod, gpu: m.gpu, compute: null, memory: null,
          physical: placedGpu.get([w.WorkloadId, m.pod, m.gpu].join("\u0000")) || null });
        dims.get(key)[m.metric] = m;
      });
      w.gpus = [...dims.values()].sort((a, b) => a.pod.localeCompare(b.pod) || a.gpu.localeCompare(b.gpu, undefined, { numeric: true }));
      // 均值保留最近成功值并标陈旧；"计算 <5%"只按新鲜值统计，陈旧数据不触发提醒。
      const latest = (metric, freshOnly) => w.gpus.map((g) => g[metric]).filter((m) => m && (m.fresh || !freshOnly)).map((m) => m.value);
      w.compute = mean(latest("compute"));
      w.memory = mean(latest("memory"));
      w.measured = latest("compute", true).length;
      w.low = w.gpus.filter((g) => isLow(g.compute)).length;
      w.stale = w.metrics.some((m) => !m.fresh);
      const byNode = new Map();
      w.cards.forEach((c) => {
        if (!byNode.has(c.node)) byNode.set(c.node, []);
        byNode.get(c.node).push(c.index);
      });
      w.nodes = [...byNode].map(([name, idx]) => ({ name, short: short(name), indices: idx.sort((a, b) => a - b) }));
    });
    d.users.forEach((u) => {
      u.workloads = d.workloads.filter((w) => w.UserId === u.UserId);
      const latest = (metric) => u.workloads.flatMap((w) => w.gpus.map((g) => g[metric]).filter(Boolean).map((m) => m.value));
      u.compute = mean(latest("compute"));
      u.memory = mean(latest("memory"));
      u.stale = u.workloads.some((w) => w.stale);
      u.low = u.workloads.reduce((a, w) => a + w.low, 0);
      u.mapped = cards.filter((c) => c.assignments.some((a) => a.owner_id === u.UserId)).length;
    });
    const physicalMem = cards.filter((c) => c.memory?.fresh).map((c) => c.memory.value);
    const quotaName = (id) => quotas[id]?.quota_name || id || "—";
    const childrenOf = (id) => (d.quotas || []).filter((c) => c.parent_quota_id === id);
    const subtree = (id) => [id, ...childrenOf(id).flatMap((c) => subtree(c.quota_id))];
    const byId = Object.fromEntries(d.workloads.map((w) => [w.WorkloadId, w]));
    // 节点自愈受阻：健康异常的节点上仍有任务时，需要提交者先保存，再重启 DSW 或停止 / 迁移 DLC。
    d.nodes.forEach((n) => {
      n.healTasks = (n.unhealthy ? n.workloadIds : []).map((id) => byId[id]).filter(Boolean);
      n.healTasks.forEach((w) => { w.healNode = n; });
    });
    const usersOf = (list) => {
      const m = new Map();
      list.forEach((w) => {
        const e = m.get(w.UserId) || { id: w.UserId, name: w.UserName || "—", gpus: 0, jobs: 0 };
        e.gpus = addCount(e.gpus, gpuOf(w));
        e.jobs += 1;
        m.set(w.UserId, e);
      });
      return [...m.values()].filter((u) => u.gpus !== 0).sort((a, b) => b.gpus - a.gpus || a.name.localeCompare(b.name));
    };
    // 配额归属：配额内任务按 QuotaId 归入其直接提交的配额；闲时任务单列，不计入配额用量。
    (d.quotas || []).forEach((q) => {
      const own = running.filter((w) => w.QuotaId === q.quota_id);
      q.direct = usersOf(own.filter((w) => !w.oversold));
      q.oversoldUsers = usersOf(own.filter((w) => w.oversold));
      q.directGpu = total(q.direct);
      q.oversoldGpu = total(q.oversoldUsers);
      q.childUsed = total(childrenOf(q.quota_id), (c) => num(c.gpu_used));
      // 父配额任务占用本配额的节点：节点绑定本配额，但任务不属于本配额及其子配额。
      const mine = new Set(subtree(q.quota_id));
      const lent = new Map();
      if (q.quota_id !== d.quota_id) d.nodes.filter((n) => n.quotaIds.includes(q.quota_id)).forEach((n) => n.cards.forEach((c) => c.assignments.forEach((a) => {
        const w = byId[a.workload_id];
        if (!w || w.oversold || a.borrowed === true || mine.has(w.QuotaId)) return;
        const e = lent.get(a.owner_id) || { id: a.owner_id, name: a.owner_name || "—", gpus: 0, quota: quotaName(w.QuotaId) };
        e.gpus += 1;
        lent.set(a.owner_id, e);
      })));
      q.borrowedBy = [...lent.values()].sort((a, b) => b.gpus - a.gpus);
      // 绑定节点中能接新任务的数量：禁止调度或健康异常的不算。配置容量不等于健康可调度的卡。
      const bound = q.quota_id === d.quota_id ? d.nodes : d.nodes.filter((n) => n.quotaIds.includes(q.quota_id));
      q.nodesTotal = bound.length;
      q.nodesSchedulable = bound.filter((n) => n.NodeStatus === "Ready" && !n.unhealthy).length;
      // 新采集器提供配额分配明细（本配额 / 子配额 / 父配额任务）；旧快照只有用量，退回粗略核对。
      q.hasBreakdown = num(q.allocated_gpu) != null && num(q.self_allocated_gpu) != null;
      q.expected = q.hasBreakdown ? q.directGpu : addCount(q.directGpu, q.childUsed);
      q.reported = q.hasBreakdown ? num(q.self_allocated_gpu) : num(q.gpu_used);
      q.mismatch = q.reported != null && q.expected != null && Math.abs(q.reported - q.expected) > 1e-6;
    });
    // 配额视图模型：树、绑定节点上的卡状态、子树任务与用户。父子配额容量不可相加；借用是占用的子集，不增加容量。
    const depthOf = (q, seen = 0) => (q.parent_quota_id && quotas[q.parent_quota_id] && seen < 8 ? 1 + depthOf(quotas[q.parent_quota_id], seen + 1) : 0);
    (d.quotas || []).forEach((q) => {
      q.isRoot = q.quota_id === d.quota_id || !q.parent_quota_id;
      q.parent = quotas[q.parent_quota_id] || null;
      q.children = childrenOf(q.quota_id);
      q.depth = depthOf(q);
      const mine = new Set(subtree(q.quota_id));
      q.boundNodes = q.isRoot ? d.nodes : d.nodes.filter((n) => n.quotaIds.includes(q.quota_id));
      const ancestors = new Set(), borrowedHere = new Set();
      for (let parent = q.parent; parent && !ancestors.has(parent.quota_id); parent = quotas[parent.parent_quota_id]) ancestors.add(parent.quota_id);
      const nodesFresh = (d.sources || []).some((s) => s.name === "nodes" && s.state === "ok");
      // 任务与配额的关系：直接提交 / 子配额提交 / 父配额任务落在本配额节点 / 闲时借用本配额节点。
      q.relationOf = (w) => (w.QuotaId === q.quota_id ? "direct" : mine.has(w.QuotaId) ? "child"
        : w.oversold || borrowedHere.has(w.WorkloadId) ? "borrowed" : ancestors.has(w.QuotaId) ? "ancestor" : null);
      // 绑定节点上的物理卡：本配额（含子配额）任务 / 父配额任务 / 被闲时借用 / 原配额空闲 / 未知。
      const cs = { self: 0, ancestor: 0, lent: 0, free: 0, unknown: 0, low: 0, total: 0, values: [] };
      const placed = new Set();
      q.boundNodes.forEach((n) => n.cards.forEach((c) => {
        cs.total += 1;
        if (!c.assignments.length) { cs[nodesFresh && !n.mapping_conflict && c.state === "free" ? "free" : "unknown"] += 1; return; }
        const a = c.assignments[0], w = byId[a.workload_id];
        // Retained/ambiguous placements may stay visible on node cards, but cannot
        // certify a current donor or parent-quota allocation in this summary.
        if (!nodesFresh || n.mapping_conflict || c.assignments.length !== 1 || a.fresh !== true || !w) {
          cs.unknown += 1;
          return;
        }
        if (a.borrowed === true) borrowedHere.add(w.WorkloadId);
        const rel = a.borrowed === true ? "borrowed" : q.relationOf(w);
        if (!rel) { cs.unknown += 1; return; }
        if (c.low) cs.low += 1;
        if (c.compute?.fresh) cs.values.push(c.compute.value);
        placed.add(a.workload_id);
        cs[rel === "borrowed" ? "lent" : rel === "ancestor" ? "ancestor" : "self"] += 1;
      }));
      q.cards = cs;
      q.nodeComputeMean = mean(cs.values);
      // 本配额的任务 = 提交到本配额（含子配额）的任务 ∪ 跑在本配额节点上的任务；每个任务只计一次。
      q.relation = new Map(d.workloads.filter((w) => placed.has(w.WorkloadId) || mine.has(w.QuotaId)).map((w) => [w.WorkloadId, q.relationOf(w)]));
      q.workloads = d.workloads.filter((w) => q.relation.has(w.WorkloadId));
      q.running = q.workloads.filter((w) => w.WorkloadStatus === "Running" && !w.queued);
      q.queued = q.workloads.filter((w) => w.queued);
      const own = (w) => ["direct", "child"].includes(q.relation.get(w.WorkloadId));
      q.ownRunning = q.running.filter(own);
      q.borrowingJobs = q.ownRunning.filter((w) => w.oversold);
      q.lentJobs = q.running.filter((w) => q.relation.get(w.WorkloadId) === "borrowed");
      q.ancestorJobs = q.running.filter((w) => q.relation.get(w.WorkloadId) === "ancestor");
      q.scheduledGpu = total(q.ownRunning, gpuOf);
      q.borrowingGpu = total(q.borrowingJobs, gpuOf);
      q.lowDims = q.running.reduce((a, w) => a + w.low, 0);
      q.dsw = q.running.filter((w) => w.WorkloadType === "dsw").length;
      q.dlc = q.running.length - q.dsw;
      const um = new Map();
      q.workloads.forEach((w) => {
        const e = um.get(w.UserId) || { id: w.UserId, name: w.UserName || "—", jobs: 0, queued: 0, gpus: 0, oversold: 0, low: 0, rels: new Set(), values: [] };
        e.jobs += 1;
        e.rels.add(q.relation.get(w.WorkloadId));
        if (w.queued) e.queued += 1;
        else if (w.WorkloadStatus === "Running") {
          e.gpus = addCount(e.gpus, gpuOf(w));
          if (w.oversold) e.oversold = addCount(e.oversold, gpuOf(w));
          e.low += w.low;
          e.values.push(...w.gpus.map((g) => g.compute).filter((x) => x && x.fresh).map((x) => x.value));
        }
        um.set(w.UserId, e);
      });
      q.users = [...um.values()].map((e) => ({ ...e, compute: mean(e.values) })).sort((a, b) => b.gpus - a.gpus || b.jobs - a.jobs || a.name.localeCompare(b.name));
      q.unhealthyNodes = q.boundNodes.filter((n) => n.unhealthy);
    });
    d.quotaTree = (d.quotas || []).slice().sort((a, b) => (b.isRoot - a.isRoot) || a.depth - b.depth);
    d.users.forEach((u) => {
      const byQuota = new Map();
      running.filter((w) => w.UserId === u.UserId && gpuOf(w) !== 0).forEach((w) => {
        const key = w.QuotaId + (w.oversold ? "|oversold" : "");
        const e = byQuota.get(key) || { id: w.QuotaId, name: quotaName(w.QuotaId), gpus: 0, oversold: w.oversold };
        e.gpus = addCount(e.gpus, gpuOf(w));
        byQuota.set(key, e);
      });
      u.quotaUse = [...byQuota.values()].sort((a, b) => a.oversold - b.oversold || b.gpus - a.gpus);
      u.occupiedGpu = total(u.quotaUse);
      u.oversoldGpu = total(u.quotaUse.filter((x) => x.oversold));
    });
    d.cardsFlat = cards;
    d.sx = {
      physical: cards.length,
      free: cards.filter((c) => c.state === "free").length,
      unknown: cards.filter((c) => c.state === "unknown").length,
      memoryMean: mean(physicalMem),
      types: [...new Set(d.nodes.map((n) => n.GPUType).filter(Boolean))],
      running: running.length,
      dsw: running.filter((w) => w.WorkloadType === "dsw").length,
      dlc: running.filter((w) => w.WorkloadType === "dlc").length,
      lowDims: d.workloads.reduce((a, w) => a + w.low, 0),
      oversoldLow: d.workloads.filter((w) => w.oversold).reduce((a, w) => a + w.low, 0),
      measuredDims: d.workloads.reduce((a, w) => a + w.measured, 0),
      oversoldGpu: total(running.filter((w) => w.oversold), gpuOf),
      oversoldJobs: running.filter((w) => w.oversold && gpuOf(w) > 0).length,
      queued: d.workloads.filter((w) => w.queued).sort((a, b) => b.unschedulable - a.unschedulable || (b.queuedFor ?? 0) - (a.queuedFor ?? 0)),
      unschedulable: d.workloads.filter((w) => w.unschedulable),
      blocked: d.workloads.filter((w) => w.blocked),
      // 借用和普通任务都可能有可信物理映射；缺口分别披露，不能把未映射当作空闲。
      unmapped: d.workloads.filter((w) => w.metrics.length && !w.cards.length && !w.oversold),
      borrowedUnmapped: running.filter((w) => w.oversold && gpuOf(w) > w.cards.length),
      borrowedMapped: cards.filter((c) => c.assignments.some((a) => a.borrowed === true && a.fresh)).length,
      conflicts: d.users.filter((u) => u.conflict),
      quotaMismatch: (d.quotas || []).filter((q) => q.mismatch),
      unhealthy: d.nodes.filter((n) => n.unhealthy),
      healBlocked: d.nodes.filter((n) => n.healTasks.length),
    };
    d.updatedAt = d.round?.finished_at || null;
    return d;
  }

  Object.assign(window.PaiUI, { prepare });
})();
