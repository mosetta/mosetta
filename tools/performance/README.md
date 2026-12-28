# Feature performance

The unit of load is a completed user operation. One order includes a write and an independent read of the order and stock. The HTTP generator is one Node 24 process. It starts operations on a clock and drains outstanding work at the end of each step. Chromium is optional and runs separately.

## Run

```sh
pnpm perf list
pnpm test:perf
pnpm perf run --target stage-vps --profile smoke
pnpm perf run catalog.read --target stage-vps --profile steady
pnpm perf run --target stage-vps --profile capacity --out /tmp/feature-capacity
pnpm perf run --target stage-vps --profile isolation
pnpm perf run --target stage-vps --profile capacity-100 --out /tmp/feature-100
pnpm perf run --target stage-vps --profile capacity-minute --out /tmp/feature-minute
```

Local tests do not need credentials. Live runs are for operators of the Mosetta VPS stage. They require a free stage, GitHub CLI access to check active runs, the stage sign-in secret, the stage account pool, and the vps10gb SSH alias with access to Docker and cgroup v2. The legacy stack also requires access to the Caddy network namespace. The manual **Performance** workflow runs from main and shares the stage deployment lock. Do not start a canary or a second local run during measurement. Never point this workflow at customer sites.

Two fresh owner leases each create a site. Each publishes a tile backed by 32 categories, 4,096 products and 4,096 initial orders. Only the leased owner can seed or place orders. On the legacy stack, the monitor temporarily inserts one Caddy route matching just those two hostnames. It copies the existing wildcard guards, fixes the upstream to the local runtime and checks the live configuration periodically. The remote process removes its own route on EOF or expiry. On a direct `mosetta-rt` primary, the monitor locks the cgroup directory for the lease and checks the private health endpoint, PID, SQL role and absence of balancing peers. It rejects ambiguous stacks. The report pins the image revision or, for unlabelled RT builds, the immutable Docker image ID. Native host aggregates include V8 calls and failures, context and HTML cache counts, SQL activity, peak open databases and file descriptors. These include all traffic on the measured primary during sample intervals. Cleanup verifies credential revocation, project removal, public 404 and pool release. A hard interruption can prevent project cleanup. In that case inspect the specific leases and run records before rerunning.

- **smoke** checks each selected operation on each project. Add `--browser` locally after installing Chromium in tools/e2e-canary to check public HTML and the signed-in page list separately.
- **steady** adds one minute at five operations per second.
- **capacity** raises the combined rate in 20-second steps. Each project receives half the load.
- **isolation** keeps B at one operation per second while increasing A. Compare B's latency with its own first step. At this sample size use multiple trials for tail estimates.

Mix-v2 reserves one anonymous catalog render every four seconds per site. It rotates the other slots through two reads, two page lists, two Workbench HTML loads and one checked order per seven operations. This keeps the guest probe within its own quota while the signed-in rate increases. A single named case always receives the entire rate.

Use capacity-v1 to reproduce the initial guest-heavy workload. The mix-v1 schedule is 30% uncached catalog SSR, 20% aggregate reads, 10% orders with readback, 20% authenticated Workbench HTML and 20% page lists. The contended order case is opt-in. The mix is synthetic. A run measures these two projects on one primary with the peer still connected. It does not estimate universal visitor counts.

## Verify 100 HTTP requests per second

Use **capacity-minute** to locate the highest clean one-minute step below the target. It runs the full two-project mix with 20-second steps through 20 operations/s, then one minute each at 30, 40, 50, 60, 70, 80 and 90 operations/s until a guard stops the run. Count only full minutes with every start and result verified. Check recovery, cleanup and the revision before drawing conclusions. The p95 threshold is reported separately. Only the final 90 operations/s step can confirm 100 HTTP/s.

Use **capacity-100** with no operation filter. The first nine steps use the ordinary capacity ramp through 80 operations/s. The final step schedules 90 operations/s for a minute on the same two projects. Each project has 2,700 operations including 384 orders with independent readbacks. The ceiling is 6,168 validated HTTP calls across both projects. Failed operations contribute zero verified calls, including an order whose receipt check failed. The usual backpressure and safety stops apply throughout.

The JSON field `confirmed100` requires all target starts and operations, at least 100 verified HTTP/s both in the minute and including drain time, no application failures, successful recovery, cleanup and a matching deployment revision. Keep profiling outside the target interval. The separate `sustainable` field evaluates latency and error rate. An early stop or successful short burst cannot prove sustained throughput.

