/**
 * Data worker: reads forecast fields, decodes their GRIB messages, quantizes
 * them, and paints requested frames into RGBA canvas pixels. Frames, the
 * reprojection index map, and the palette LUTs all live here so the main
 * thread only ever blits finished pixels.
 *
 * The map is spliced from two forecast products (hourly to +18 h, six-hourly
 * to +48 h — see `lib/splice.ts`), so a "lead index" here is an hour of the
 * spliced timeline; which run and lead actually serve it is this
 * module's business and nothing outside it needs to know.
 */
import {
  FRAME_LOAD_RETRY,
  LAYERS,
  MAP_PRODUCTS,
  POINT_STORE_URL,
  POINT_VARIABLES,
  TEMPERATURE_VARIABLE,
  DEWPOINT_VARIABLE,
  type LayerConfig,
} from "../config.ts";
import {
  makeLut,
  makeQuantizer,
  quantizeField,
  PRECIP_COLORMAP,
  SMOKE_COLORMAP,
  type Quantizer,
} from "../lib/colormap.ts";
import { HRRR_GRID } from "../lib/lcc.ts";
import { findLatestRun, loadFrame } from "../lib/noaa.ts";
import { packBits, unpackBits } from "../lib/packbits.ts";
import { buildIndexMap, paintFrame, type IndexMap } from "../lib/reproject.ts";
import { withRetry } from "../lib/retry.ts";
import {
  isNewerTimeline,
  spliceRuns,
  type ForecastRun,
  type SplicedTimeline,
} from "../lib/splice.ts";
import { loadPointSeries, openPointDataset, type PointDataset } from "../lib/store.ts";
import * as zarr from "zarrita";
import type {
  MainToWorker,
  OpenRequest,
  PaintRequest,
  SampleRequest,
  WorkerToMain,
} from "./protocol.ts";
import { loadOrder, type LoadStep } from "./schedule.ts";

const COLORMAPS = { precip: PRECIP_COLORMAP, smoke: SMOKE_COLORMAP } as const;

const post = (msg: WorkerToMain, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(msg, transfer);

interface LayerState {
  config: LayerConfig;
  quantizer: Quantizer;
  lut: Uint8ClampedArray;
  /** PackBits-compressed quantized frames, per timeline hour. */
  frames: (Uint8Array | null)[];
  /** Recently painted frames, decompressed; most recent last. */
  decoded: Map<number, Uint8Array>;
}

/**
 * Decompressed frames kept per layer for painting. A paint needs two; a few
 * more cover scrubbing back and forth without decoding again.
 */
const DECODED_CACHE_SIZE = 4;

/** The layer's frame at `leadIndex`, decompressed, or null if not loaded. */
function frameBytes(layer: LayerState, leadIndex: number): Uint8Array | null {
  const hit = layer.decoded.get(leadIndex);
  if (hit) {
    layer.decoded.delete(leadIndex);
    layer.decoded.set(leadIndex, hit);
    return hit;
  }
  const packed = layer.frames[leadIndex];
  if (!packed) return null;
  let out: Uint8Array;
  if (layer.decoded.size >= DECODED_CACHE_SIZE) {
    // Reuse the least recently painted frame's buffer.
    const [oldest, buf] = layer.decoded.entries().next().value!;
    layer.decoded.delete(oldest);
    out = buf;
  } else {
    out = new Uint8Array(frameNy * frameNx);
  }
  unpackBits(packed, out);
  layer.decoded.set(leadIndex, out);
  return out;
}

/** The spliced runs, indexed by `FrameSource.runIndex`. */
let runs: ForecastRun[] = [];
let timeline: SplicedTimeline | null = null;
let layers: LayerState[] = [];
/** Canvas renderer only: the GPU one reprojects in its shader. */
let indexMap: IndexMap | null = null;
let downsample = 1;
let sendFrameBytes = false;
let frameNy = 0;
let frameNx = 0;

/**
 * Find the latest run of every product, keeping the ones that answer. One
 * failing should cost the hours only it can serve, not the map: without the
 * hourly run there is a slightly staler 0–48 h timeline, without the six-hourly
 * one a fresh 0–18 h timeline. Only losing both is fatal.
 */
async function findRuns(nowMs: number): Promise<ForecastRun[]> {
  const results = await Promise.allSettled(MAP_PRODUCTS.map((p) => findLatestRun(p, nowMs)));
  const found: ForecastRun[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") found.push(result.value);
    else console.warn(`no ${MAP_PRODUCTS[i]!.reachHours}-hour run:`, result.reason);
  });
  const first = results[0];
  if (found.length === 0 && first?.status === "rejected") throw first.reason;
  return found;
}

