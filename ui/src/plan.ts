// Robin's training plan: unit A (sweet spot / threshold, Tuesdays) and unit B (VO2max,
// Thursdays) in stages, plus the 30/15s as an alternative B. Each stage builds an ERG workout
// from the FTP, about an hour long. Whether a ride held its targets is judged afterwards from
// the stored ride's one-second samples (`step`, `step_w`), so it does not matter which window
// ran it and nothing extra is kept besides the rider's own corrections of a verdict.
import type { RideRecord, RideSample, RideSummary, Workout } from "./types";

export type Unit = "A" | "B";

/** One segment: percent of FTP, seconds, and whether it is a work interval (`block` groups short ones into a series). */
interface Seg {
  pct: number;
  s: number;
  block?: number;
}

export interface Stage {
  id: string;
  unit: Unit;
  title: string;
  /** The main set in words, for the card. */
  main: string;
  segs: Seg[];
}

const HOUR = 3600;
const MIN_COOL = 180;

/** A ramp as one-minute steps from `from` to `to` percent. */
function ramp(from: number, to: number, minutes: number): Seg[] {
  return Array.from({ length: minutes }, (_, k) => ({ pct: from + ((to - from) * k) / (minutes - 1), s: 60 }));
}

function warmA(rampMin: number): Seg[] {
  return [...ramp(55, 65, rampMin), { pct: 100, s: 60 }, { pct: 55, s: 60 }, { pct: 100, s: 60 }, { pct: 55, s: 60 }];
}

function warmB(): Seg[] {
  const openers = [0, 1, 2].flatMap(() => [{ pct: 120, s: 30 }, { pct: 55, s: 30 }]);
  return [...ramp(55, 65, 8), ...openers, { pct: 55, s: 60 }];
}

/** `n` work intervals at `pct` for `min` minutes with `restMin` at `restPct` between them. */
function intervals(n: number, min: number, pct: number, restMin: number, restPct: number): Seg[] {
  const out: Seg[] = [];
  for (let i = 0; i < n; i++) {
    if (i > 0) out.push({ pct: restPct, s: restMin * 60 });
    out.push({ pct, s: min * 60, block: i });
  }
  return out;
}

const seconds = (segs: Seg[]) => segs.reduce((t, x) => t + x.s, 0);

/** Warm-up, main set and the cool-down at 50 % that fills up to an hour (3 minutes at least). */
function session(warm: Seg[], main: Seg[]): Seg[] {
  const cool = Math.max(MIN_COOL, HOUR - seconds(warm) - seconds(main));
  return [...warm, ...main, { pct: 50, s: cool }];
}

/** Unit A: a 10 minute warm-up, cut to 8 (a shorter ramp) when the hour would be exceeded. */
function unitA(main: Seg[]): Seg[] {
  const long = warmA(6);
  return seconds(long) + seconds(main) + MIN_COOL > HOUR ? session(warmA(4), main) : session(long, main);
}

function thirtyFifteens(): Seg[] {
  const out: Seg[] = [];
  for (let series = 0; series < 3; series++) {
    if (series > 0) out.push({ pct: 50, s: 180 });
    for (let k = 0; k < 13; k++) out.push({ pct: 124, s: 30, block: series }, { pct: 50, s: 15 });
  }
  return out;
}

export const STAGES: Stage[] = [
  { id: "A1", unit: "A", title: "Sweet spot 3 × 12", main: "3 × 12 min at 91 % · 4 min at 57 % between", segs: unitA(intervals(3, 12, 91, 4, 57)) },
  { id: "A2", unit: "A", title: "Sweet spot 3 × 15", main: "3 × 15 min at 91 % · 3 min at 57 % between", segs: unitA(intervals(3, 15, 91, 3, 57)) },
  { id: "A3", unit: "A", title: "Sweet spot 2 × 20", main: "2 × 20 min at 93 % · 5 min at 57 % between", segs: unitA(intervals(2, 20, 93, 5, 57)) },
  { id: "A4", unit: "A", title: "Threshold 2 × 20", main: "2 × 20 min at 98 % · 5 min at 57 % between", segs: unitA(intervals(2, 20, 98, 5, 57)) },
  { id: "B1", unit: "B", title: "VO2max 4 × 4", main: "4 × 4 min at 112 % · 4 min at 55 % between", segs: session(warmB(), intervals(4, 4, 112, 4, 55)) },
  { id: "B2", unit: "B", title: "VO2max 5 × 4", main: "5 × 4 min at 112 % · 4 min at 55 % between", segs: session(warmB(), intervals(5, 4, 112, 4, 55)) },
  { id: "B3", unit: "B", title: "VO2max 6 × 4", main: "6 × 4 min at 112 % · 4 min at 55 % between", segs: session(warmB(), intervals(6, 4, 112, 4, 55)) },
  { id: "B4", unit: "B", title: "VO2max 5 × 5", main: "5 × 5 min at 112 % · 4 min at 55 % between", segs: session(warmB(), intervals(5, 5, 112, 4, 55)) },
  { id: "B30/15", unit: "B", title: "30/15s 3 × 13", main: "3 series of 13 × (30 s at 124 % / 15 s at 50 %) · 3 min at 50 % between", segs: session(warmB(), thirtyFifteens()) },
];

/** The stages that progress (the 30/15s are a stand-in for the current B stage, not a step up). */
export const LADDER: Record<Unit, string[]> = { A: ["A1", "A2", "A3", "A4"], B: ["B1", "B2", "B3", "B4"] };

export const UNIT_TITLE: Record<Unit, string> = { A: "Sweet spot / threshold", B: "VO2max" };
export const UNIT_DAY: Record<Unit, string> = { A: "Tuesday", B: "Thursday" };

