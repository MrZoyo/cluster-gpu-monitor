# PAI Monitoring

[简体中文](PAI.md) | English | [Documentation](README.en.md) | [Project home](../README.en.md)

The optional PAI module displays Alibaba Cloud PAI quotas, nodes, DSW/DLC workloads, user usage,
and utilization charts. A separate collector reads cloud APIs into `pai.db`. Web reads that local
snapshot; refreshing a page never calls cloud APIs.

## Disabled by default

Without `config/pai.toml`, or with `enabled = false`, the site keeps its bare-metal overview.
There is no PAI navigation or two-module home page; `/api/pai/*` returns ordinary 404 responses,
and `#/pai...` redirects to the overview. Missing or invalid configuration leaves PAI routes
unregistered. Restart Web after changing the enabled state.

When enabled, the home page offers separate bare-metal and PAI entries. `#/baremetal` opens the
bare-metal overview; existing cluster, host, GPU and ranking links continue to work. Identities
and accounting remain separate between the two resource types.

## Start collecting

Complete the [README quick start](../README.en.md#quick-start) first so Web has inventory, settings
and a bare-metal database. Install and configure the PAI CLI separately. The adapter has been
verified with official CLI v1.0.1 and the `pai-tui` wrapper using that engine; `cli_path` can select
either compatible executable. The collector uses a process lock and supports Linux/macOS.

1. Copy [pai.example.toml](../config/pai.example.toml) to private `config/pai.toml`.
2. Set the account, region, workspace, root quota, `enabled = true`, and the correct `cli_path`.
3. Configure read access in the collector's CLI identity. Keep credentials out of TOML, source code and Web.
4. Test one round, then start the collector and Web using the same configuration/data root.

```sh
export GPUMON_ROOT=/absolute/path/to/runtime
export GPUMON_PAI_CONFIG="$GPUMON_ROOT/config/pai.toml"

uv run python -m gpumon.pai.collector --once
uv run python -m gpumon.pai.collector
# In another terminal, set the same two variables before starting Web.
uv run gpumon web --host 127.0.0.1 --port 8848
```

Each round verifies the STS account before other reads. An account mismatch stops that round.
Required reads cover quotas, nodes, pods, workloads, user usage, DLC job details and CloudMonitor
metrics. Verify them under the dedicated identity before deployment. Successful read checks do
not prove that the identity lacks other permissions; this module does not probe write operations.
Feature attribution also requires `paiworkspace:ListMembers` and `paiworkspace:ListConfigs` on the
`aiworkspace` 2021-02-04 API (`CommonQuotaConfig` category only). Both reads share the round's call,
time and pagination limits, run after task/metric collection and cache at the topology cadence.
Only user IDs and candidate Quota IDs are retained. Failed reads retain the old snapshot for diagnostics
but do not use it for attribution; original usage history continues independently.
See [ListMembers](https://help.aliyun.com/zh/pai/developer-reference/api-aiworkspace-2021-02-04-listmembers)
and [ListConfigs](https://help.aliyun.com/zh/pai/developer-reference/api-aiworkspace-2021-02-04-listconfigs).

## Configuration

Relative `db_path` values resolve against `GPUMON_ROOT`. The default configuration path is
`config/pai.toml` under that root; override it with `GPUMON_PAI_CONFIG`. Unknown fields fail validation.

| Field | Default | Purpose |
| --- | --- | --- |
| `enabled` | `false` | Explicit opt-in; account, workspace and quota are required when enabled |
| `region` | `cn-hangzhou` | Cloud region |
| `account_id` / `workspace_id` / `quota_id` | Empty | Expected STS account, workspace and root quota |
| `cli_path` / `profile` | `pai-tui` / empty | Executable and CLI profile; profile credentials override environment variables |
| `db_path` | `data/pai.db` | Separate PAI database |
| `baremetal_notice` | Empty | Optional notice on bare-metal pages when PAI is enabled |
| `ranking_timezone` | `Asia/Shanghai` | IANA timezone used by weekly boundaries, page timestamps and CSV |
| `ranking_week_start` | `monday` | First weekday: `monday` through `sunday`, lowercase |
| `ranking_reset_time` | `00:00` | Weekly rollover in local `HH:MM` (24-hour time) |
| `poll_interval_s` / `degraded_interval_s` | `120` / `180` | Normal and repeated-failure polling intervals |
| `topology_interval_s` / `stale_after_s` | `300` / `600` | Quota/node cache cadence and ordinary-source stale threshold |
| `request_timeout_s` / `round_timeout_s` | `12` / `100` | Per-CLI-call and total-round time budgets |
| `max_calls` / `concurrency` | `120` / `2` | Per-round call budget and parallelism; small hosts can use one worker |
| `max_pages` / `max_workloads` / `max_nodes` | `8` / `32` / `64` | Pagination, workload-metric and node bounds |
| `metric_window_s` / `retention_hours` | `600` / `24` | Overlapping read window and raw-point retention |
| `host_metric_interval_s` | `240` | Workload CPU/RAM metric refresh cadence |
| `job_refresh_s` / `queued_job_refresh_s` | `21600` / `600` | Running/queued DLC detail cache cadence |
| `max_job_details` | `8` | Maximum DLC details refreshed per round |

Both Pod views and GPU metrics are collected first. Job details, CPU/RAM and membership attribution
share the remaining budget, ordered by last attempt to prevent starvation. Deferred sources appear in
`round.deferred_sources` with `round.complete=false`; retained values still follow their freshness rules.
Deferral is not an upstream API failure. Every call and page remains subject to the same hard limits.

Two failed rounds reduce polling frequency; two successful rounds restore it. Throttling stops
new requests and backs off for at least 600 seconds, with further backoff on repeated throttling.
Budget or pagination failures retain the last successful values and are not reported as complete
coverage. See [PaiSettings](../src/gpumon/pai/config.py) for validation ranges.

## Pages and metric semantics

The overview reads the latest collection round, nodes, quotas and workloads by name, then loads
the metrics and details for that snapshot. Retained jobs cannot displace the current round.
When investigating a page that says “Waiting”, check `round.finished_at` in `/api/pai/overview`.
If a round has finished and the state is `partial`, check `round.errors` for failures and
`round.deferred_sources` for sources postponed until a later round.

| Page | Contents |
| --- | --- |
| Overview | Quota allocation, physical GPU heatmap, low-utilization cues, queue and source health |
| Quotas | Root and subquota cards with allocation breakdown, schedulable nodes, running workloads, users, node compute mean and a per-GPU strip; the quota page gathers bound nodes, workloads (including parent-quota and borrowing jobs), users and weekly figures |
| Nodes | Per-card mappings, quotas, health and workload drill-down |
| Workloads | Search/filter/sort, requested/scheduled resources, submission policies, pod specs and one-hour charts |
| Users | Owner/submitter workloads, in-quota and idle-time usage, source discrepancies |
| Rankings | Feature/Quota ranking for the current week by default; switch to users, last week or the existing rolling windows; CSV export |

- Physical GPUs are deduplicated by node/card. Parent quotas include children and must not be added together.
  Requested, scheduled, quota-allocated and physically mapped resources are separate quantities.
- Each node is queried through both the default Pod view and `OversoldTypes=ForceQuotaOversold`.
  Results are deduplicated by workload, Pod and GPU index. Confirmed borrowed allocations show the workload,
  owner, Pod and card; each view retains its own freshness and failure state.
  The parameter follows [ListNodePods](https://help.aliyun.com/zh/pai/developer-reference/api-paistudio-2022-01-12-listnodepods)
  and differs in capitalization from the submission policy `ForceQuotaOverSold`.
  Node `RequestGPU` remains the platform's regular request counter; borrowed mappings are not added twice.
- CloudMonitor's GPU dimension is numbered inside the Pod (from 0), wherever the Pod sits on the node: a Pod on
  physical cards 4–7 reports 0–3. When a Pod's metric ids equal its physical `GPUIndexes`, or form a complete
  `0..n-1` set (n being the Pod's physical card count), they are paired in ascending order and each card metric
  carries `pod_gpu` and `by_order` (true for the `0..n-1` branch) to show where the value came from. In both
  cases ascending order is an inference: the platform does not document per-card order. A different order
  would only swap values between cards of the same Pod; Pod, node and cluster totals are unchanged as long as
  all of the Pod's cards are counted, which is not guaranteed once one of them is excluded (e.g. a shared card).
  Compute and memory are paired separately. When compute cannot be joined it remains unknown, with the reason
  in the card's `metric_gap`: `no_metrics` (no per-GPU compute metrics yet), `id_mismatch` (ids cannot be paired
  one-to-one), `placement_conflict` (the two Pod views disagree on the cards), `invalid_indexes` (the placement
  contains invalid or unreadable indexes), `several_nodes` (the same Pod is listed under several nodes; if
  exactly one of them is a fresh observation, that one is still paired) and `shared_card` (several Pods map to
  the same card).
- `UseOversoldResource` describes actual idle-time allocation for a scheduled workload. It differs from
  submission policy and quota sharing. Borrowing stays inside owned capacity; the explicit Pod view can locate it,
  borrowed GPU counts are never added to the physical total.
- Queue guidance considers submission policy, quota capacity and per-pod specifications while preserving
  the scheduler's reason. Missing evidence does not justify a definite scheduling conclusion.
  The overview queue starts collapsed, showing the total, risk count and first two workload names.
  Expanding reveals the full list; background refresh preserves the expanded state.
- Charts retain workload/pod/GPU dimensions and source timestamps in fixed 120-second buckets. Late points
  can revise buckets; gaps are not zero. Metrics remain available without a physical-node mapping, and
  current physical ownership is not backfilled into history.
  Each round updates hourly totals before expiring raw points according to `retention_hours`.
  The collector records the cutoff in `metric_retention`. Once any part of an hour has expired,
  its totals stay fixed across restarts and retention increases.
- A complete empty workload list confirms that the workspace has no workloads. If the nodes and
  both Pod views confirm zero allocations, this period contributes observed time at 0% physical
  utilization. Failed reads and incomplete pagination remain gaps.
- Home highlights the **GPU allocation rate** and **task compute mean**. The smaller figures below them show
  allocated / total GPUs and the estimated pool compute mean respectively. Overview places the three
  percentages side by side. A GPU allocated to a task counts toward allocation even at 0% compute.
- The **GPU allocation rate** divides the monitored workspace's running task GPU count
  (`pool_scheduled_gpus`) by physical pool capacity (`physical_gpus`). Each task contributes its scheduled
  count, falling back to requested GPUs only if the scheduled count is missing. A known zero stays zero.
  Borrowed GPUs count once and do not increase capacity. If a running task lacks both counts, the total,
  allocation rate and pool estimate remain unknown and unmapped cards cannot be certified idle. Missing
  or zero capacity, or a task count exceeding physical capacity, also leaves the rate unknown.
  Mapped allocation covers only GPUs with known placement.
- The **task compute mean** (`task_compute_mean`) averages the latest fresh readings across GPUs in running
  tasks, including unmapped idle-time tasks. Each GPU with a valid reading carries the same weight.
  Unallocated GPUs and missing or stale readings are excluded.
- The **estimated pool compute mean** (`pool_compute_estimate`) divides the sum of per-GPU compute
  readings for running tasks in the monitored workspace by physical pool capacity, counting borrowing once.
  Unlocated workloads prevent counting unmapped cards as measured idle GPUs. It is not a complete per-card measurement of the whole tenant.
  The value also requires fresh topology/workloads, complete per-task compute metrics, counts within physical capacity,
  no conflicting/shared mappings, and no mapped allocation outside the running workload set.
  Home and overview cards show a value or concise reasons, such as “8 GPUs saving” or “2 GPUs missing metrics”.
  Hover, focus or tap the explanation control for the formula, all blocking reasons and data completeness.
  The backend remains the source of the value; the frontend explains a missing value from the same API snapshot.
  It neither substitutes zero nor relaxes the completeness checks. Stale mappings describe last-seen allocation,
  without claiming that the workload is still saving or stopping now.
- In the [demo](DEMO.en.md), 20 of 32 GPUs are allocated. Two of those GPUs lack compute readings.
  Allocation remains 62.5%, the task compute mean uses the other 18 GPUs, and the pool estimate is unavailable.
- The heatmap distinguishes physical allocation from measured compute. Only confirmed unallocated cards
  display `0`, requiring fresh, consistent nodes, workloads and both Pod views, with no unlocated running workloads.
  Located borrowed cards show the workload; compute stays unknown when metric indices cannot be safely joined.
  Failed or stale sources, inconsistent node requests and incomplete mappings leave unmapped cards at `?`.
  The owning quota retains priority; reclaimed borrowers release resources and requeue.
  Scheduling also depends on node health, CPU, memory and quota policy.

- Workload and user detail pages may retain last-successful stale metrics and mark them; the overview task
  mean uses fresh metrics only.
- Low-utilization cues use a ten-minute mean with at least five minute samples. Stale values remain visible
  but do not trigger that cue. CPU/RAM utilization is a percentage of the pod limit; requested amounts are separate.
- Attribution comes from RAM owners/submitters, not CloudMonitor's account-level `userId` or individual
  processes inside shared containers.
- GPU hours use workloads successfully read in the current round with status Running. Long gaps count at
  most twice the degraded interval; known zero scheduled GPUs remain zero. UTC-hour buckets retain 32 days;
  fractional boundaries are estimated by hourly overlap. These are observed estimates, not billing records.
  Usage is measured when the workload list is read. A job missing from a complete list, including
  an empty one, stops accruing usage. When the job returns, counting resumes at a new dequeue time
  after the last confirmed absence, or at the next running observation if no such time is known.
  This can undercount by one polling interval. The upgrade cannot reconstruct past absences.
  History accumulates known GPU-seconds. Existing hourly records cannot recover how long both the
  scheduled and requested GPU counts were missing.

- The quota pages count workloads by two rules at once: submitted to the quota (including subquotas) or running on its bound nodes; each workload counts once and is tagged as a parent-quota job or as lent to an idle-time job; borrowing direction is always “borrowing in / lending out”.
  User occupancy includes running, nonqueued workloads only. Saving or stopping workloads with trusted mappings still appear in physical occupancy. Unknown workloads and stale or conflicting mappings count as unknown; they do not establish a lender or parent-quota placement.
  Weekly figures on a quota page reuse the ranking feature row (the root uses its own row) and are cached for ten minutes per window. A failed read marks that block and retains its last successful result while nodes and workloads keep refreshing. Failed or stale member attribution is shown as degraded, and usage attributed from the root remains unknown.
  Quota names in the overview, workload tables, node pages and user tables open the quota page. Method notes on the overview panels are collapsed under “How it is computed”.

### Weekly feature ranking

The default window runs from Monday 00:00 Beijing time (Asia/Shanghai) to now; last week is the
previous full configured reporting week. The timezone, weekday and rollover time are configurable. Rolling windows remain available. PAI window and dimension choices are
independent of bare-metal pages and survive automatic refresh. Child submissions belong to their submission Quota. Root submissions additionally belong to the unique
child Quota matched through workload `UserId`, workspace member `Roles`, and
`CommonQuotaConfig.allowedRoles`. Usernames, generic `PAI.*` roles, and root-quota roles do not identify
features. Missing or ambiguous matches, failed/incomplete reads, and stale snapshots stay unattributed.

The root has a separate, unranked row. Its task hours remain **direct submissions**, with attributed and
unattributed GPU-hours exposed separately; platform quota counters may include children. Feature hours
include direct submissions plus attributed root usage. These views overlap: global `totals` count usage
once. Borrowed hours, compute metrics, CPU/RAM time and job counts follow the same attribution.

**Historical windows use current roles**, since historical memberships were not recorded. A role change
can change past feature distributions without rewriting task history, submission Quotas or user totals.
`feature_attribution` exposes the basis, timestamp and freshness; `users[].quotas` retains submission Quotas.

Configure the installed version in private `config/pai.toml`:

```toml
ranking_timezone = "Asia/Shanghai"
ranking_week_start = "monday"
ranking_reset_time = "00:00"
```

For example, `America/New_York`, `sunday`, `06:30` starts each week on Sunday at 06:30 New York time.
The next ranking request uses the updated rule, including historical queries; it does not erase history.
These fields control weekly rollover, not the page's 120-second auto-refresh or collector cadence.
Validate before applying with `GPUMON_ROOT=/path/to/runtime uv run python -c
'from gpumon.pai.config import load_pai_settings; load_pai_settings(); print("PAI config OK")'`.
Unknown zones, invalid weekdays and malformed times fail validation. Install the supporting version before
adding these fields. IANA timezone data is supplied by the system or the bundled `tzdata` dependency.

Weeks follow the local calendar across daylight-saving changes, so last week may contain 167 or 169 hours.
If the configured wall time does not exist during a spring-forward transition, it shifts forward by the gap;
if repeated during fall-back, its first occurrence is used. API fields `timezone`, `week_start`, `reset_time`
and CSV metadata state the rule; page dates and CSV local timestamps use that timezone.

Rolling windows count back from the request time. For example, the last 12 hours at 15:45 start at 03:45.
History remains in UTC-hour buckets. If a boundary is not aligned to a UTC hour (including fractional-offset
zones), resource-seconds and metric sums/counts in that boundary bucket are apportioned by overlap duration.
This preserves additive totals between adjacent windows but cannot reconstruct within-hour starts, stops or
missing observations; job counts include jobs present in the overlapping bucket. `boundary_estimate=true`
flags this in the API and CSV. An ongoing hour is not discounted a second time. Exact hourly-aligned
boundaries, including the default, retain the existing accounting.

- **Task GPU hours** include regular and borrowed workloads; borrowing is a subset of the occupied total. Root workloads
  may also count toward their uniquely matched feature; global totals count each workload once.
- **Current quota / usage / occupancy** come from the latest quota snapshot and always describe now, even
  when last week is selected. A stale snapshot is flagged. Allocated GPUs and ancestor-quota allocations appear in the
  usage tooltip; they are not the feature's task usage.
- **Window quota occupancy** divides observed quota used GPU-seconds by capacity GPU-seconds over the same
  intervals, weighting quota changes by duration. It uses the platform's `gpu_used` counter, which may exclude borrowing within the pool. Parent usage can include children; neither capacity nor usage can be added across levels.
  Missing data, zero capacity or no historical denominator leaves occupancy unknown; current capacity is
  never used to reconstruct history.
- **Compute while occupied** divides effective GPU time by measured occupied GPU time and reports its coverage. Compute is not quota occupancy, and occupancy is not
  compute efficiency.
- Quota history starts at the first observation after this feature was deployed and integrates the previous
  snapshot (the quota catalog refreshes about every five minutes). The first observation is not backfilled,
  failed snapshots are not carried forward, and long gaps count at most twice the degraded interval. Pool
  coverage appears in the summary; a quota whose coverage differs clearly from the pool is marked in its row.
  With partial coverage, occupancy describes only observed intervals, and task history may be longer.
  Quota history is kept for 32 days with the same hourly boundaries as task rankings.
- The ranking summary shows window occupancy, estimated pool compute mean, occupied GPU hours (deduplicated
  across tasks), compute efficiency while occupied, current pool task occupancy and active features (active users in the user view).
  **Window occupancy** divides occupied task GPU-hours, including borrowing, by physical capacity GPU-hours
  over the same valid intervals as the estimated pool compute mean. Partial coverage describes only the
  observed intervals. A missing or zero denominator yields “—”. Changing the window leaves current pool
  task occupancy unchanged. “Near full” (window quota occupancy ≥ 90%) and “Low compute” (occupied-time compute efficiency
  < 10%) are cues only and do not change the order. Attribution rules, current-role history recalculation, observation times and denominators live in the collapsed reporting disclosure.
  The member-attribution update time includes the reporting timezone.
- In feature usage bars, solid is direct submissions and outlined is attribution from the root quota, with both GPU-hour values, measurement time and denominators
  available by clicking the entire Feature row. The arrow beside its name supports Tab, Enter and Space. The root quota remains a separate unranked group; its unattributed amount stays visible and reasons are in the disclosure.
  Borrowing is the purple strip below the bar, on the same scale and a subset of the total. Within a row the displayed split adds up
  to the total; the CSV keeps exact values. When member roles are stale or unavailable, attribution values show “—”, the heading is
  marked “Attribution degraded”, a short visible warning links to the details, and the order is labeled “Provisional order: direct GPU-hours only”.
  Normal-state explanations no longer occupy the space above the ranking. Summary cards retain core values and coverage. Open disclosures survive dimension changes and refreshes.
- **CSV export** includes the window, generation time, task-history start, truncation flag and every returned
  row. Feature exports add capacity GPU hours, used GPU hours, observed hours, expected hours,
  excluded absence hours, the coverage basis, coverage and compute metrics
  for checking weekly reports. Unknown values are empty; exporting never sends reports or messages.

Pages refresh every 120 seconds while retaining scroll, filters and expanded sections; typing in the
search field postpones refresh. Requests run in the background while the current view stays usable.
Successful responses update existing rows, values and chart series; chart instances and legend choices
survive. Failed requests retain the last successful view and display a stale-data notice until recovery.
Frontend version checks remain separate: a newer bundle prompts a reload without reloading automatically;
the existing script/style failure recovery message is also retained.
Source details include fetch times, sample times and failure categories.
Collection failure does not imply a failed cloud node, and no visible allocation does not guarantee
schedulable capacity. Health guidance never restarts DSW, stops DLC or changes cloud resources.

## Owned-pool borrowing and audit metrics

On 2026-10-10 this project aligned the owned-pool interpretation with provider confirmation:

- `UseOversoldResource` / oversold means temporarily borrowing unused nodes from other quotas in the owned pool.
  It adds neither physical GPU capacity nor additional GPU resource charges. Never add borrowed GPUs to pool capacity.
- Node and GPU placement can be confirmed through the explicit borrowed Pod query. Missing mappings remain
  unknown and do not establish a donor team. The owning quota always has priority; when reclaimed,
  the borrowing workload pauses, releases resources and requeues. Do not imply an extra compute pool or guaranteed permanent termination.
- Borrowed GPU time belongs to the **borrowing workload's submitting feature/user**, not an inferred donor team.
  Features follow child submissions or current member-role attribution of root tasks; users follow RAM owner/submitter. The root stays separate and unranked.
- Existing Quota `gpu_used` / `occupancy_pct` remain **quota accounting counters**, which can exclude borrowing.
  These counters are not physical pool occupancy or GPU compute utilization.

The audit separates three questions:

1. **Occupied GPU time:** `gpu_hours` integrates observed running scheduled GPUs, including borrowing once.
   Requested GPUs remain the fallback when scheduled counts are unavailable. `borrowed_gpu_hours` is a subset;
   legacy `oversold_gpu_hours` is an alias, not another amount to add. Queued/paused intervals do not accrue.
   A failed workload read or absence from a complete list also breaks continuity. A new dequeue timestamp
   after the latest interruption establishes the restart time. Otherwise accounting resumes when the workload
   is observed running again. Other workloads present throughout continue accruing usage.
2. **Compute while occupied:** each per-GPU compute sample represents 60 seconds.
   `measured_gpu_hours = min(occupied GPU-hours, compute sample count / 60)` within each workload/hour.
   `effective_gpu_hours` weights that measured time by compute utilization; `hardware_efficiency_pct` divides effective by measured time.
   `gpu_metric_coverage_pct` reports the measured share of occupied GPU time. Missing samples are neither zero nor extrapolated to a full hour.
   Legacy `compute_mean` remains a sample mean; audit tables use GPU-time-weighted efficiency.
   GPU busy percentage is not FLOPS or training throughput efficiency.
3. **Window occupancy and estimated pool compute mean** use `cluster` history, integrating observations with physical capacity counted once.
   `task_utilization_estimate_pct` is workspace effective GPU time / physical pool capacity GPU time over the same valid intervals.
   `task_occupancy_pct` is occupied GPU time / capacity over those intervals. Borrowing contributes usage without adding capacity.
   This estimate covers the configured workspace; undisclosed workloads of other workspaces are not in its numerator.
   `task_estimate_coverage_pct` reports the observed share of the selected window in the page and CSV.

Cluster history starts when this audit feature is enabled, retains 32 days and never backfills past capacity from today's state.
`physical_utilization_pct` is available only when all physical card states/compute are known; unmapped borrowing remains unknown
in compute statistics even when the heatmap displays original-quota idle `0`.
`physical_metric_coverage_pct` reports confirmed capacity-time coverage. Cluster estimates and per-feature/user metrics can cover different
intervals, so compare their coverage too. CSV carries `cluster_*` metadata and per-row occupied/borrowed time, efficiency and coverage.

### Quota time coverage

Quota time coverage is `observed_quota_hours / expected_quota_hours × 100%`. Expected hours
equal the selected window minus time when a **successful, complete quota snapshot confirmed that
the quota did not exist** (`absent_quota_hours`). Deleted periods are excluded from the denominator;
they are not added to observed time or filled with zero-capacity records.

A quota that exists but has missing capacity or usage counters still has missing observations.
Failed collection, long outages and older periods without presence evidence remain in the denominator.
An ID missing from today's snapshot does not prove it was absent throughout an earlier window.

The collector separately integrates complete-catalog observation time and each ID's presence,
subject to `max_gap`; failures break continuity. Newly discovered IDs can exclude earlier periods
when complete snapshots confirmed their absence. Older databases without presence history retain
the original window denominator. Evidence-backed historical corrections can use
`quota_absence_override`, retaining a reason and backup and avoiding overlap with collected history.
Exclusions do not change task GPU hours, quota capacity or quota-reported occupancy.

For example, a 24-hour window with 8 hours of confirmed absence and 15 hours of valid observations
has coverage of `15 / (24 - 8) = 93.75%`. The remaining hour stays missing. The API reports
`quota_coverage_basis=window_excluding_known_absence`; details and CSV retain
`observed_quota_hours`, `expected_quota_hours`, `absent_quota_hours` and percentage
`quota_coverage_pct`. If the quota is confirmed absent throughout the window, the denominator is
zero, coverage is `null`, and the page shows “—”.

Deleting and recreating a quota changes its ID. Matching names do not automatically merge history.
Before a manual merge, verify the workspace, parent quota and intervals, preserve a backup, and
check usage, capacity and presence history together to avoid double counting. Current names or
capacity cannot reconstruct missing historical evidence; confirmed absence affects only the denominator.

A user may hold access roles for several features. Child-quota submissions always follow the task's
`QuotaId`. Root-quota submissions are additionally attributed only when current roles uniquely match
one feature. Multiple matches stay in the root's unattributed usage as `multiple_features`; usage is
neither divided nor counted twice. These root attributions use current roles, so role changes can
change historical rankings; they are not snapshots of roles at task runtime.
One `UserId` remains one user with separate submission-quota breakdowns; identical display names with
different IDs are not merged. Several roles mapping to the same quota ID still form one feature match.

## Production deployment

The distribution includes the collector module but **does not install a cloud CLI, create identities,
or enable a PAI service automatically**. Existing systemd and Compose services handle bare-metal
monitoring. Configure a separate PAI collector service and CLI for your deployment:

- Use a dedicated non-login service account and pin the CLI version/checksum. Inject credentials only into
  the collector; Web must not read them. Ensure a CLI profile cannot override the intended environment identity.
- Create a separate data directory and grant Web read access through a shared group. Collector umask is
  0027, normally producing 0750 directories and 0640 database files. Check existing directory permissions
  separately. A persistent writer maintains WAL/SHM for read-only readers.
- Bound memory, CPU, tasks and API requests, and measure at least one complete collection cycle.
  Configured limits, round wall-clock duration and actual resource consumption are different measurements.
- Back up the bare-metal and PAI databases separately using SQLite online backups. Restart the separate
  collector after upgrading; stop it when rolling back to code without PAI, retaining data and credentials.
- Protect access with authenticated HTTPS. PAI data is excluded from the anonymous GPU summary, and there
  is no application-level rule restricting each user to their own workloads.

## Read-only API

| Endpoint | Contents |
| --- | --- |
| `/api/pai/status` | Enabled state, source health and coverage summary |
| `/api/pai/overview` | Complete current snapshot |
| `/api/pai/nodes` / `/api/pai/workloads` / `/api/pai/users` | Node, workload or user subsets |
| `/api/pai/metrics/series?workload_id=...` | One hour by default, configurable to 1–6 hours; at most 20,000 source points with `truncated` on overflow |
| `/api/pai/ranking?window=week` | Current week by default, `last_week` for the previous week; existing rolling windows remain valid. Returns `features` and `users` (at most 200 each), separate `root_quota`, deduplicated `totals`, and `feature_attribution` |

`/api/pai/status` reuses the collector's summary and updates source ages and the poll interval on each request.
When inputs change, sources or samples expire, or an older database lacks the summary, the API derives it
from one SQLite read snapshot without computing recent means or user details.

Overview `summary` adds `task_compute_mean` / `task_measured_gpus` and `cluster_compute_mean` /
`cluster_known_gpus` / `cluster_unallocated_gpus`. The legacy `compute_mean` remains the fresh mapped
physical-GPU mean. `metric_denominator` is the physical count. The task mean uses `task_measured_gpus` as its denominator.

## Validation, demo and limits

The frontend requires no build. [index.html](../web/index.html) loads `web/js/pai-*.js` in dependency
order, followed by [pai.js](../web/js/pai.js) for module registration, the home card and tab routing.
See the [snapshot model](../web/js/pai-model.js) and [cards and nodes](../web/js/pai-cards.js)
for displayed metrics. The workload, ranking and quota panels live in `pai-workloads.js`,
`pai-ranking.js` and `pai-quotas.js`.

Run `uv run pytest -q tests/test_pai.py` and `node tests/frontend_security.js`. With Playwright installed,
run `bash scripts/test-browser.sh tests/browser_pai*.cjs`. Set `CHROME_BIN` to select a browser.
These checks use the page's actual script order and synthetic data without calling cloud APIs.

The [live demo](https://mrzoyo.github.io/cluster-gpu-monitor/) uses `--with-pai` to generate fictional PAI
data without reading production settings, accounts or databases. Ordinary exports omit PAI; see the
[demo guide](DEMO.en.md).

There is no unified cross-platform identity, billing-grade accounting, per-PID attribution, exact physical
VRAM GiB accounting or PAI ranking history beyond 32 days. Cloud metrics may arrive late or remain missing,
and physical mappings may be incomplete. Overlapping reads do not guarantee complete data after a fixed delay.

API references: [ListQuotaWorkloads](https://help.aliyun.com/zh/pai/developer-reference/api-paistudio-2022-01-12-listquotaworkloads),
[ListQuotas](https://help.aliyun.com/zh/pai/developer-reference/api-paistudio-2022-01-12-listquotas),
[DescribeMetricList](https://help.aliyun.com/en/cms/cloudmonitor-1-0/developer-reference/api-cms-2019-01-01-describemetriclist).

`current_ancestor_allocated_gpu` is the ancestor allocation counter, not the hidden idle-time donor mapping.
`current_borrowed_gpu` remains a legacy API alias for that counter; CSV uses the explicit name.