async function handleOpen(req: OpenRequest) {
  layers = LAYERS.map((config) => ({
    config,
    quantizer: makeQuantizer(COLORMAPS[config.id]),
    lut: makeLut(COLORMAPS[config.id]),
    frames: [],
    decoded: new Map(),
  }));
  downsample = req.downsample;
  sendFrameBytes = req.sendFrameBytes;
  frameNy = Math.ceil(HRRR_GRID.ny / downsample);
  frameNx = Math.ceil(HRRR_GRID.nx / downsample);

  const lookup = findRuns(req.nowMs);
  // Blocks the worker for a while, so only once the lookup's requests are out.
  if (!sendFrameBytes) indexMap = buildIndexMap(HRRR_GRID, req.canvasWidth, frameNy, frameNx);
  runs = await lookup;
  timeline = spliceRuns(runs);
  const { initTimeMs, leadHours } = timeline;
  for (const layer of layers) layer.frames = new Array(leadHours.length).fill(null);
  jobs = loadOrder(leadHours.length, req.saveData).map((step) => ({
    ...step,
    started: false,
    done: false,
  }));

  post({
    type: "opened",
    initTimeMs,
    leadHours,
    placement: indexMap && {
      width: indexMap.width,
      height: indexMap.height,
      corners: indexMap.corners,
    },
  });
}

async function handleCheckLatest(nowMs: number): Promise<void> {
  if (!timeline) return;
  const fresh = spliceRuns(await findRuns(nowMs));
  post({ type: "latest", newer: isNewerTimeline(timeline, fresh) });
}

interface FrameJob extends LoadStep {
  started: boolean;
  /** Loaded, or given up on. */
  done: boolean;
}

/** Every frame of the forecast, in loading order. */
let jobs: FrameJob[] = [];
/** Layers whose frames are wanted; the others' jobs wait. */
let wanted = new Set<string>();
let loading = 0;
const CONCURRENCY = 6;

function handleLoad(layerIds: string[]): void {
  wanted = new Set(layerIds);
  postProgress();
  startLoads();
}

function postProgress(): void {
  const relevant = jobs.filter((job) => wanted.has(job.layerId));
  post({
    type: "progress",
    loaded: relevant.filter((job) => job.done).length,
    total: relevant.length,
    firstPassDone: relevant.every((job) => job.done || !job.firstPass),
  });
}

function startLoads(): void {
  while (loading < CONCURRENCY) {
    const job = jobs.find((j) => !j.started && wanted.has(j.layerId));
    if (!job) return;
    job.started = true;
    loading++;
    void loadJob(job).finally(() => {
      job.done = true;
      loading--;
      postProgress();
      startLoads();
    });
  }
}

