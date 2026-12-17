# @mosetta/telemetry-core

Record events and propagate one trace ID through a request. Supply an `ITelemetrySink` to receive the bounded event batch when the request finishes. The emitter validates event attributes and redacts sensitive values before delivery.

The package depends only on `@mosetta/core`. The client batches first-party beacons. The optional HTTP sink sends events to a configured collector.

A `RequestTrace` or `TelemetryHandle` context may carry `attrs`. Every event of that scope gets them; the event's own values win. Use them for facts known only after the scope started. The host tags a page request with the experiment branches a visitor was served: `experiments` holds them as JSON, `experimentsPreview` is `true` for a QA link, and one `exposure` event is counted per experiment. A browser ingest token carries the same two claims, so browser events arrive tagged.
