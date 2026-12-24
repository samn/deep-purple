# Smoke & Rain — HRRR forecast map

A static single-page app that animates the next two days of NOAA HRRR
forecasts — **near-surface smoke** and **precipitation rate** — on a map
centered on your location. All data is read directly in the browser: map frames
from [NOAA's public HRRR archive](https://registry.opendata.aws/noaa-hrrr-pds/),
the point readout from [dynamical.org](https://dynamical.org). There is no
backend.

<img src="docs/screenshot-desktop.png" alt="Desktop screenshot" width="720" />
<img src="docs/screenshot-mobile.png" alt="Mobile screenshot" width="200" />

## How it works

1. Map frames are **byte ranges of NOAA's GRIB2 files** on `noaa-hrrr-bdp-pds`
   (public + CORS-enabled; `src/lib/noaa.ts`). Each run and forecast hour is one
   file, with a ~10 kB `.idx` listing beside it that gives every field's byte
   offset. The latest run is the newest one whose last hour has a listing, so
   finding it takes a request or two, looking back from the device's clock.
2. The two runs are **spliced on valid time** (`src/lib/splice.ts`). HRRR runs
   the 18-hour forecast every hour and the 48-hour one only at 00/06/12/18 UTC,
   so neither alone is what you want: the hourly run is fresher (and more
   skilful) but stops at +18 h, while the six-hourly run reaches +48 h with a
   nose up to five hours stale. Every forecast hour is served by whichever run
   has the newest init that still reaches it, and hour 0 of the timeline is the
   newest init in play. One consequence is that the timeline is not always 48
   hours long: with the six-hourly run five hours behind, +48 h of _that_ run is
   +43 h of the timeline, and that is where the scrubber ends. An hour missing
   from one run is read from the other, and so is rain at a run's hour 0, which
   NOAA fills with zeros. Losing a whole run is survivable too: the map falls
   back to whatever the other one covers. The map opens (and playback loops
   back) to _now_ on that timeline, not hour 0: a run is an hour or two old by
   the time it is published.
3. A **pure-TypeScript GRIB2 decoder** (`src/lib/grib/decoder.ts`) decodes
   complex-packed messages (DRS templates 5.0/5.2/5.3) — no WASM, no COOP/COEP
   headers needed. Unit tests cross-validate it element-wise against the native
   [gribberish](https://github.com/mpiannucci/gribberish) library.
4. A **Web Worker** does the reading and streams frames progressively: every
   6 h first (playable after ~7 MB), then the rest of the rain, then the rest of
   the smoke, 3-hourly before hourly. That is ~35 MB in all, five sixths of it
   smoke, so a layer that is switched off isn't downloaded (the choice is
   remembered), and with the browser's data saver on smoke stops at 3-hourly.
   Fields are quantized to log-scale bytes (block-max downsampled 2× on
   phones) and kept PackBits-compressed, a few percent of their raw 1.9 MB.
   Reads time out and retry, a layer that can't be loaded at all says so, and an
   open tab looks for a newer run every 15 minutes and offers it.
5. Frames render on the **GPU** via a MapLibre custom layer: a fragment
   shader inverts each screen pixel through the Lambert conformal projection,
   maps two frame textures through the palette LUT, and crossfades the
   colours (not the bytes, where 0 means "nothing") — so animation costs the
   CPU almost nothing. Where the shader won't
   initialize, a fallback renderer paints frames in the worker through a
   precomputed **Lambert-conformal → web-mercator index map** and blits them
   into MapLibre canvas sources (`?gpu=0`/`?gpu=1` force a renderer).

## Develop

```bash
npm install
npm run dev            # live app against the real data
npm run test           # unit tests (decoder vs gribberish oracle, projection, colormaps, ...)
npm run test:e2e       # Playwright: behavior + visual snapshots, offline via recorded fixtures
npm run lint && npm run typecheck
npm run format         # oxfmt; CI fails on unformatted files
```

Useful dev scripts:

```bash
node --experimental-strip-types scripts/spike-read.ts     # end-to-end frame read + network stats
node --experimental-strip-types scripts/inspect-store.ts  # dump the point store's hierarchy/metadata
node scripts/screenshot.mjs                               # screenshot the running dev server
npm run fetch-grib-fixtures                               # refresh unit-test GRIB messages (pinned date)
npm run record-fixtures                                   # top up e2e HTTP fixtures (keeps recorded init time)
npm run record-fixtures -- --prune                        # also drop bodies nothing requested any more
npm run record-fixtures -- --fresh                        # re-record from scratch (new init: refresh snapshots)
```

### Testing notes

- Unit tests treat native gribberish as an **oracle**: real HRRR PRATE/MASSDEN
  messages are decoded by both implementations and compared element-wise;
  projection math is checked against gribberish's computed lat/lon grid.
- Playwright replays recorded forecast traffic (`tests/fixtures/http/`) and a
  local Natural Earth basemap style, with pinned clock, timezone, and
  geolocation — fully offline and deterministic. Visual snapshots run on
  chromium (desktop) and webkit (iPhone 14 viewport). After changing
  rendering intentionally, refresh with `npm run test:e2e:update`.
- CI runs in the `mcr.microsoft.com/playwright` image matching the pinned
  `@playwright/test` version so snapshots render identically.
- Fixture recording is **incremental**: bodies already in the manifest are
  replayed from disk, so adding coverage never moves the recorded init time
  (and never invalidates the committed visual snapshots). `--fresh` re-records
  against the latest init and does require `npm run test:e2e:update`.
- `tests/e2e/readout.spec.ts` asserts the temperature/dew-point values the
  pinned fixtures hold at the manifest's `point` location; if you re-record
  with `--fresh`, update those expected values too. It also asserts the loading
  priority — that the first progressive frame pass is fully requested before
  the point store is touched.
- Recording freezes both runs, and with them the splice: anything unrecorded
  404s, like a run that isn't published yet. The manifest carries the results
  out to the specs — `maxHours` (where the timeline ends), `runs` (each run's
  init and how many hours it serves) and `coarseLeads` —
  so nothing hard-codes a 48-hour forecast that a given recording may not have.

## Deploy (Cloudflare)

The build is fully static — any static host works.

```bash
npm run build
npx wrangler pages deploy dist
```

Or connect the repo to Cloudflare Pages with build command `npm run build`
and output directory `dist`. The build writes `dist/_headers`, which sets
immutable caching for its hashed assets. No environment variables or server functions are required.

## Data & attribution

- Forecast data: [NOAA HRRR](https://rapidrefresh.noaa.gov/hrrr/). The point
  readout's copy is processed and served by
  [dynamical.org](https://dynamical.org)
  ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)); store version
  pinned in `src/config.ts`.
- Basemap: [OpenFreeMap](https://openfreemap.org) /
  © [OpenMapTiles](https://openmaptiles.org) data from
  © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
- UI typeface: [IBM Plex Mono](https://github.com/IBM/plex)
  ([OFL 1.1](https://openfontlicense.org)), self-hosted latin subset in
  `public/fonts/`.
- Smoke is HRRR's near-surface smoke tracer (`MASSDEN`, µg/m³, 8 m AGL); rain
  is precipitation rate (`PRATE`, mm/hr). HRRR publishes an 18-hour forecast every hour and a 48-hour forecast
  at 00/06/12/18 UTC; the app splices the most recent complete run of each, so
  the hours it can show from the hourly run are at most an hour old and the
  rest fall back to the six-hourly one.
- With a location fix, the bottom bar reads out the forecast for that point
  beside the valid time: 2 m temperature (`temperature_2m`) and dew point
  (`dew_point_temperature_2m`), read from dynamical.org's **time-optimized**
  [`noaa-hrrr-forecast-48-hour`](https://dynamical.org/catalog/noaa-hrrr-forecast-48-hour/)
  store rather than the map's files. Same 48-hour forecast, rechunked: all 49 lead
  times sit in one chunk (sharded over y/x), so a cell's whole 48-hour series is a single
  ~3 MB read per variable — 6 requests / 6.4 MB at full hourly resolution,
  where pulling the same series from the map's files would be ~100
  requests / ~120 MB of GRIB. It also needs no GRIB decode (float32 +
  blosc/zstd, already in °C). dynamical.org publishes no time-optimized sibling
  for the hourly 18-hour product, so the readout stays on the six-hourly run
  even where the map's frames come from a fresher one; the worker shifts the
  series by the gap between the two inits, so the numbers always describe the
  hour on screen. The map's frames always load first — the readout waits for
  the first progressive pass, since the overlay is what you're
  looking at and both share the worker and the connection. Until the values
  land it shows its labels over dithered placeholders occupying the value's
  exact box, so the row reserves its space and nothing moves on arrival. Each
  metric is a column with its label centred over its value; the readout is
  anchored to the bar's right edge and value boxes have a fixed size, so digits
  hold still as the hour label widens ("+9h" -> "+10h") and as readings cross
  between one and three characters.
- The °C/°F button (bottom right, above the attribution) switches the whole UI
  between metric and imperial: temperature/dew point in °C or °F and the rain
  legend in mm/hr or in/hr. Smoke stays µg/m³ — that concentration has no
  imperial counterpart in common use (US AQI reporting uses it too). Only
  display strings convert; the data, decoder and colormap thresholds are
  metric throughout (`src/lib/units.ts`). The choice persists in
  `localStorage`, defaulting to metric.