export function stage(id: string): Stage | undefined {
  return STAGES.find((s) => s.id === id);
}

const watts = (pct: number, ftp: number) => Math.round((pct / 100) * ftp);

/** The workout of a stage at this FTP. Its name starts with the stage id, which is how rides are found again. */
export function stageWorkout(st: Stage, ftp: number): Workout {
  return { name: `${st.id} · ${st.title}`, steps: st.segs.map((x) => ({ watts: watts(x.pct, ftp), seconds: x.s })) };
}

/** The stage a stored ride's workout name belongs to. */
export function stageOf(workoutName: string | null): Stage | undefined {
  if (!workoutName) return undefined;
  const id = workoutName.split(" · ")[0];
  return stage(id);
}

export interface BlockResult {
  /** Seconds ridden of the block's work, out of `planned`. */
  ridden: number;
  planned: number;
  /** Average power over the work after the trainer's first seconds of ramping in, and the target. */
  avg: number | null;
  target: number;
  held: boolean;
}

export interface Verdict {
  held: boolean;
  blocks: BlockResult[];
  /** Blocks held, of all. */
  heldCount: number;
}

/** Seconds at an interval's start left out of its average: ERG takes a few to get there. */
const LEAD_IN_S = 3;

/**
 * Whether a ride of `st` held its targets: every work block (an interval, or a series of 30/15s)
 * ridden for 95 % of its time at an average of 97 % of the planned watts (95 % for 30 s
 * efforts, where the ERG lag weighs more). Lowering the watts with − or skipping fails it.
 * Null when the samples carry no steps (rides from before steps were recorded).
 */
export function judge(st: Stage, samples: RideSample[]): Verdict | null {
  if (!samples.some((x) => typeof x.step === "number")) return null;
  const byStep = new Map<number, RideSample[]>();
  for (const x of samples) {
    if (typeof x.step !== "number") continue;
    let list = byStep.get(x.step);
    if (!list) byStep.set(x.step, (list = []));
    list.push(x);
  }
  const blocks = new Map<number, { ridden: number; planned: number; sum: number; n: number; targetSum: number; short: boolean }>();
  st.segs.forEach((seg, i) => {
    if (seg.block === undefined) return;
    let b = blocks.get(seg.block);
    if (!b) blocks.set(seg.block, (b = { ridden: 0, planned: 0, sum: 0, n: 0, targetSum: 0, short: seg.s < 60 }));
    const got = byStep.get(i) ?? [];
    b.planned += seg.s;
    b.ridden += Math.min(seg.s, got.length);
    got.slice(LEAD_IN_S).forEach((x) => {
      b.sum += x.power_w ?? 0;
      b.n += 1;
      b.targetSum += x.step_w ?? 0;
    });
  });
  const out: BlockResult[] = [...blocks.values()].map((b) => {
    const avg = b.n ? b.sum / b.n : null;
    const target = b.n ? b.targetSum / b.n : 0;
    const held = b.ridden >= 0.95 * b.planned && avg !== null && avg >= (b.short ? 0.95 : 0.97) * target;
    return { ridden: b.ridden, planned: b.planned, avg, target, held };
  });
  const heldCount = out.filter((b) => b.held).length;
  return { held: heldCount === out.length && out.length > 0, blocks: out, heldCount };
}

/** The rider's own verdict on a ride, where they disagree with the computed one (localStorage, by ride id). */
const OVERRIDE_KEY = "wattsup.planOverrides";

export function loadOverrides(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(OVERRIDE_KEY);
    const v = raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function setOverride(rideId: string, held: boolean | null) {
  const all = loadOverrides();
  if (held === null) delete all[rideId];
  else all[rideId] = held;
  try {
    localStorage.setItem(OVERRIDE_KEY, JSON.stringify(all));
  } catch {
    // storage refused: the computed verdict stands
  }
}

export interface PlanRide {
  summary: RideSummary;
  stage: Stage;
  verdict: Verdict | null;
  /** The verdict shown: the rider's correction if any, else the computed one (null: unknown). */
  held: boolean | null;
  overridden: boolean;
}

export function planRide(rec: RideRecord, overrides: Record<string, boolean>): PlanRide | null {
  const st = stageOf(rec.summary.workout);
  if (!st) return null;
  const verdict = judge(st, rec.samples);
  const own = overrides[rec.summary.id];
  const overridden = typeof own === "boolean";
  return { summary: rec.summary, stage: st, verdict, held: overridden ? own : (verdict?.held ?? null), overridden };
}

/**
 * The stage to ride next in a unit: one up the ladder after a held ride of the stage, the
 * same again otherwise; the 30/15s leave the ladder where it was. `rides` newest first.
 */
export function nextStage(unit: Unit, rides: PlanRide[]): string {
  const ladder = LADDER[unit];
  const last = rides.find((r) => r.stage.unit === unit && ladder.includes(r.stage.id));
  if (!last) return ladder[0];
  const i = ladder.indexOf(last.stage.id);
  return last.held ? ladder[Math.min(ladder.length - 1, i + 1)] : last.stage.id;
}

/** Minutes and the main set's targets at this FTP, for a card. */
export function stageLine(st: Stage, ftp: number): string {
  const work = st.segs.find((x) => x.block !== undefined);
  const rest = st.segs.find((x, i) => i > 0 && st.segs[i - 1].block !== undefined && x.block === undefined);
  const min = Math.round(seconds(st.segs) / 60);
  return `${min} min · work ${work ? watts(work.pct, ftp) : 0} W${rest ? ` · easy ${watts(rest.pct, ftp)} W` : ""}`;
}

export function totalMinutes(st: Stage): number {
  return seconds(st.segs) / 60;
}
