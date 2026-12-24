import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// MapLibre v6 can't locate its worker from inside a bundle; hand it Vite's
// self-contained worker chunk.
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "./style.css";
import {
  BASEMAP_STYLE_URL,
  LAYERS,
  PRECIP_LAYER,
  READOUT_MAX_ATTEMPTS,
  READOUT_RETRY_DELAY_MS,
  SMOKE_LAYER,
  UPDATE_CHECK_INTERVAL_MS,
} from "./config.ts";
import { makeLut, PRECIP_COLORMAP, SMOKE_COLORMAP } from "./lib/colormap.ts";
import { FrameStore } from "./lib/frames.ts";
import { HRRR_GRID, makeGridTransform } from "./lib/lcc.ts";
import { ReadoutSampler } from "./lib/readoutSampler.ts";
import { Timeline } from "./lib/timeline.ts";
import { GpuForecastLayer, gpuRendererSupported } from "./render/gpuLayer.ts";
import { ForecastLayer, type OverlayPlacement } from "./render/layer.ts";
import { AppUI } from "./ui/ui.ts";
import type { MainToWorker, PaintJob, WorkerToMain } from "./worker/protocol.ts";

maplibregl.setWorkerUrl(maplibreWorkerUrl);

const COLORMAPS = { smoke: SMOKE_COLORMAP, precip: PRECIP_COLORMAP } as const;

const params = new URLSearchParams(location.search);
const autoplay = params.get("autoplay") !== "0";
/**
 * GPU renderer (reprojection + crossfade + palette in a custom-layer shader)
 * by default; the worker-painted canvas renderer is the fallback when the
 * shader won't initialize. `?gpu=1`/`?gpu=0` force a renderer.
 */
const gpuParam = params.get("gpu");
const useGpu = gpuParam === "0" ? false : gpuParam === "1" ? true : gpuRendererSupported();
// Test hook: lets e2e specs assert on renderer selection.
(window as unknown as { __renderer: string }).__renderer = useGpu ? "gpu" : "canvas";

// CONUS overview used until (and unless) we get a location fix.
const CONUS_CENTER: [number, number] = [-97.5, 39.0];
const CONUS_ZOOM = 3.4;
const LOCATED_ZOOM = 6.3;

function inHrrrDomain(lon: number, lat: number): boolean {
  return lon >= -134 && lon <= -60 && lat >= 21 && lat <= 53;
}

const isCoarsePointer = window.matchMedia("(pointer: coarse)").matches;
const downsample = isCoarsePointer ? 2 : 1;
const canvasWidth = isCoarsePointer ? 1000 : 1600;

const overlayRoot = document.getElementById("overlay")!;

const HIDDEN_LAYERS_KEY = "hrrr-map:hidden-layers";
function loadHiddenLayers(): string[] {
  try {
    return (localStorage.getItem(HIDDEN_LAYERS_KEY) ?? "").split(",");
  } catch {
    // Private-mode / blocked storage: show everything.
    return [];
  }
}
const hiddenAtStart = loadHiddenLayers();
const enabled = new Map<string, boolean>(LAYERS.map((l) => [l.id, !hiddenAtStart.includes(l.id)]));

/** The user has taken over the timeline, so don't move it for them. */
let timelineTouched = false;

const ui = new AppUI(
  overlayRoot,
  [
    { config: SMOKE_LAYER, colormap: SMOKE_COLORMAP, on: enabled.get("smoke")! },
    { config: PRECIP_LAYER, colormap: PRECIP_COLORMAP, on: enabled.get("precip")! },
  ],
  {
    onScrub: (t) => {
      timelineTouched = true;
      timeline.scrubTo(t);
    },
    onPlayToggle: () => {
      timelineTouched = true;
      timeline.toggle();
    },
    onLayerToggle: (id, on) => {
      enabled.set(id, on);
      try {
        const hidden = LAYERS.map((l) => l.id).filter((l) => !enabled.get(l));
        localStorage.setItem(HIDDEN_LAYERS_KEY, hidden.join(","));
      } catch {
        // The choice just won't persist; not worth surfacing.
      }
      forecastLayers.get(id)?.setVisible(on);
      gpuLayers.get(id)?.setVisible(on);
      if (frameStore) requestFrames();
      renderFrames();
    },
    onLocate: () => requestLocation(true),
  },
);

/**
 * MapLibre v6 requires WebGL2 and throws from the constructor without it. Say
 * so instead of leaving a blank page; nothing below can run without a map.
 */
