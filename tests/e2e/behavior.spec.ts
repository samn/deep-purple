import { expect, test, type Page } from "@playwright/test";
import { fixtureManifest, gotoApp, routeFixtures, waitForLoaded } from "./helpers.ts";

test.describe("playback", () => {
  test.beforeEach(async ({ context, page }) => {
    await routeFixtures(context);
    await gotoApp(page);
    await waitForLoaded(page);
  });

  test("play advances the clock; pause stops it; scrubbing pauses", async ({ page }) => {
    const rel = page.locator(".rel-label");
    const playBtn = page.locator(".play-btn");
    // Opens on "now": the pinned clock is 2h after the init.
    await expect(rel).toHaveText("+2h");

    await playBtn.click();
    await expect(playBtn).toHaveAttribute("aria-label", "Pause animation");
    await expect(rel).not.toHaveText("+2h", { timeout: 5000 });

    await playBtn.click();
    await expect(playBtn).toHaveAttribute("aria-label", "Play animation");
    const frozen = await rel.textContent();
    await page.waitForTimeout(700);
    await expect(rel).toHaveText(frozen!);

    await playBtn.click();
    await expect(playBtn).toHaveAttribute("aria-label", "Pause animation");
    await page.locator(".scrubber").fill("12");
    await expect(playBtn).toHaveAttribute("aria-label", "Play animation");
    await expect(rel).toHaveText("+12h");
  });

  test("autoplay starts once the first pass is loaded", async ({ context }) => {
    const page = await context.newPage();
    await gotoApp(page, "");
    await waitForLoaded(page);
    await expect(page.locator(".play-btn")).toHaveAttribute("aria-label", "Pause animation");
  });

  test("runs from the freshest init to the end of the spliced forecast", async ({ page }) => {
    // Hour 0 is the hourly 18-hour run's init — five hours ahead of the
    // six-hourly run in these fixtures — and the timeline reaches as far as the
    // six-hourly run's +48 h lands from there, which is short of +48.
    const init = new Date(fixtureManifest.initTimeMs).toISOString();
    expect(fixtureManifest.runs[0]!.initTimeIso).toBe(init);
    expect(fixtureManifest.runs[1]!.initTimeIso).not.toBe(init);
    expect(fixtureManifest.maxHours).toBeLessThan(48);

    await expect(page.locator(".scrubber")).toHaveAttribute(
      "max",
      String(fixtureManifest.maxHours),
    );
    // The axis is labelled for the range that exists, not a fixed 0–48.
    const ticks = await page.locator(".axis-tick").allTextContents();
    expect(ticks.at(-1)).toBe(`+${fixtureManifest.maxHours}h`);
    expect(ticks[0]).toBe("0h");

    // Scrubbing to the far end lands on the last hour that has frames, not on
    // a nominal +48 h no run reaches.
    await page.locator(".scrubber").press("End");
    await expect(page.locator(".rel-label")).toHaveText(`+${fixtureManifest.maxHours}h`);
  });

  test("draws frames from both spliced runs", async ({ context }) => {
    // The hourly run covers 0–18 h and the six-hourly one carries the tail; if
    // the splice collapsed to one run, the map would either stop at +18 h or
    // lose the fresher nose it was introduced for.
    expect(fixtureManifest.runs.map((r) => r.frames)).toEqual([19, 25]);

    const cycles = new Set<string>();
    const page = await context.newPage();
    page.on("request", (req) => {
      const m = /hrrr\.(t\d\dz)\.wrfsfcf\d\d\.grib2$/.exec(req.url());
      if (m) cycles.add(m[1]!);
    });
    await gotoApp(page);
    await waitForLoaded(page);
    expect([...cycles].sort()).toEqual(["t12z", "t17z"]);
  });

  test("leaves the timeline alone once the user has moved it", async ({ context }) => {
    const page = await context.newPage();
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    await page.route(/\.grib2$/, async (route) => {
      await held;
      await route.fallback();
    });
    await gotoApp(page, "");
    await expect(page.locator(".status")).toHaveText("Loading frames…");
    await page.locator(".scrubber").fill("30");

    release();
    await waitForLoaded(page);
    // Autoplay would have started on the first pass.
    await expect(page.locator(".play-btn")).toHaveAttribute("aria-label", "Play animation");
    await expect(page.locator(".rel-label")).toHaveText("+30h");
  });

  test("valid-time label reflects the forecast init time", async ({ page }) => {
    // Opens on "now", 2h after the init under the pinned clock.
    const init = new Date(fixtureManifest.initTimeMs + 2 * 3_600_000);
    const expected = new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      hour: "numeric",
      timeZone: "America/Denver",
    }).format(init);
    // ICU versions differ on the comma after the weekday; ignore it.
    const label = (await page.locator(".time-label").textContent())?.replace(",", "");
    expect(label).toBe(expected.replace(",", ""));
  });
});