async function loadJob({ layerId, leadIndex }: FrameJob): Promise<void> {
  try {
    const layer = layers.find((l) => l.config.id === layerId)!;
    const values = await loadFrame(runs, timeline!.sources[leadIndex]!, layer.config);
    const q = quantizeField(layer.quantizer, values, HRRR_GRID.ny, HRRR_GRID.nx, downsample);
    // Held compressed on either side: raw, 44 hours x 2 layers of 1.9 MB
    // frames would be ~170 MB of tab memory.
    const packed = packBits(q.data);
    if (sendFrameBytes) {
      post({ type: "frameLoaded", layerId, leadIndex, packed }, [packed.buffer]);
    } else {
      layer.frames[leadIndex] = packed;
      post({ type: "frameLoaded", layerId, leadIndex });
    }
  } catch (e) {
    post({
      type: "frameError",
      layerId,
      leadIndex,
      message: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Paint requested frames into RGBA buffers and transfer them back. Always
 * answers with a `painted` message (possibly empty) so the main thread's
 * in-flight bookkeeping never wedges.
 */
function handlePaint(req: PaintRequest): void {
  const map = indexMap;
  if (!map) {
    post({ type: "painted", frames: [] });
    return;
  }
  const byteLength = map.width * map.height * 4;
  const pool = req.recycle.filter((b) => b.byteLength === byteLength);
  const frames: { layerId: string; pixels: Uint8ClampedArray<ArrayBuffer> }[] = [];
  const transfers: Transferable[] = [];
  try {
    for (const job of req.jobs) {
      const layer = layers.find((l) => l.config.id === job.layerId);
      const frameA = layer ? frameBytes(layer, job.a) : null;
      if (!layer || !frameA) continue;
      const frameB = job.b !== job.a ? frameBytes(layer, job.b) : null;
      const pixels = new Uint8ClampedArray(pool.pop() ?? new ArrayBuffer(byteLength));
      paintFrame(map, layer.lut, pixels, frameA, frameB, job.blend);
      frames.push({ layerId: job.layerId, pixels });
      transfers.push(pixels.buffer);
    }
  } catch (e) {
    console.warn("paint failed:", e);
  } finally {
    post({ type: "painted", frames }, transfers);
  }
}

/**
 * The time-optimized point store, opened on first use. Kept separate from the
 * map's store and out of the initial handshake: the map must not wait on it,
 * and a store that can't be reached should cost nothing but the readout. A
 * failed attempt is not memoized, so a transient error can self-heal.
 */
let pointDataset: Promise<PointDataset> | null = null;
function ensurePointDataset(): Promise<PointDataset> {
  // The store's arrays are blosc-compressed, and zarrita only imports its
  // ~600 kB blosc codec when it first meets one, several round trips in. Start
  // that now so the download overlaps them. A failed prefetch is harmless: the
  // real read imports it again and reports.
  void Promise.resolve(zarr.registry.get("blosc")?.()).catch(() => {});
  const names = POINT_VARIABLES.map((v) => v.arrayName);
  // One attempt: the main thread re-requests a failed readout itself.
  pointDataset ??= withRetry(() => openPointDataset(POINT_STORE_URL, names), {
    ...FRAME_LOAD_RETRY,
    attempts: 1,
  }).catch((e: unknown) => {
    pointDataset = null;
    throw e;
  });
  return pointDataset;
}

/** Aborts the in-flight read of a superseded location. */
let sampleAbort: { requestId: number; controller: AbortController } | null = null;

/**
 * Read the whole temperature + dew point series at one cell. Answers with
 * exactly one message so the main thread's bookkeeping can never wedge; the
 * map keeps working regardless of what happens here.
 */
async function handleSample(req: SampleRequest): Promise<void> {
  // Only ever asked for once frames have loaded.
  const baseInitMs = timeline!.initTimeMs;
  const fail = (retryable: boolean, message: string) =>
    post({ type: "sampleFailed", requestId: req.requestId, retryable, message });

  if (!sampleAbort || sampleAbort.requestId !== req.requestId) {
    sampleAbort?.controller.abort();
    sampleAbort = { requestId: req.requestId, controller: new AbortController() };
  }
  const { signal } = sampleAbort.controller;

  let ds: PointDataset;
  try {
    ds = await ensurePointDataset();
  } catch (e) {
    fail(true, `point store unavailable: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  // Align on valid time, not on run identity. This store follows the
  // six-hourly 48-hour product and has no hourly sibling, so it usually cannot
  // offer the run the map's nose is drawn from; the newest init that is not in
  // the future of the timeline's start is the closest it has. Reporting its
  // leads as map hours (below) is what keeps the numbers describing the hour on
  // screen rather than an hour offset from it.
  let initIndex = -1;
  for (let i = ds.initTimes.length - 1; i >= 0; i--) {
    if (ds.initTimes[i]!.getTime() <= baseInitMs) {
      initIndex = i;
      break;
    }
  }
  if (initIndex === -1) {
    fail(true, `point store has no init at or before ${new Date(baseInitMs).toISOString()}`);
    return;
  }
  const shiftHours = (ds.initTimes[initIndex]!.getTime() - baseInitMs) / 3_600_000;

  try {
    const [temperatureC, dewpointC] = await Promise.all([
      loadPointSeries(ds, TEMPERATURE_VARIABLE.arrayName, initIndex, req.col, req.row, signal),
      loadPointSeries(ds, DEWPOINT_VARIABLE.arrayName, initIndex, req.col, req.row, signal),
    ]);
    post(
      {
        type: "sampleSeries",
        requestId: req.requestId,
        leadHours: ds.leadTimeHours.map((h) => h + shiftHours),
        temperatureC,
        dewpointC,
      },
      [temperatureC.buffer, dewpointC.buffer],
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    fail(!signal.aborted, message);
  }
}

self.onmessage = (ev: MessageEvent<MainToWorker>) => {
  const msg = ev.data;
  const fail = (e: unknown) =>
    post({ type: "error", message: e instanceof Error ? e.message : String(e) });
  if (msg.type === "open") {
    handleOpen(msg).catch(fail);
  } else if (msg.type === "load") {
    handleLoad(msg.layerIds);
  } else if (msg.type === "paint") {
    handlePaint(msg);
  } else if (msg.type === "checkLatest") {
    // A failed check just means no update offer this time.
    handleCheckLatest(msg.nowMs).catch((e) => console.warn("update check failed:", e));
  } else if (msg.type === "sample") {
    // Sampling failures must never surface as a fatal store error; the map
    // and animation work fine without the readout.
    handleSample(msg).catch((e) => console.warn("sample failed:", e));
  }
};
