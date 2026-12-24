import { LOAD_PASSES, type LayerConfig } from "../config.ts";

/** Lead indices in progressive order: coarse strides first, no duplicates. */
export function progressiveLeadOrder(numLeads: number, passes: readonly number[]): number[][] {
  const seen = new Set<number>();
  return passes.map((stride) => {
    const pass: number[] = [];
    for (let i = 0; i < numLeads; i += stride) {
      if (!seen.has(i)) {
        seen.add(i);
        pass.push(i);
      }
    }
    const last = numLeads - 1;
    if (!seen.has(last)) {
      seen.add(last);
      pass.push(last);
    }
    return pass;
  });
}

/** One frame to load. */
export interface LoadStep {
  layerId: LayerConfig["id"];
  leadIndex: number;
  /** In the coarse pass that makes the map playable. */
  firstPass: boolean;
}

/**
 * Every frame, in loading order: both layers' coarse pass, then the rest of the
 * rain, then the rest of the smoke. Smoke fields are at least four times the
 * size, so finishing the rain first costs smoke little. With `saveData`, smoke stops
 * at every third hour (the map crossfades across the gaps).
 */
export function loadOrder(numLeads: number, saveData: boolean): LoadStep[] {
  const passes = progressiveLeadOrder(numLeads, LOAD_PASSES);
  const steps = (layerId: LoadStep["layerId"], from: number, to?: number): LoadStep[] =>
    passes
      .slice(from, to)
      .flat()
      .map((leadIndex) => ({ layerId, leadIndex, firstPass: from === 0 }));
  return [
    ...steps("precip", 0, 1),
    ...steps("smoke", 0, 1),
    ...steps("precip", 1),
    ...steps("smoke", 1, saveData ? 2 : undefined),
  ];
}
