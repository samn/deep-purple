/**
 * Data access for the point readout's dynamical.org icechunk store, built on
 * icechunk-js + zarrita. The map's frames come from NOAA (see `noaa.ts`).
 */
import { HttpStorage, IcechunkStore, type Storage } from "icechunk-js";
import * as zarr from "zarrita";

/** Objects named by their content hash: a cached copy is always current. */
const IMMUTABLE_PREFIX = /^\/?(?:snapshots|manifests|chunks|transactions)\//;

/**
 * Open a store's main branch, revalidating its mutable metadata with the
 * server. S3 sends the repo file without Cache-Control, so a browser may
 * otherwise reuse a cached copy heuristically and open a snapshot from hours
 * ago — even on a reload, and even when checking for a newer run.
 * Content-addressed objects keep the normal cache, so a reload doesn't spend
 * a round trip revalidating each one along the repo → snapshot → manifest
 * chain.
 */
function openStore(storeUrl: string): Promise<IcechunkStore> {
  const fresh = new HttpStorage(storeUrl, { cache: "no-cache" });
  const cached = new HttpStorage(storeUrl);
  const pick = (path: string) => (IMMUTABLE_PREFIX.test(path) ? cached : fresh);
  const storage: Storage = {
    getObject: (path, range, options) => pick(path).getObject(path, range, options),
    exists: (path, options) => pick(path).exists(path, options),
    listPrefix: (prefix) => fresh.listPrefix(prefix),
  };
  return IcechunkStore.open(storage, { branch: "main" });
}

async function readNumericArray(store: IcechunkStore, path: `/${string}`): Promise<number[]> {
  const arr = await zarr.open(store.resolve(path), { kind: "array" });
  const result = await zarr.get(
    arr as zarr.Array<zarr.NumberDataType | zarr.BigintDataType, IcechunkStore>,
  );
  const data = result.data as ArrayLike<number | bigint>;
  const out = new Array<number>(data.length);
  for (let i = 0; i < data.length; i++) out[i] = Number(data[i]);
  return out;
}

/**
 * A time-optimized store, opened for single-cell time-series reads. The caller
 * selects an init by timestamp so the readout matches whatever run the map is
 * showing.
 */
export interface PointDataset {
  store: IcechunkStore;
  arrays: Map<string, zarr.Array<zarr.DataType, IcechunkStore>>;
  /** All init times, ascending. */
  initTimes: Date[];
  /** Lead offsets in hours. */
  leadTimeHours: number[];
}

export async function openPointDataset(
  storeUrl: string,
  variableNames: string[],
): Promise<PointDataset> {
  const store = await openStore(storeUrl);
  const [initTimeSecs, leadTimeSecs] = await Promise.all([
    readNumericArray(store, "/init_time"),
    readNumericArray(store, "/lead_time"),
  ]);
  const arrays = new Map<string, zarr.Array<zarr.DataType, IcechunkStore>>();
  await Promise.all(
    variableNames.map(async (name) => {
      arrays.set(name, await zarr.open(store.resolve(`/${name}`), { kind: "array" }));
    }),
  );
  return {
    store,
    arrays,
    initTimes: initTimeSecs.map((s) => new Date(s * 1000)),
    leadTimeHours: leadTimeSecs.map((s) => s / 3600),
  };
}

/**
 * Read one grid cell across every lead time of an init. Chunks span the whole
 * lead axis, so this is a single sharded read rather than one per lead.
 */
export async function loadPointSeries(
  dataset: PointDataset,
  variableName: string,
  initIndex: number,
  col: number,
  row: number,
  signal?: AbortSignal,
): Promise<Float32Array> {
  const arr = dataset.arrays.get(variableName);
  if (!arr) throw new Error(`Array not opened: ${variableName}`);
  const result = await zarr.get(
    arr as zarr.Array<zarr.NumberDataType, IcechunkStore>,
    [initIndex, null, row, col],
    { opts: { signal } as never },
  );
  const src = result.data as ArrayLike<number>;
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = src[i]!;
  return out;
}
