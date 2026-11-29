import { describe, expect, it } from "vitest";
import { judge, nextStage, type PlanRide, stage, STAGES, stageOf, stageWorkout, totalMinutes } from "./plan";
import type { RideSample, RideSummary } from "./types";

const minutes = (id: string) => totalMinutes(stage(id)!);

describe("training plan stages", () => {
  it("last about an hour, cooling down at least 3 minutes", () => {
    expect(minutes("A1")).toBe(60);
    // 3 × 15 would run over the hour: the warm-up is cut to 8 minutes and the cool-down is the minimum.
    expect(minutes("A2")).toBe(62);
    expect(stage("A2")!.segs.slice(0, 4).every((x) => x.s === 60)).toBe(true);
    expect(stage("A2")!.segs.at(-1)!.s).toBe(180);
    for (const id of ["A3", "A4", "B1", "B2", "B3", "B4", "B30/15"]) expect(minutes(id)).toBe(60);
  });

  it("are the plan's watts at FTP 210", () => {
    const w = stageWorkout(stage("A1")!, 210);
    expect(w.name).toBe("A1 · Sweet spot 3 × 12");
    const watts = w.steps.map((x) => x.watts);
    expect(watts.slice(0, 6)).toEqual([116, 120, 124, 128, 132, 137]); // 55 → 65 % ramp
    expect(watts.slice(6, 10)).toEqual([210, 116, 210, 116]);
    expect(w.steps.filter((x) => x.seconds === 720).map((x) => x.watts)).toEqual([191, 191, 191]);
    expect(w.steps.filter((x) => x.seconds === 240).map((x) => x.watts)).toEqual([120, 120]);
    const b = stageWorkout(stage("B2")!, 210);
    expect(b.steps.filter((x) => x.watts === 235)).toHaveLength(5);
    expect(b.steps.filter((x) => x.seconds === 30 && x.watts === 252)).toHaveLength(3);
    const tf = stageWorkout(stage("B30/15")!, 210);
    expect(tf.steps.filter((x) => x.watts === 260 && x.seconds === 30)).toHaveLength(39);
  });

  it("are found again by the workout name", () => {
    for (const st of STAGES) expect(stageOf(stageWorkout(st, 250).name)).toBe(st);
    expect(stageOf("Sweet spot 3 × 10")).toBeUndefined();
    expect(stageOf(null)).toBeUndefined();
  });
});

/** One-second samples of riding the stage's steps at `power(step, target)` (every step in full unless `skip`). */
function ride(id: string, power: (step: number, target: number) => number | null, skip = new Set<number>()): RideSample[] {
  const w = stageWorkout(stage(id)!, 210);
  const out: RideSample[] = [];
  w.steps.forEach((s, i) => {
    const n = skip.has(i) ? 5 : s.seconds;
    for (let k = 0; k < n; k++) {
      const p = k < 2 ? 100 : power(i, s.watts); // the ERG ramps in
      out.push({ t_s: out.length, distance_m: 0, elevation_m: 0, grade_pct: 0, speed_kmh: 30, power_w: p, cadence_rpm: 90, heart_rate_bpm: null, xz: null, step: i, step_w: s.watts });
    }
  });
  return out;
}

describe("judging a plan ride", () => {
  const A1 = stage("A1")!;
  const workSteps = A1.segs.flatMap((x, i) => (x.block !== undefined ? [i] : []));

  it("holds when every interval is ridden at its target", () => {
    const v = judge(A1, ride("A1", (_, t) => t + (Math.random() - 0.5) * 6))!;
    expect(v.held).toBe(true);
    expect(v.heldCount).toBe(3);
    expect(v.blocks[0].target).toBe(191);
  });

  it("fails when the watts were lowered in one interval", () => {
    const v = judge(A1, ride("A1", (i, t) => (i === workSteps[2] ? t - 10 : t)))!;
    expect(v.held).toBe(false);
    expect(v.heldCount).toBe(2);
  });

  it("fails when an interval was skipped or the ride ended early", () => {
    expect(judge(A1, ride("A1", (_, t) => t, new Set([workSteps[1]])))!.held).toBe(false);
    const early = ride("A1", (_, t) => t).filter((x) => (x.step ?? 0) < workSteps[2]);
    expect(judge(A1, early)!.heldCount).toBe(2);
  });

  it("judges 30/15s by the series", () => {
    const st = stage("B30/15")!;
    const v = judge(st, ride("B30/15", (_, t) => t))!;
    expect(v.blocks).toHaveLength(3);
    expect(v.held).toBe(true);
  });

  it("knows nothing of rides without steps", () => {
    expect(judge(A1, ride("A1", (_, t) => t).map((x) => ({ ...x, step: undefined })))).toBeNull();
  });
});

describe("the next stage", () => {
  const pr = (id: string, held: boolean | null): PlanRide => ({ summary: { id } as RideSummary, stage: stage(id)!, verdict: null, held, overridden: false });

  it("starts at the bottom, moves up after a held ride and repeats one that was not", () => {
    expect(nextStage("A", [])).toBe("A1");
    expect(nextStage("A", [pr("A1", true)])).toBe("A2");
    expect(nextStage("A", [pr("A2", false), pr("A1", true)])).toBe("A2");
    expect(nextStage("A", [pr("A4", true)])).toBe("A4");
    expect(nextStage("A", [pr("B1", true)])).toBe("A1");
  });

  it("leaves the B ladder alone after a 30/15 ride", () => {
    expect(nextStage("B", [pr("B30/15", true), pr("B2", true)])).toBe("B3");
  });
});