function createMap(): maplibregl.Map {
  try {
    return new maplibregl.Map({
      container: "map",
      style: BASEMAP_STYLE_URL,
      center: CONUS_CENTER,
      zoom: CONUS_ZOOM,
      minZoom: 2.5,
      maxZoom: 11,
      attributionControl: {
        compact: true,
        customAttribution: "Forecast: NOAA HRRR; point readout via dynamical.org (CC BY 4.0)",
      },
    });
  } catch (e) {
    if (e instanceof maplibregl.GPUInitializationError) {
      ui.setStatus("This browser can't draw the map: WebGL2 is unavailable.", true);
    }
    throw e;
  }
}
const map = createMap();
map.touchPitch.disable();
map.keyboard.enable();
/** The map has a style, so layers can be added. */
let styleReady = false;
// Test hook: lets e2e specs assert on map state (center, layers).
(window as unknown as { __map: maplibregl.Map }).__map = map;
map.on("error", (e) => {
  // Basemap/tile errors shouldn't kill the app; the forecast overlay works
  // without them.
  console.warn("map error:", e.error?.message ?? e);
  // It does need a style to be added to, though, so stand in an empty one.
  if (!styleReady) map.setStyle({ version: 8, sources: {}, layers: [] });
});

// The spliced timeline's length isn't known until the runs are found (it
// depends how far apart the two runs' inits are), so start at the 48 h maximum
// and narrow it in the "opened" handler.
const timeline = new Timeline({ maxHours: 48 });

const worker = new Worker(new URL("./worker/dataWorker.ts", import.meta.url), { type: "module" });
// Test hook: lets e2e specs deliver worker replies the fixtures can't produce.
(window as unknown as { __worker: Worker }).__worker = worker;
worker.postMessage({
  type: "open",
  nowMs: Date.now(),
  downsample,
  canvasWidth,
  sendFrameBytes: useGpu,
  // Not in TypeScript's DOM types: Chromium-only.
  saveData: (navigator as { connection?: { saveData?: boolean } }).connection?.saveData ?? false,
} satisfies MainToWorker);

let frameStore: FrameStore | null = null;
let initTime: Date | null = null;
/**
 * The point readout. Its reads wait for the first (coarse) frame pass — the
 * same point at which the animation becomes playable — so the readout can
 * never delay the map appearing. The worker picks the point store's init
 * itself and answers in the map's forecast hours, so a read needs only the
 * cell.
 */
const sampler = new ReadoutSampler({
  maxAttempts: READOUT_MAX_ATTEMPTS,
  retryDelayMs: READOUT_RETRY_DELAY_MS,
  request: (requestId, cell) =>
    worker.postMessage({
      type: "sample",
      requestId,
      col: cell.col,
      row: cell.row,
    } satisfies MainToWorker),
  onChange: () => refreshReadout(),
});
const forecastLayers = new Map<string, ForecastLayer>();
// GPU layers exist from startup so frames arriving before the basemap loads
// are kept; they attach to the map in maybeAddLayers().
const gpuLayers = new Map<string, GpuForecastLayer>(
  useGpu
    ? [SMOKE_LAYER, PRECIP_LAYER].map((config) => [
        config.id,
        new GpuForecastLayer(config.id, HRRR_GRID, downsample, makeLut(COLORMAPS[config.id])),
      ])
    : [],
);
let placement: OverlayPlacement | null = null;
let started = false;
let renderQueued = false;

/** Load the visible layers' frames; hidden ones wait until they're shown. */
function requestFrames(): void {
  const layerIds = LAYERS.map((l) => l.id).filter((id) => enabled.get(id));
  worker.postMessage({ type: "load", layerIds } satisfies MainToWorker);
}

map.on("load", () => {
  // Start with the compact attribution collapsed so it never covers the
  // timeline on small screens (it stays one tap away behind the ⓘ button).
  document.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  document.querySelector(".maplibregl-ctrl-attrib")?.removeAttribute("open");
});

// Not "load", which waits for every basemap tile. This also fires again when
// MapLibre rebuilds the style after losing its WebGL context, which drops
// custom layers but restores canvas ones.
map.on("style.load", () => {
  styleReady = true;
  maybeAddLayers();
});

function maybeAddLayers(): void {
  if (!styleReady || !frameStore || map.getLayer(SMOKE_LAYER.id)) return;
  // Smoke below precip so rain cells stay readable over smoke plumes.
  for (const config of [SMOKE_LAYER, PRECIP_LAYER]) {
    const gpuLayer = gpuLayers.get(config.id);
    if (gpuLayer) {
      map.addLayer(gpuLayer);
      gpuLayer.setVisible(enabled.get(config.id) ?? true);
    } else if (placement) {
      const layer = new ForecastLayer(map, config.id, placement);
      layer.addTo();
      layer.setVisible(enabled.get(config.id) ?? true);
      forecastLayers.set(config.id, layer);
    }
  }
  renderFrames();
}

