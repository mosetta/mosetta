# @mosetta/telemetry-core

Record events and propagate one trace ID through a request. Supply an `ITelemetrySink` to receive the bounded event batch when the request finishes. The emitter validates event attributes and redacts sensitive values before delivery.

The package depends only on `@mosetta/core`. The client batches first-party beacons. The optional HTTP sink sends events to a configured collector.
