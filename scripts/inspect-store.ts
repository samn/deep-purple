/**
 * Dev utility: inspect the dynamical.org icechunk store behind the point
 * readout — node hierarchy and zarr metadata for the arrays we use. Pass a
 * store URL to inspect another one.
 * Usage: node --experimental-strip-types scripts/inspect-store.ts [url]
 */
import { IcechunkStore } from "icechunk-js";
import { POINT_STORE_URL, POINT_VARIABLES } from "../src/config.ts";

const url = process.argv[2] ?? POINT_STORE_URL;
console.log(`########## ${url}`);
const store = await IcechunkStore.open(url);
console.log("snapshot:", store.session.getSnapshotId());
console.log("root children:", store.listChildren("/"));

const variables = POINT_VARIABLES.map((v) => `/${v.arrayName}`);
for (const path of ["/", ...variables, "/init_time", "/lead_time", "/x", "/y"]) {
  try {
    const meta = store.getMetadata(path);
    console.log(`\n=== ${path}`);
    console.log(JSON.stringify(meta, null, 1).slice(0, 2500));
  } catch (e) {
    console.log(`\n=== ${path}: ERROR ${(e as Error).message}`);
  }
}