/**
 * Crossfade steps per frame interval. Coarser steps mean fewer worker
 * repaints during playback; 1/8 steps are invisible at playback speed.
 */
const BLEND_STEPS = 8;

/** Per-layer key of the frame pair + blend the canvas currently shows. */
const painted = new Map<string, string>();
let paintInFlight = false;
/** Spent RGBA buffers cycling back to the worker to avoid reallocation. */
const pixelPool: ArrayBuffer[] = [];

function renderFrames(): void {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    if (useGpu) updateGpuLayers();
    else requestPaint();
  });
}

/**
 * Point each GPU layer at its bracketing frames + blend; a repaint costs one
 * map render, so no blend quantization or repaint dedup is needed.
 */
function updateGpuLayers(): void {
  if (!frameStore) return;
  const start = performance.now();
  let dirty = false;
  for (const [id, layer] of gpuLayers) {
    if (!enabled.get(id)) continue;
    const n = frameStore.neighbors(id, timeline.t);
    if (!n) continue;
    if (layer.setTime(n.a, n.b, n.blend)) dirty = true;
  }
  if (dirty) {
    map.triggerRepaint();
    // Main-thread cost of one overlay refresh; tests/e2e/perf.spec.ts
    // watches this to catch work sliding back onto the main thread.
    performance.measure("overlay-update", { start });
  }
}

/**
 * Ask the worker to repaint any visible layer whose bracketing frames or
 * quantized blend changed. At most one request is in flight; timeline moves
 * during a paint are picked up when the response lands.
 */
function requestPaint(): void {
  if (paintInFlight || !frameStore) return;
  const jobs: PaintJob[] = [];
  for (const id of forecastLayers.keys()) {
    if (!enabled.get(id)) continue;
    const n = frameStore.neighbors(id, timeline.t);
    if (!n) continue;
    const blend = n.a === n.b ? 0 : Math.round(n.blend * BLEND_STEPS) / BLEND_STEPS;
    const key = `${n.a}:${n.b}:${blend}`;
    if (painted.get(id) === key) continue;
    painted.set(id, key);
    jobs.push({ layerId: id, a: n.a, b: n.b, blend });
  }
  if (jobs.length === 0) return;
  paintInFlight = true;
  const recycle = pixelPool.splice(0, jobs.length);
  worker.postMessage({ type: "paint", jobs, recycle } satisfies MainToWorker, recycle);
}

function updateTimeUI(): void {
  if (!initTime) return;
  ui.setTime(initTime, timeline.t, timeline.playing);
}

function refreshReadout(): void {
  ui.setReadout(sampler.readoutAt(timeline.t));
}

const gridTransform = makeGridTransform(HRRR_GRID);

/**
 * Point the readout at a location. Resolves lon/lat to a grid cell and drops
 * points that fall outside the LCC grid — `inHrrrDomain` is a generous lon/lat
 * box, so a fix near its corners (Bermuda, Baja) can sit off-grid, and
 * clamping would silently report the weather hundreds of km away.
 */
function setSampleLocation(lon: number, lat: number): void {
  const [colF, rowF] = gridTransform.lonLatToGrid(lon, lat);
  const col = Math.round(colF);
  const row = Math.round(rowF);
  const onGrid = col >= 0 && col < HRRR_GRID.nx && row >= 0 && row < HRRR_GRID.ny;
  sampler.setCell(onGrid ? { col, row } : null);
  refreshReadout();
}

timeline.onChange(() => {
  updateTimeUI();
  refreshReadout();
  renderFrames();
});