test.describe("failure handling", () => {
  test("shows an error when the store is unreachable", async ({ context, page }) => {
    await context.route(
      (u) => u.hostname !== "localhost" && u.hostname !== "127.0.0.1",
      (route) =>
        route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" }, body: "" }),
    );
    await page.goto("/?autoplay=0");
    await expect(page.locator(".status-error")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".status-error")).toContainText("Could not load forecast data");
  });

  test("says so when a layer has no frames, rather than showing clear skies", async ({
    context,
    page,
  }) => {
    await routeFixtures(context);
    await context.route(/\.grib2$/, (route) =>
      route.fulfill({ status: 403, headers: { "access-control-allow-origin": "*" }, body: "" }),
    );
    await gotoApp(page);
    await waitForLoaded(page);
    const error = page.locator(".status-visible.status-error");
    await expect(error).toHaveText("Could not load smoke and rain data");
    // Only for layers the user is looking at.
    await page.locator('.chip[data-layer="smoke"]').click();
    await expect(error).toHaveText("Could not load rain data");
  });

  const hasForecast = (page: Page) =>
    page.evaluate(() => {
      const map = (window as unknown as { __map: { getLayer(id: string): unknown } }).__map;
      return ["smoke", "precip"].every((id) => map.getLayer(id));
    });

  test("draws the forecast without a basemap", async ({ context, page }) => {
    await routeFixtures(context);
    await context.route("https://tiles.openfreemap.org/**", (route) =>
      route.fulfill({ status: 503, headers: { "access-control-allow-origin": "*" }, body: "" }),
    );
    await gotoApp(page);
    await waitForLoaded(page);
    expect(await hasForecast(page)).toBe(true);
  });

  for (const gpu of [1, 0]) {
    test(`redraws the forecast after losing the WebGL context (gpu=${gpu})`, async ({
      context,
      page,
    }) => {
      await routeFixtures(context);
      await gotoApp(page, `?autoplay=0&gpu=${gpu}`);
      await waitForLoaded(page);
      // Clear of the bars, whose progress line may still be fading out.
      const shot = () => page.screenshot({ clip: { x: 0, y: 150, width: 300, height: 250 } });
      const before = await shot();
      await page.evaluate(async () => {
        const canvas = document.querySelector<HTMLCanvasElement>("canvas.maplibregl-canvas")!;
        const lose = canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
        const restored = new Promise((resolve) =>
          canvas.addEventListener("webglcontextrestored", resolve, { once: true }),
        );
        lose.loseContext();
        // Can't be restored until the loss has been handled.
        setTimeout(() => lose.restoreContext(), 200);
        await restored;
      });
      await expect.poll(() => hasForecast(page)).toBe(true);
      await expect.poll(async () => (await shot()).equals(before)).toBe(true);
    });
  }
});

test.describe("hidden layers", () => {
  test("aren't downloaded until shown, and stay hidden on the next visit", async ({
    context,
    page,
  }) => {
    await routeFixtures(context);
    await gotoApp(page);
    await waitForLoaded(page);
    const smoke = page.locator('.chip[data-layer="smoke"]');
    await smoke.click();

    // Smoke fields run to hundreds of kB, rain to tens.
    let smokeRequests = 0;
    page.on("request", (r) => {
      const [start, end] = (r.headers()["range"] ?? "").match(/\d+/g)?.map(Number) ?? [];
      if (r.url().endsWith(".grib2") && end! - start! > 500_000) smokeRequests++;
    });

    await gotoApp(page);
    await waitForLoaded(page);
    await expect(smoke).toHaveAttribute("aria-pressed", "false");
    expect(smokeRequests).toBe(0);

    await smoke.click();
    await expect.poll(() => smokeRequests).toBe(fixtureManifest.coarseLeads.length);
  });
});

