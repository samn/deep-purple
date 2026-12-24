/**
 * End-to-end spike: find the latest run of each forecast product in NOAA's
 * archive, splice them into the timeline the app shows, read one precip + one
 * smoke field through the GRIB decoder, and report network usage.
 * Usage: node --experimental-strip-types scripts/spike-read.ts
 */
import { MAP_PRODUCTS, PRECIP_LAYER, SMOKE_LAYER } from "../src/config.ts";
import { findLatestRun, loadFrame } from "../src/lib/noaa.ts";
import { spliceRuns } from "../src/lib/splice.ts";
import { unitLabel } from "../src/lib/units.ts";

let requests = 0;
let bytes = 0;
const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  requests++;
  const res = await origFetch(input, init);
  const len = res.headers.get("content-length");
  if (len) bytes += Number(len);
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  console.log(`  [net] ${res.status} ${(Number(len) / 1024).toFixed(1)}kB ${url.slice(0, 130)}`);
  return res;
}) as typeof fetch;

const t0 = performance.now();
const runs = await Promise.all(MAP_PRODUCTS.map((p) => findLatestRun(p, Date.now())));
console.log(
  `\nfound runs in ${(performance.now() - t0).toFixed(0)}ms; ${requests} requests, ${(bytes / 1024 / 1024).toFixed(2)}MB`,
);

const timeline = spliceRuns(runs);
runs.forEach((run, i) => {
  const hours = timeline.sources.filter((s) => s[0]!.runIndex === i).length;
  console.log(
    `  ${new Date(run.initTimeMs).toISOString()} (+${run.leadHours.at(-1)}h): first choice for ${hours} hours`,
  );
});
console.log(
  `spliced: ${timeline.leadHours.length} hours from ${new Date(timeline.initTimeMs).toISOString()}`,
);

for (const layer of [PRECIP_LAYER, SMOKE_LAYER]) {
  const t1 = performance.now();
  const values = await loadFrame(runs, timeline.sources[6]!, layer);
  let min = Infinity,
    max = -Infinity,
    nan = 0,
    sum = 0;
  for (const v of values) {
    if (Number.isNaN(v)) {
      nan++;
      continue;
    }
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  console.log(
    `${layer.id}: ${values.length} cells in ${(performance.now() - t1).toFixed(0)}ms; ` +
      `min=${min.toExponential(2)} max=${max.toExponential(2)} mean=${(sum / values.length).toExponential(2)} nan=${nan} ${unitLabel(layer.quantity, "metric")}`,
  );
}
console.log(`\ntotal: ${requests} requests, ${(bytes / 1024 / 1024).toFixed(2)}MB`);
