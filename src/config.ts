/** Application configuration: data sources, variables, rendering. */
import type { Quantity } from "./lib/units.ts";

/**
 * NOAA's public HRRR archive. The map reads its GRIB2 files directly: finding a
 * run and a field's bytes takes a ~10 kB `.idx` listing per forecast hour (see
 * `lib/noaa.ts`), where a store's catalogue of every run ever is megabytes.
 */
export const HRRR_BUCKET_URL = "https://noaa-hrrr-bdp-pds.s3.us-east-1.amazonaws.com";

/** One of the forecast lengths HRRR is run at. */
export interface ForecastProduct {
  /** Hours between runs, counted from 00 UTC. */
  everyHours: number;
  /** Last lead hour of a run. */
  reachHours: number;
}

/**
 * The products `spliceRuns` joins on valid time, in preference order. The
 * hourly run is at most an hour or two old, and correspondingly more skilful,
 * but stops at +18 h; the six-hourly one can be five hours staler and carries
 * the timeline's tail. Order only breaks ties between runs with the same init —
 * otherwise the newer init always wins.
 */
export const MAP_PRODUCTS: ForecastProduct[] = [
  { everyHours: 1, reachHours: 18 },
  { everyHours: 6, reachHours: 48 },
];

export interface LayerConfig {
  id: "precip" | "smoke";
  label: string;
  /** GRIB variable and level, as the `.idx` listings name them. */
  gribName: string;
  /**
   * First lead hour holding a forecast. Rain is an average over the preceding
   * hour, so NOAA fills a run's hour 0 with zeros, which would draw as "dry".
   */
  firstLead: number;
  /** Multiply raw GRIB values by this to get metric display units. */
  scale: number;
  /** Physical quantity, so the legend can be relabelled per unit system. */
  quantity: Quantity;
  /** Legend bounds in metric units (matches the colormap's end stops). */
  range: [number, number];
}

/** Precipitation rate: kg m-2 s-1 → mm/hr. */
export const PRECIP_LAYER: LayerConfig = {
  id: "precip",
  label: "Rain",
  gribName: "PRATE:surface",
  firstLead: 1,
  scale: 3600,
  quantity: "rate",
  range: [0.1, 100],
};

/** Near-surface smoke: kg m-3 → µg/m³. */
export const SMOKE_LAYER: LayerConfig = {
  id: "smoke",
  label: "Smoke",
  gribName: "MASSDEN:8 m above ground",
  firstLead: 0,
  scale: 1e9,
  quantity: "density",
  range: [2, 500],
};

export const LAYERS: LayerConfig[] = [SMOKE_LAYER, PRECIP_LAYER];

/**
 * Single-point ("readout") variables sampled at the user's location rather
 * than rendered as overlays. The store applies a scale_offset codec on read,
 * so these arrive already in °C — no display scaling needed.
 */
export interface PointVariable {
  id: "temperature" | "dewpoint";
  label: string;
  /** Zarr array name. */
  arrayName: string;
  quantity: Quantity;
}

export const TEMPERATURE_VARIABLE: PointVariable = {
  id: "temperature",
  label: "Temp",
  arrayName: "temperature_2m",
  quantity: "temperature",
};

export const DEWPOINT_VARIABLE: PointVariable = {
  id: "dewpoint",
  label: "Dew",
  arrayName: "dew_point_temperature_2m",
  quantity: "temperature",
};

export const POINT_VARIABLES: PointVariable[] = [TEMPERATURE_VARIABLE, DEWPOINT_VARIABLE];

/**
 * Time-optimized companion store for the point readout
 * (dynamical.org/catalog/noaa-hrrr-forecast-48-hour).
 *
 * The map's GRIB files hold one whole grid per (init, lead) — ideal for
 * painting a frame, terrible for one cell: 49 leads x 2 variables would be ~118 MB of GRIB to read 98 numbers. This
 * store holds the same forecast rechunked with all 49 lead times together and
 * sharded across y/x, so a single cell's entire 48-hour series is one ~3 MB
 * inner-chunk read per variable — the whole readout costs ~6 MB at full hourly
 * resolution. Values arrive in °C, float32, blosc/zstd (no GRIB decode).
 *
 * dynamical.org publishes no time-optimized sibling for the hourly 18-hour
 * product, so the readout stays on the six-hourly run even where the map's
 * frames come from a fresher one. It is aligned to the map by **valid time**
 * (the worker shifts the series by the gap between the two inits), so the
 * numbers always describe the hour on screen — they are just drawn from a run
 * up to five hours older than the overlay beside them.
 */
export const POINT_STORE_URL =
  "https://dynamical-noaa-hrrr.s3.us-west-2.amazonaws.com/noaa-hrrr-forecast-48-hour/v0.1.0.icechunk";

/**
 * Attempts allowed for the point series before giving up for this location.
 * The read is one shot per location, so this only guards transient failures.
 */
export const READOUT_MAX_ATTEMPTS = 2;

/** Wait before retrying a failed point read, so a retry isn't spent instantly. */
export const READOUT_RETRY_DELAY_MS = 2000;

/**
 * How often an open, visible tab looks for a newer forecast run. HRRR's
 * hourly run lands roughly every hour, so this keeps an unattended tab at
 * most about one run behind. A check is a request or two per product.
 */
export const UPDATE_CHECK_INTERVAL_MS = 15 * 60_000;

export const BASEMAP_STYLE_URL = "https://tiles.openfreemap.org/styles/positron";

/** Progressive loading passes: hour strides, coarse first. */
export const LOAD_PASSES = [6, 3, 1];

/**
 * Per-frame read limits. Six loads share the connection, so a ~1 MB frame on
 * a slow mobile link can legitimately take 15–20 s; the timeout is only there
 * to free a slot held by a request that will never finish.
 */
export const FRAME_LOAD_RETRY = { attempts: 3, timeoutMs: 60_000, backoffMs: 1000 };

/** Limits for looking up the latest runs; each request is ~10 kB at most. */
export const RUN_LOOKUP_RETRY = { attempts: 2, timeoutMs: 10_000, backoffMs: 500 };
