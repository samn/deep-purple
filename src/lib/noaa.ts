/**
 * HRRR fields read straight from NOAA's archive. Each run and lead hour is one
 * GRIB2 file with an `.idx` file beside it, listing the byte offset of every
 * message inside. That listing finds a field, and its being there at all says
 * the hour is published, so no other catalogue is needed.
 */
import {
  FRAME_LOAD_RETRY,
  HRRR_BUCKET_URL,
  RUN_LOOKUP_RETRY,
  type ForecastProduct,
  type LayerConfig,
} from "../config.ts";
import { decodeGrib2Message, GribDecodeError } from "./grib/decoder.ts";
import { HRRR_GRID } from "./lcc.ts";
import { isTransientLoadError, withRetry } from "./retry.ts";
import type { ForecastRun, FrameSource } from "./splice.ts";

const HOUR_MS = 3_600_000;

function gribUrl(initTimeMs: number, leadHour: number): string {
  const iso = new Date(initTimeMs).toISOString();
  const day = iso.slice(0, 10).replaceAll("-", "");
  const lead = String(leadHour).padStart(2, "0");
  return `${HRRR_BUCKET_URL}/hrrr.${day}/conus/hrrr.t${iso.slice(11, 13)}z.wrfsfcf${lead}.grib2`;
}

/** Fetch, turning HTTP errors into ones `isTransientLoadError` can read. */
async function fetchOk(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res;
}

/** `Range` header for the message `gribName` in an `.idx` listing, or null. */
export function messageRange(index: string, gribName: string): string | null {
  // Lines look like "83:62783411:d=2026080617:PRATE:surface:6 hour fcst:".
  const lines = index.split("\n");
  const i = lines.findIndex((line) => line.includes(`:${gribName}:`));
  if (i === -1) return null;
  const offset = (line: string | undefined) => Number(line?.split(":")[1]);
  const next = offset(lines[i + 1]);
  // A message ends where the next begins; the last one runs to the end.
  return `bytes=${offset(lines[i])}-${next ? next - 1 : ""}`;
}

/**
 * The newest run of a product that has published its last hour, walking back
 * from `nowMs`. A run that isn't there yet is a 404; any other failure throws,
 * because taking it for "not published" would quietly show an older forecast.
 *
 * shortcut: trusts the device clock, look the date up on a server if wrong clocks turn up.
 */
export async function findLatestRun(
  product: ForecastProduct,
  nowMs: number,
  maxProbes = 8,
): Promise<ForecastRun> {
  const stepMs = product.everyHours * HOUR_MS;
  // Runs take well over an hour to publish, so don't ask for a younger one.
  let initTimeMs = Math.floor((nowMs - HOUR_MS) / stepMs) * stepMs;
  for (let i = 0; i < maxProbes; i++, initTimeMs -= stepMs) {
    const url = `${gribUrl(initTimeMs, product.reachHours)}.idx`;
    const published = await withRetry(
      async (signal) => {
        const res = await fetch(url, { signal });
        if (res.status === 404) return false;
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return true;
      },
      { ...RUN_LOOKUP_RETRY, retryable: isTransientLoadError },
    );
    if (published) {
      const leadHours = Array.from({ length: product.reachHours + 1 }, (_, h) => h);
      return { initTimeMs, leadHours };
    }
  }
  throw new Error(`No complete ${product.reachHours}-hour forecast run found`);
}

/** One field in display units, north-up and row-major like `HRRR_GRID`. */
async function loadField(
  url: string,
  layer: LayerConfig,
  signal: AbortSignal,
): Promise<Float32Array> {
  const index = await (await fetchOk(`${url}.idx`, { signal })).text();
  const range = messageRange(index, layer.gribName);
  if (!range) throw new GribDecodeError(`${layer.gribName} is not in ${url}`);
  const res = await fetchOk(url, { headers: { Range: range }, signal });
  const { values, grid } = decodeGrib2Message(new Uint8Array(await res.arrayBuffer()));

  const { nx, ny } = HRRR_GRID;
  if (grid?.nx !== nx || grid.ny !== ny) {
    throw new GribDecodeError(`Expected a ${nx}x${ny} grid in ${url}`);
  }
  // Scan mode bit 0x40: rows run south to north, as HRRR's do.
  const southFirst = (grid.scanMode & 0x40) !== 0;
  const out = new Float32Array(values.length);
  for (let row = 0; row < ny; row++) {
    const src = (southFirst ? ny - 1 - row : row) * nx;
    for (let col = 0; col < nx; col++) out[row * nx + col] = values[src + col]! * layer.scale;
  }
  return out;
}

/**
 * A layer's field for one hour of the spliced timeline: from the freshest run
 * that has it, so an hour missing from a run costs a little freshness rather
 * than leaving a hole.
 */
export async function loadFrame(
  runs: ForecastRun[],
  sources: FrameSource[],
  layer: LayerConfig,
): Promise<Float32Array> {
  let missing: unknown = new Error(`no run has ${layer.id} at this hour`);
  for (const { runIndex, leadIndex } of sources) {
    const run = runs[runIndex]!;
    const leadHour = run.leadHours[leadIndex]!;
    if (leadHour < layer.firstLead) continue;
    try {
      return await withRetry(
        (signal) => loadField(gribUrl(run.initTimeMs, leadHour), layer, signal),
        { ...FRAME_LOAD_RETRY, retryable: isTransientLoadError },
      );
    } catch (e) {
      // The network being down is no reason to ask it for another run.
      if (isTransientLoadError(e)) throw e;
      missing = e;
    }
  }
  throw missing;
}
