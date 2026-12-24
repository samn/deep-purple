import { describe, expect, it } from "vitest";
import { loadOrder } from "../../src/worker/schedule.ts";

describe("loadOrder", () => {
  const leads = (order: ReturnType<typeof loadOrder>, id: string) =>
    order.filter((s) => s.layerId === id).map((s) => s.leadIndex);

  it("loads every frame once: both coarse passes, then rain, then smoke", () => {
    const order = loadOrder(44, false);
    for (const id of ["precip", "smoke"]) {
      expect(leads(order, id).sort((a, b) => a - b)).toEqual([...Array(44).keys()]);
    }
    const coarse = [0, 6, 12, 18, 24, 30, 36, 42, 43];
    const first = order.slice(0, coarse.length * 2);
    expect(leads(first, "precip")).toEqual(coarse);
    expect(leads(first, "smoke")).toEqual(coarse);
    expect(order.map((s) => s.firstPass)).toEqual(order.map((_, i) => i < first.length));
    // Nothing but smoke is left once smoke's finer passes start.
    const rest = order.slice(first.length).map((s) => s.layerId);
    expect(rest.lastIndexOf("precip")).toBeLessThan(rest.indexOf("smoke"));
  });

  it("stops smoke at every third hour to save data", () => {
    const order = loadOrder(44, true);
    expect(leads(order, "precip")).toHaveLength(44);
    expect(leads(order, "smoke").every((h) => h % 3 === 0 || h === 43)).toBe(true);
  });
});
