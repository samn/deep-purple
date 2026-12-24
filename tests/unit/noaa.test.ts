import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAP_PRODUCTS, PRECIP_LAYER, SMOKE_LAYER } from "../../src/config.ts";
import { decodeGrib2Message } from "../../src/lib/grib/decoder.ts";
import { findLatestRun, loadFrame, messageRange } from "../../src/lib/noaa.ts";
import { spliceRuns, type ForecastRun } from "../../src/lib/splice.ts";

const [HOURLY, SIX_HOURLY] = MAP_PRODUCTS as [
  (typeof MAP_PRODUCTS)[number],
  (typeof MAP_PRODUCTS)[number],
];
const at = (iso: string) => new Date(iso).getTime();

/** Answer requests by file name (e.g. "t17z.wrfsfcf18.grib2.idx"), 404 for null. */
function stubFetch(
  answer: (file: string, range: string | null) => Response | Promise<Response> | null,
) {
  const files: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const file = url.slice(url.indexOf("hrrr.t") + "hrrr.".length);
    files.push(file);
    const range = new Headers(init?.headers).get("range");
    return (await answer(file, range)) ?? new Response(null, { status: 404 });
  });
  return files;
}

afterEach(() => vi.unstubAllGlobals());

describe("messageRange", () => {
  const index = [
    "83:62783411:d=2026080617:PRATE:surface:6 hour fcst:",
    "84:62844158:d=2026080617:APCP:surface:0-6 hour acc fcst:",
    "173:164050969:d=2026080617:SBT114:top of atmosphere:6 hour fcst:",
    "",
  ].join("\n");

  it("ends a message where the next begins, and the last at the end of the file", () => {
    expect(messageRange(index, "PRATE:surface")).toBe("bytes=62783411-62844157");
    expect(messageRange(index, "SBT114:top of atmosphere")).toBe("bytes=164050969-");
  });

  it("is null for a field that isn't listed", () => {
    expect(messageRange(index, "MASSDEN:8 m above ground")).toBeNull();
  });
});

describe("findLatestRun", () => {
  it("takes the newest run whose last hour is published", async () => {
    const files = stubFetch((f) => (f.startsWith("t17z") ? new Response("idx") : null));
    const run = await findLatestRun(HOURLY, at("2026-08-06T19:20Z"));
    expect(new Date(run.initTimeMs).toISOString()).toBe("2026-08-06T17:00:00.000Z");
    expect(run.leadHours).toHaveLength(19);
    expect(files).toEqual(["t18z.wrfsfcf18.grib2.idx", "t17z.wrfsfcf18.grib2.idx"]);
  });

  it("only looks for six-hourly runs at 00/06/12/18 UTC, across midnight", async () => {
    const files = stubFetch((f) => (f.startsWith("t18z") ? new Response("idx") : null));
    const run = await findLatestRun(SIX_HOURLY, at("2026-08-07T01:30Z"));
    expect(new Date(run.initTimeMs).toISOString()).toBe("2026-08-06T18:00:00.000Z");
    expect(files).toEqual(["t00z.wrfsfcf48.grib2.idx", "t18z.wrfsfcf48.grib2.idx"]);
  });

  it("gives up when nothing recent is published", async () => {
    const files = stubFetch(() => null);
    await expect(findLatestRun(HOURLY, at("2026-08-06T19:20Z"))).rejects.toThrow(/No complete/);
    expect(files).toHaveLength(8);
  });

  describe("when the archive misbehaves", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("fails rather than passing an older run off as the latest", async () => {
      stubFetch((f) => new Response(null, { status: f.startsWith("t18z") ? 503 : 200 }));
      const run = expect(findLatestRun(HOURLY, at("2026-08-06T19:20Z"))).rejects.toThrow(/503/);
      await vi.runAllTimersAsync();
      await run;
    });

    it("stops waiting for a request that never settles", async () => {
      stubFetch(() => new Promise<Response>(() => {}));
      const run = expect(findLatestRun(HOURLY, at("2026-08-06T19:20Z"))).rejects.toThrow(
        /timed out/,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await run;
    });
  });
});

describe("loadFrame", () => {
  const grib = readFileSync(join(import.meta.dirname, "..", "fixtures", "grib", "prate_f06.grib2"));
  const rainIndex = (lead: number) =>
    `83:1000:d=2026080617:PRATE:surface:${lead} hour fcst:\n84:2000:d=2026080617:APCP:surface:x:\n`;
  const serve = (f: string) =>
    f.endsWith(".idx") ? new Response(rainIndex(1)) : new Response(grib, { status: 206 });

  const hours = (n: number) => Array.from({ length: n + 1 }, (_, i) => i);
  const runs: ForecastRun[] = [
    { initTimeMs: at("2026-08-06T17:00Z"), leadHours: hours(18) },
    { initTimeMs: at("2026-08-06T12:00Z"), leadHours: hours(48) },
  ];
  const { sources } = spliceRuns(runs);

  it("reads the listed bytes, north-up and in display units", async () => {
    let asked: string | null = null;
    stubFetch((f, range) => {
      asked = range;
      return serve(f);
    });
    const field = await loadFrame(runs, sources[6]!, PRECIP_LAYER);
    expect(asked).toBe("bytes=1000-1999");

    // HRRR scans south to north, so the field's first row is the message's last.
    const raw = decodeGrib2Message(new Uint8Array(grib)).values;
    const [ny, nx] = [1059, 1799];
    expect(field).toHaveLength(ny * nx);
    expect(raw.some((v) => v > 0)).toBe(true);
    for (let i = 0; i < field.length; i += 97) {
      const row = Math.floor(i / nx);
      const source = raw[(ny - 1 - row) * nx + (i % nx)]!;
      expect(field[i]).toBeCloseTo(source * 3600, 3);
    }
  });

  it("fills an hour the freshest run is missing from the older one", async () => {
    const files = stubFetch((f) => (f.startsWith("t17z") ? null : serve(f)));
    await loadFrame(runs, sources[7]!, PRECIP_LAYER);
    expect(files).toEqual([
      "t17z.wrfsfcf07.grib2.idx",
      "t12z.wrfsfcf12.grib2.idx",
      "t12z.wrfsfcf12.grib2",
    ]);
  });

  it("never reads rain from a run's hour 0, which NOAA fills with zeros", async () => {
    const files = stubFetch(serve);
    await loadFrame(runs, sources[0]!, PRECIP_LAYER);
    expect(files[0]).toBe("t12z.wrfsfcf05.grib2.idx");
  });

  it("fails when no run has the field", async () => {
    stubFetch(serve);
    await expect(loadFrame(runs, sources[6]!, SMOKE_LAYER)).rejects.toThrow(/MASSDEN/);
    await expect(loadFrame(runs.slice(0, 1), [sources[0]![0]!], PRECIP_LAYER)).rejects.toThrow(
      /no run has precip/,
    );
  });
});
