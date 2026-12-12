---
title: Telemetry and MQL
shortTitle: Telemetry
group: Architecture
description: Investigate errors and performance in Workbench, query telemetry with MQL, and save alert rules and dashboards.
slug: telemetry-and-mql
order: 6
---

# Telemetry and MQL

In Workbench, open **Telemetry → Health** to see how pages and tile versions are performing. Health compares the selected period with the preceding period and groups errors with the same fingerprint. Open a representative error to see its trace and symbolicated stack. When the event identifies a tile node, you can open that node in Canvas. Source excerpts require code access.

Open a Health query in **Explorer** to see or change its MQL. Explorer suggests project event fields, including declared palette attributes. Choose a table, chart, KPI, or funnel view. You can sort the table, show or hide columns, and export the dataset as CSV or JSON.

## Write an MQL query

Filter events before the first pipe. Common fields include `event`, `route`, `stage`, `level`, `status`, `duration`, and `traceId`. Use `attrs.<key>` for custom attributes, `has:<field>` to check presence, and double quotes for values with spaces. Combine conditions with `AND`, `OR`, `NOT`, and parentheses.

```text
last=1h route="/checkout" (status>=500 OR level=error) | limit 20
```

Add an aggregate to summarize events. Use `by` to group by fields, and `time(5m)` to group by five-minute buckets. `error_rate` is a percentage. `p99(duration)` measures tail latency in milliseconds, `uniq(visitor)` counts distinct visitor hashes, and `count_if(...)` counts matching events.

```text
last=24h | stats count, error_rate, p99(duration), count_if(status>=500) by route | sort count_if desc | compare prev
```

Use `compare prev` to compare with the preceding window of the same length. `compare 24h` and `compare 7d` shift the comparison window back by that interval. The result includes previous values, absolute differences and percentage changes keyed by metric. Percentage change is empty when there is no nonzero baseline.

A funnel counts visitors who completed up to six steps in timestamp order. Optional grouping uses the value at the first qualifying step. Each step reports the percentage of visitors who made it from the first step and from the previous step.

```text
last=24h | funnel (event="checkout.view") -> (event="checkout.submit") -> (event="checkout.success") by attrs.variant
```

## Full detail and Trends

Use **Full detail** to browse events, traces, custom attributes, and funnels for the last 14 days. Use **Trends** to summarize retained minute buckets for up to 180 days by route, event name, or stage. Trends support counts, visitors, traces, errors, error rate and p50/p95 duration. Explorer shows a warning when a query needs detail outside its retention window.

## Alerts and dashboards

Under **Alerts**, the built-in rules watch for groups of tile errors or 5xx responses and slow Server Actions. Open a rule to change its metric, threshold, window, or target. You can disable a rule or mute it until a specific time. Active rules appear on Workbench Home and beside affected pages, Canvas nodes, and palette versions when telemetry contains those identifiers. Use **Create alert from query** in Explorer to start a rule from an aggregate.

Open **Dashboards** to start with Site health, Performance and Server Actions, or Engagement and funnel. A dashboard has a shared time window. Add, reorder, and open each widget in Explorer to examine its query. **Save to dashboard** takes the current query and visualization from Explorer.

## Query over HTTP or MCP

Use an authorized project session or bearer token with the site's `POST /__mosetta__/telemetry/query`. Send an individual `{ q, from?, to? }` or a batch of up to twelve named queries. Supply ISO timestamps for explicit bounds. Authorization and project selection happen once per HTTP request.

```json
{
  "queries": [
    { "id": "errors", "q": "last=1h | stats errors | compare prev" },
    { "id": "checkout", "q": "last=1h | funnel (event=checkout.view) -> (event=checkout.success)" }
  ]
}
```

Batches return `results` with an `id` and a dataset or error for each item. A dataset includes its kind, columns, rows, and time-window metadata with any retention warnings. The available kinds are `events`, `kpi`, `table`, `timeseries`, and `funnel`.

An MCP client can discover a project's schema with `telemetry_schema`, execute MQL with `telemetry_query`, read the Health summary and active alerts with `site_health`, and inspect a trace with `lookup_trace`. Use `list_dashboards` and `save_dashboard` to work with saved dashboards. Grant **Manage telemetry** when creating a program key that needs to save dashboards. Saving validates every widget's query.