test.describe("geolocation", () => {
  test.use({
    geolocation: { longitude: -104.99, latitude: 39.74 },
    permissions: ["geolocation"],
  });

  test("centers the map on the user's location inside the HRRR domain", async ({
    context,
    page,
  }) => {
    await routeFixtures(context);
    await gotoApp(page);
    await page.waitForFunction(() => {
      const map = (window as unknown as { __map?: { getCenter(): { lng: number; lat: number } } })
        .__map;
      if (!map) return false;
      const c = map.getCenter();
      return Math.abs(c.lng - -104.99) < 0.5 && Math.abs(c.lat - 39.74) < 0.5;
    });
  });
});

test.describe("long-open tab", () => {
  test.beforeEach(async ({ context, page }) => {
    await routeFixtures(context);
    await gotoApp(page);
    await waitForLoaded(page);
  });

  test("looks for a newer run when it comes back after a while, and moves the now tick", async ({
    page,
  }) => {
    const tick = page.locator(".now-tick");
    const before = await tick.evaluate((el) => (el as HTMLElement).style.left);
    const looked = page.waitForRequest((r) => r.url().endsWith(".t18z.wrfsfcf18.grib2.idx"));

    // 20 minutes on, the tab returns to the foreground.
    await page.clock.setFixedTime(
      new Date(fixtureManifest.initTimeMs + 2 * 3_600_000 + 20 * 60_000),
    );
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

    await looked;
    expect(await tick.evaluate((el) => (el as HTMLElement).style.left)).not.toBe(before);
    // There is no newer run in the recording, so nothing is offered.
    await page.waitForTimeout(1000);
    await expect(page.locator(".update-notice")).toHaveCount(0);
  });

  test("doesn't re-check right away", async ({ page }) => {
    let looked = false;
    page.on("request", (r) => {
      if (r.url().endsWith(".idx")) looked = true;
    });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(1000);
    expect(looked).toBe(false);
  });

  test("offers a newer run, and loads it on request", async ({ page }) => {
    await page.evaluate(() => {
      const worker = (window as unknown as { __worker: Worker }).__worker;
      worker.onmessage?.(new MessageEvent("message", { data: { type: "latest", newer: true } }));
    });
    const notice = page.locator(".update-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toHaveAttribute("role", "status");
    await expect(notice).toContainText("Newer forecast available");
    await Promise.all([
      page.waitForEvent("load"),
      notice.getByRole("button", { name: "Update" }).click(),
    ]);
  });
});

test.describe("accessibility", () => {
  test.beforeEach(async ({ context, page }) => {
    await routeFixtures(context);
    await gotoApp(page);
    await waitForLoaded(page);
  });

  test("the scrubber announces the forecast time, and both labels agree on it", async ({
    page,
  }) => {
    const slider = page.locator(".scrubber");
    // Past the half hour: the clock must round like "+Nh" does, not truncate.
    await slider.fill("5.6");
    await expect(page.locator(".rel-label")).toHaveText("+6h");
    const expected = new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      hour: "numeric",
      timeZone: "America/Denver",
    }).format(new Date(fixtureManifest.initTimeMs + 6 * 3_600_000));
    const clock = (await page.locator(".time-label").textContent())!;
    expect(clock.replace(",", "")).toBe(expected.replace(",", ""));
    await expect(slider).toHaveAttribute("aria-valuetext", `${clock}, 6 hours ahead`);
  });

  test("status messages are announced", async ({ page }) => {
    await expect(page.locator(".status")).toHaveAttribute("role", "status");
  });

  test("says why locate did nothing when permission is off", async ({ page }) => {
    await page.locator(".locate-btn").click();
    await expect(page.locator(".status.status-visible")).toHaveText(
      "Location permission is off for this site.",
    );
    // It passes, rather than sitting over the map.
    await expect(page.locator(".status.status-visible")).toHaveCount(0, { timeout: 8000 });
  });
});

test.describe("locating outside the forecast area", () => {
  test.use({ geolocation: { longitude: -0.12, latitude: 51.5 }, permissions: ["geolocation"] });

  test("says so, and leaves the map where it was", async ({ context, page }) => {
    await routeFixtures(context);
    await gotoApp(page);
    await waitForLoaded(page);
    await page.locator(".locate-btn").click();
    await expect(page.locator(".status.status-visible")).toHaveText(
      "Your location is outside the HRRR forecast area.",
    );
    const center = await page.evaluate(() =>
      (window as unknown as { __map: { getCenter(): { lng: number } } }).__map.getCenter(),
    );
    expect(center.lng).toBeCloseTo(-97.5, 0);
  });
});