worker.onmessage = (ev: MessageEvent<WorkerToMain>) => {
  const msg = ev.data;
  switch (msg.type) {
    case "opened": {
      initTime = new Date(msg.initTimeMs);
      frameStore = new FrameStore(
        LAYERS.map((l) => l.id),
        msg.leadHours,
      );
      frameStore.onFrame(renderFrames);
      placement = msg.placement;
      const maxHours = msg.leadHours[msg.leadHours.length - 1] ?? 48;
      timeline.setMaxHours(maxHours);
      // Open on "now" (the run's start is already an hour or two old); 0 if now is outside the forecast.
      const nowHours = (Date.now() - msg.initTimeMs) / 3_600_000;
      timeline.start = nowHours >= 0 && nowHours < maxHours ? nowHours : 0;
      if (!timelineTouched) timeline.t = timeline.start;
      ui.setMaxHours(maxHours);
      ui.setInit(initTime);
      ui.setStatus("Loading frames…", false);
      updateTimeUI();
      requestFrames();
      maybeAddLayers();
      break;
    }
    case "frameLoaded": {
      if (msg.packed) gpuLayers.get(msg.layerId)?.setFrame(msg.leadIndex, msg.packed);
      frameStore?.markLoaded(msg.layerId, msg.leadIndex);
      break;
    }
    case "painted": {
      paintInFlight = false;
      const start = performance.now();
      for (const f of msg.frames) {
        forecastLayers.get(f.layerId)?.render(f.pixels);
        pixelPool.push(f.pixels.buffer);
      }
      // Main-thread cost of one overlay refresh; tests/e2e/perf.spec.ts
      // watches this to catch work sliding back onto the main thread.
      if (msg.frames.length > 0) performance.measure("overlay-update", { start });
      // Catch up on anything that changed while this paint was in flight.
      requestPaint();
      break;
    }
    case "progress": {
      ui.setProgress(msg.loaded, msg.total);
      if (!msg.firstPassDone) break;
      // Map is playable: the point read may now go ahead.
      sampler.setReady();
      // A layer without a single frame looks just like clear skies: say so.
      const failed = LAYERS.filter((l) => enabled.get(l.id) && !frameStore?.loadedCount(l.id));
      const names = failed.map((l) => l.label.toLowerCase()).join(" and ");
      ui.setStatus(names ? `Could not load ${names} data` : null, names !== "");
      if (!started) {
        started = true;
        if (autoplay && !timelineTouched) timeline.play();
        else updateTimeUI();
      }
      break;
    }
    case "sampleSeries": {
      sampler.onSeries(msg.requestId, msg.leadHours, msg.temperatureC, msg.dewpointC);
      break;
    }
    case "sampleFailed": {
      console.warn(`point readout unavailable: ${msg.message}`);
      sampler.onFailed(msg.requestId, msg.retryable);
      break;
    }
    case "latest": {
      if (msg.newer && !updateOffered) {
        updateOffered = true;
        ui.showUpdateAvailable(() => location.reload());
      }
      break;
    }
    case "frameError": {
      console.warn(`frame ${msg.layerId}@${msg.leadIndex} failed: ${msg.message}`);
      break;
    }
    case "error": {
      ui.setStatus(`Could not load forecast data: ${msg.message}`, true);
      break;
    }
  }
};

worker.onerror = (e) => {
  ui.setStatus(`Could not load forecast data: ${e.message ?? "worker error"}`, true);
};

/**
 * Keep a long-open tab honest: move the "now" tick as time passes, and look
 * for a newer run whenever the tab is visible and the last look is stale —
 * including the moment it comes back to the foreground.
 */
let lastUpdateCheck = Date.now();
let updateOffered = false;
function checkForUpdate(): void {
  ui.updateNowTick();
  if (document.visibilityState !== "visible" || initTime === null || updateOffered) return;
  if (Date.now() - lastUpdateCheck < UPDATE_CHECK_INTERVAL_MS) return;
  lastUpdateCheck = Date.now();
  worker.postMessage({ type: "checkLatest", nowMs: Date.now() } satisfies MainToWorker);
}
document.addEventListener("visibilitychange", checkForUpdate);
setInterval(checkForUpdate, 60_000);

let locationMarker: maplibregl.Marker | null = null;

function showLocationDot(lon: number, lat: number): void {
  if (!locationMarker) {
    const el = document.createElement("div");
    el.className = "user-location-dot";
    el.setAttribute("aria-label", "Your location");
    locationMarker = new maplibregl.Marker({ element: el });
  }
  locationMarker.setLngLat([lon, lat]).addTo(map);
}

/**
 * Find the user and centre on them. `userAsked` is a tap on the locate button
 * (fly there, and say why if nothing can happen) rather than the quiet
 * attempt at startup.
 */
function requestLocation(userAsked: boolean): void {
  if (!("geolocation" in navigator)) {
    if (userAsked) ui.flashStatus("Location isn't available in this browser.");
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { longitude, latitude } = pos.coords;
      if (!inHrrrDomain(longitude, latitude)) {
        if (userAsked) ui.flashStatus("Your location is outside the HRRR forecast area.");
        return;
      }
      showLocationDot(longitude, latitude);
      setSampleLocation(longitude, latitude);
      if (userAsked) {
        map.flyTo({ center: [longitude, latitude], zoom: LOCATED_ZOOM, duration: 1200 });
      } else {
        map.jumpTo({ center: [longitude, latitude], zoom: LOCATED_ZOOM });
      }
    },
    (err) => {
      // Stay on the CONUS overview; at startup, silently.
      if (!userAsked) return;
      ui.flashStatus(
        err.code === err.PERMISSION_DENIED
          ? "Location permission is off for this site."
          : "Couldn't find your location.",
      );
    },
    { enableHighAccuracy: false, timeout: 6000, maximumAge: 600_000 },
  );
}

requestLocation(false);
