/** Messages between the main thread and the data worker. */
import type { OverlayPlacement } from "../render/layer.ts";

export interface OpenRequest {
  type: "open";
  /** The page's clock; the latest forecast runs are looked for back from here. */
  nowMs: number;
  /** Grid downsample factor (1 = full 3 km resolution). */
  downsample: number;
  /** Canvas width in pixels for the reprojection index map. */
  canvasWidth: number;
  /**
   * Transfer quantized frame bytes to the main thread as they load (GPU
   * renderer) instead of keeping them worker-side for paint requests.
   */
  sendFrameBytes: boolean;
  /** The user asked for reduced data use: load fewer smoke frames. */
  saveData: boolean;
}

/**
 * Load every frame of these layers. Send it again when the set changes: frames
 * already loaded are kept, and ones not yet started for a layer left out aren't.
 */
export interface LoadRequest {
  type: "load";
  layerIds: string[];
}

/** One overlay to paint: bracketing lead indices and a blend fraction. */
export interface PaintJob {
  layerId: string;
  a: number;
  b: number;
  blend: number;
}

export interface PaintRequest {
  type: "paint";
  jobs: PaintJob[];
  /** Spent RGBA buffers returned for reuse (transferred). */
  recycle: ArrayBuffer[];
}

/**
 * Fetch the whole temperature + dew point series at one grid cell from the
 * time-optimized store. Which init to read is the worker's call — it owns the
 * spliced timeline, and the point store is a separate dataset on its own
 * publishing schedule — so the reply comes back already expressed in the map's
 * forecast hours. `requestId` lets stale replies be dropped and superseded
 * reads aborted.
 */
export interface SampleRequest {
  type: "sample";
  requestId: number;
  /** Grid column (0..nx-1) and row (0..ny-1), north-up row order. */
  col: number;
  row: number;
}

/**
 * Look up the latest runs again and report whether they now splice into a newer
 * forecast than the one loaded. Leaves the loaded forecast alone.
 */
export interface CheckLatestRequest {
  type: "checkLatest";
  nowMs: number;
}

export type MainToWorker =
  | OpenRequest
  | LoadRequest
  | PaintRequest
  | SampleRequest
  | CheckLatestRequest;

export interface OpenedMessage {
  type: "opened";
  /** Hour 0 of the spliced timeline — the newest init in play, epoch ms. */
  initTimeMs: number;
  /**
   * Forecast hours from `initTimeMs`, one per frame. Contiguous and hourly,
   * but the last one depends on how far the spliced runs' inits are apart, so
   * it is not always 48.
   */
  leadHours: number[];
  /** Where the painted canvases go; null when the GPU renderer places its own. */
  placement: OverlayPlacement | null;
}

/**
 * A frame arrived and is paintable. The bytes stay in the worker unless the
 * open request set `sendFrameBytes`, in which case they are transferred here
 * and the worker keeps nothing: quantized values, frame ny x nx, compressed
 * with `lib/packbits.ts`.
 */
export interface FrameLoadedMessage {
  type: "frameLoaded";
  layerId: string;
  leadIndex: number;
  packed?: Uint8Array;
}

export interface PaintedMessage {
  type: "painted";
  /** One entry per painted job; RGBA canvas pixels (transferred). */
  frames: { layerId: string; pixels: Uint8ClampedArray<ArrayBuffer> }[];
}

/** Progress over the layers asked for; hidden ones count for nothing. */
export interface ProgressMessage {
  type: "progress";
  loaded: number;
  total: number;
  /** True once every frame of the first coarse pass has arrived or failed. */
  firstPassDone: boolean;
}

export interface FrameErrorMessage {
  type: "frameError";
  layerId: string;
  leadIndex: number;
  message: string;
}

export interface FatalErrorMessage {
  type: "error";
  message: string;
}

/**
 * The full point series for one location: values per lead hour, in °C. Arrays
 * are transferred, and `leadHours` is parallel to them.
 *
 * `leadHours` is in the map's forecast hours, not the point store's own leads:
 * the worker has already shifted the series by the gap between the point
 * store's init and hour 0 of the spliced timeline, so hour 6 here is the same
 * valid time as hour 6 on the scrubber. Hours before the timeline starts come
 * back negative rather than being trimmed, so interpolation at hour 0 still
 * has a value on each side.
 */
export interface SampleSeriesMessage {
  type: "sampleSeries";
  requestId: number;
  leadHours: number[];
  temperatureC: Float32Array;
  dewpointC: Float32Array;
}

/**
 * The point series could not be read — including when the point store has no
 * matching init, which would otherwise mean showing a different run's numbers
 * than the map. `retryable` is false when re-requesting cannot help.
 */
export interface SampleFailedMessage {
  type: "sampleFailed";
  requestId: number;
  retryable: boolean;
  message: string;
}

/** Answer to `checkLatest`; not sent when the check itself fails. */
export interface LatestMessage {
  type: "latest";
  newer: boolean;
}

export type WorkerToMain =
  | OpenedMessage
  | FrameLoadedMessage
  | PaintedMessage
  | ProgressMessage
  | FrameErrorMessage
  | SampleSeriesMessage
  | SampleFailedMessage
  | LatestMessage
  | FatalErrorMessage;