## Add a case

Place a default export in `cases/<feature>/<name>.perf.mjs` with a stable id, title and execute function. Use the existing action identifier where possible. The function receives one project's fixture and a unique operation sequence number. It returns ok, status, serverTiming and optionally requests, dbMs and workerBusy. Validate the returned data and any expected side effects. Keep credentials, raw headers and request bodies out of reports.

Run the new operation by id. Discovery does not change mix-v1. Use a new mix version when changing weights and a new fixture version when changing data shape. Preserve deterministic work budgets in unit tests. Do not use shared CI latency as a merge gate.

## Read the report

HTML, Markdown and JSON contain the same aggregates. Compare like profiles, data sizes, generator locations, revisions and topology. Reported latencies include network time. Window throughput counts successful operations finished before load stops. The overall rate also includes drain time. View p95 by case and project to see problems hidden by the aggregate.

The ramp stops on backpressure, repeated failures, an invalid response, sustained slow responses, dropped starts, a throughput plateau, low available memory or loss of the monitor. The absolute limits are 320 operations per second and 128 in flight. A stopped step can be short. Its achieved rate is not a sustained capacity estimate. A failed recovery or bad application data invalidates the run. The generator reports CPU as a percentage of one core and scheduling lag. Tokio and libuv CPU also include non-database work.

## Compare project counts

```sh
pnpm perf run --target stage-vps --profile matrix --out /tmp/feature-matrix
pnpm perf run html.simple,catalog.order,mixed,catalog.ssr --target stage-vps --profile matrix --out /tmp/feature-repeat
```

Choose **matrix** with an empty operation in the manual Performance workflow. This profile needs ten free test pairs. Prepare all ten independent sites once, then direct the total scheduled rate at A, A–B and A–J in turn. Only these ten hosts temporarily use the local runtime and test control route. Versions, projects and data stay on the same primary for the series. Each operation has its own ladder and runs independently. The whole matrix uses one HTTP generator.

To repeat specific rows, pass their IDs separated by commas without spaces. The selected rows keep their usual order and use all three project counts on fresh sites. Keep the original and follow-up reports separate, especially if a recovery check failed. A manual Cloudflare canary may run concurrently only after GitHub confirms the VPS job completed with its measurement steps skipped.

The stage builder checks and releases each palette. Page creation and publication go through MCP. Preparation time and builds are outside the measurement window.

- On legacy, Caddy serves a constant 1 KiB response directly. Node serves the retired path's exact 404 body before dispatch. Neither control reads the project database.
- On Rust, `rt.static` verifies the editor version in the public static code catalog. `rt.perimeter` expects the exact 403 response on the public capability path. Both run without the owner cookie. These controls measure different responses from the legacy pair and have separate IDs.
- For a cache hit, require the expected site marker, a cache phase and no render. A server-rendered reply at the same URL is measured separately if the cache cannot be primed. Distinct URLs require both the unique marker and a live render.
- An empty action echoes the input. The point lookup selects one product by primary key. The aggregate query joins categories, products and order lines. A new order writes two lines and updates inventory in a batch, then the test reads the receipt and verifies the totals. Each order counts as one operation and two HTTP calls on success.
- Mixed traffic rotates the seven signed-in slots from mix-v2 and reserves one catalog SSR every four seconds for a single project, every two seconds across multiple projects. Matrix live SSR uses the owner's session and unique query values. The cache and repeated URL probes are anonymous. Workbench HTML and the page-list action are also measured in isolation. No browser timing is included.

Six-second screening steps are followed by a ten-second repeat of the last clean target when possible. Stop escalation on missed starts, errors, or p95 at or above 2.5 seconds. The existing in-flight and health limits still apply. The report distinguishes successful completions per second including drain, HTTP calls per second, scheduled rate, and the subset meeting the 500 ms latency budget. An early stop never qualifies for the best step. Results are short-run observations. A ceiling without errors gives a lower bound. Review the repeat, sample sizes and recovery before extrapolating. The monitor has a 40-minute deadline for the matrix and ends before the stage users expire.

When the next failed target is at least 40% higher than the highest clean target, the runner can add one independent eight-second midpoint after all cohorts. This requires a confirmed worker-capacity refusal and a clean repeat. Quotas, invalid data and missed starts are excluded. The initial ladder and the midpoint remain separately visible in the report.
