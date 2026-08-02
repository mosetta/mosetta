# @distrojs/feature-map

A small distrojs application that draws a delivery plan as colour-coded blocks: features grouped by
wave (the priority axis) or by status, with day totals and a progress bar.

The plan is **content**, not code — it lives in a page revision, so the module renders whatever plan
it is given and the data never enters the bundle.

## Usage

```sh
node scripts/planToPage.mjs <plan.json> "Page title"   # writes pages/map/versions/1.json
pnpm dev --port 4400                                    # open the printed address
```

`<plan.json>` is any JSON with two arrays:

```jsonc
{
  "features": [
    {
      "id": "CORE-ROUTING-1",          // shown in the block header
      "title": "Client-side routing",
      "summary": "SPA transitions and pattern routes",
      "estimateDays": 3,
      "spentDays": null,               // filled in once the feature is closed
      "status": "none",                // done | in-progress | partial | none
      "wave": 1,                       // priority: the lower, the sooner
      "orderInWave": 3
    }
  ],
  "waves": [
    { "index": 1, "title": "Editor", "days": 18, "milestone": "full content-manager loop" }
  ]
}
```

Statuses drive the colours (green — done, blue — in progress, amber — partially there,
grey — not started). Re-run the script after every plan change: the revision is overwritten in place.
