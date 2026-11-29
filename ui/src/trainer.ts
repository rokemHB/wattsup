// The trainer screen: ERG workouts without the 3D world, for training beside a video.
// Setup (quick block or a workout), the live view (target, power, step clock, +/- watts,
// skip, end) and the summary when it is done. The 3D world is not built in this mode.
import { api } from "./api";
import { $, el } from "./dom";
import { duration, num } from "./format";
import { drawWorkout } from "./hud";
import { LADDER, loadOverrides, nextStage, type PlanRide, planRide, setOverride, stage, stageLine, stageOf, stageWorkout, UNIT_DAY, UNIT_TITLE, type Unit } from "./plan";
import type { EngineSnapshot, RideSummary, Workout } from "./types";
import { currentWorkout, describe, fromPreset, loadFtp, loadWorkouts, PRESETS, rampOutcome, saveFtp } from "./workouts";

export interface TrainerCallbacks {
  /** Starts `w` in ERG mode on the flat road, with no world. */
  start(w: Workout): Promise<void>;
  /** The workout is over or was ended: store the ride, stop the workout. */
  end(): Promise<void>;
  /** Holds `watts` in ERG mode with no workout: no clock, no intervals. */
  startFree(watts: number): Promise<void>;
  /** The free session was ended: store the ride, back to SIM mode. */
  endFree(): Promise<void>;
  /** Opens the workout editor on `w` (index into the saved list, -1 for a preset). */
  edit(w: Workout, index: number): void;
  settings(): void;
  /** Opens the small always-on-top window (true), or closes it from inside (false). */
  compact(on: boolean): Promise<void>;
}

type Phase = "setup" | "live" | "done";

/** A quick block: warm-up and cool-down as a share of FTP, the main part at the given watts. */
export function quickBlock(minutes: number, watts: number, warmMin: number, coolMin: number, ftp: number): Workout {
  const steps = [];
  if (warmMin > 0) steps.push({ watts: Math.round((0.55 * ftp) / 5) * 5, seconds: warmMin * 60 });
  steps.push({ watts, seconds: minutes * 60 });
  if (coolMin > 0) steps.push({ watts: Math.round((0.5 * ftp) / 5) * 5, seconds: coolMin * 60 });
  return { name: `${minutes} min at ${watts} W`, steps };
}

/** A ride's day for the plan: "Tue 25 Nov (4 days ago)". */
export function rideDay(ms: number, now = Date.now()): string {
  const day = (t: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  };
  const days = Math.round((day(now) - day(ms)) / 86_400_000);
  const date = new Date(ms).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  return `${date} (${days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`})`;
}

/** A plan ride's verdict in words: "held 3/3", "not held 1/3" or "no data". */
function verdictText(r: PlanRide): string {
  const v = r.verdict;
  const count = v ? ` ${v.heldCount}/${v.blocks.length}` : "";
  const own = r.overridden ? " · your call" : "";
  if (r.held === null) return "? no data";
  return (r.held ? `✓ held${count}` : `✗ not held${count}`) + own;
}

/** The line under the live numbers: ridden time and distance (and energy, where there is room: not in the small window). */
function elapsedLine(s: EngineSnapshot["session"]): string {
  const km = `${(s.stats.distance_m / 1000).toFixed(1)} km`;
  if (document.body.classList.contains("compact")) return `${km} · ${duration(s.elapsed_s)}`;
  return `${duration(s.elapsed_s)} · ${km} · ${Math.round(s.stats.energy_kj)} kJ`;
}

export class TrainerScreen {
  private phase: Phase = "setup";
  private workout: Workout | null = null;
  private barKey = "";
  private ftp = loadFtp();
  private compact = false;
  /** A free ERG session (a target, no workout). */
  private free = false;
  private lastTarget = 0;
  /** Plan rides found among the stored rides, newest first. */
  private planRides: PlanRide[] = [];
  /** The stage picked per unit (the suggested one until a chip is clicked). */
  private planPick: Partial<Record<Unit, string>> = {};
  private planLoads = 0;
  /** When this window started the current workout (ms), to find its stored ride afterwards. */
  private startedAt = 0;

  constructor(private cb: TrainerCallbacks) {
    $("trainer-quick").onclick = () => {
      const n = (id: string) => Number($<HTMLInputElement>(id).value) || 0;
      const w = quickBlock(Math.max(1, n("trainer-min")), Math.max(0, n("trainer-watts")), n("trainer-warm"), n("trainer-cool"), this.ftp);
      this.begin(w);
    };
    const ftp = $<HTMLInputElement>("trainer-ftp");
    ftp.onchange = () => {
      this.ftp = Math.min(600, Math.max(50, Number(ftp.value) || this.ftp));
      saveFtp(this.ftp);
      api.setFtp(this.ftp).catch(console.error);
      this.renderSetup();
    };
    $("trainer-free").onclick = () => this.beginFree(Math.max(0, Number($<HTMLInputElement>("trainer-free-watts").value) || 0));
    $("trainer-minus").onclick = () => this.adjust(-1);
    $("trainer-plus").onclick = () => this.adjust(1);
    $("trainer-skip").onclick = () => api.skipWorkoutStep().catch(console.error);
    $("trainer-end").onclick = () => this.finish();
    $("trainer-done-ok").onclick = () => this.showSetup();
    $("trainer-settings").onclick = () => cb.settings();
    $("trainer-compact").onclick = () => cb.compact(!this.compact).catch(console.error);
  }

  /** Shows the setup view (unless a workout is running, which keeps the live view). */
  open() {
    this.ftp = loadFtp();
    if (this.phase === "setup") this.showSetup();
  }

  /** Reads the stored rides of the plan again (the newest five per unit, with their samples) and redraws it. */
  private refreshPlan(): Promise<void> {
    const n = ++this.planLoads;
    const load = async () => {
      const all = await api.rides();
      const count: Record<Unit, number> = { A: 0, B: 0 };
      const pick: RideSummary[] = [];
      for (const r of [...all].sort((a, b) => b.started_at_ms - a.started_at_ms)) {
        const st = stageOf(r.workout);
        if (st && count[st.unit]++ < 5) pick.push(r);
      }
      const overrides = loadOverrides();
      const recs = await Promise.all(pick.map((r) => api.ride(r.id).catch(() => null)));
      return recs.flatMap((rec) => {
        const p = rec && planRide(rec, overrides);
        return p ? [p] : [];
      });
    };
    return load()
      .then((list) => {
        if (n !== this.planLoads) return;
        this.planRides = list;
        this.renderPlan();
      })
      .catch(console.error);
  }

  private renderPlan() {
    $("trainer-plan").replaceChildren(...(["A", "B"] as Unit[]).map((u) => this.unitCard(u)));
  }

  private unitCard(u: Unit): HTMLElement {
    const rides = this.planRides.filter((r) => r.stage.unit === u);
    const next = nextStage(u, this.planRides);
    const st = stage(this.planPick[u] ?? next) ?? stage(next)!;
    const head = el("div", { className: "plan-head" }, el("span", { className: "unit" }, u), el("b", {}, UNIT_TITLE[u]), el("span", { className: "hint" }, UNIT_DAY[u]));
    const last = rides[0];
    const lastLine = last
      ? el("div", { className: "plan-last" }, el("span", { className: "when" }, `Last ridden ${rideDay(last.summary.started_at_ms)}:`), el("b", {}, last.stage.id), this.verdictButton(last))
      : el("div", { className: "plan-last" }, el("span", { className: "when" }, "Not ridden yet"));
    const ids = [...LADDER[u], ...(u === "B" ? ["B30/15"] : [])];
    const chips = el(
      "div",
      { className: "plan-stages" },
      ...ids.map((id) => {
        const b = el("button", { className: id === st.id ? "on" : "", title: stage(id)?.main ?? "" }, id === "B30/15" ? "30/15" : id);
        if (id === next) b.append(el("span", { className: "next" }, "next"));
        b.onclick = () => {
          this.planPick[u] = id;
          this.renderPlan();
        };
        return b;
      }),
    );
    const start = el("button", { className: "primary" }, `Start ${st.id === "B30/15" ? "30/15" : st.id}`);
    start.onclick = () => this.begin(stageWorkout(st, this.ftp));
    const pick = el("div", { className: "plan-pick" }, el("div", { className: "meta" }, el("b", {}, `${st.id} · ${st.title}`), el("br"), st.main, el("br"), stageLine(st, this.ftp)), start);
    const history = el(
      "ul",
      { className: "plan-history" },
      ...rides.slice(1, 5).map((r) => el("li", {}, `${rideDay(r.summary.started_at_ms)} · ${r.stage.id} · `, el("span", { className: r.held === null ? "" : r.held ? "held" : "missed" }, verdictText(r)))),
    );
    return el("div", { className: "plan-unit" }, head, lastLine, chips, pick, history);
  }

  /** The verdict of a plan ride; a click corrects it (and a second click takes the correction back). */
  private verdictButton(r: PlanRide): HTMLButtonElement {
    const b = el("button", { className: `verdict ${r.held === null ? "unknown" : r.held ? "held" : "missed"}` }, verdictText(r));
    const v = r.verdict;
    const label = r.stage.id === "B30/15" ? "series" : "interval";
    b.title =
      (v
        ? v.blocks.map((x, i) => `${label} ${i + 1}: ${duration(x.ridden)} of ${duration(x.planned)}, ${x.avg === null ? "– W" : `${Math.round(x.avg)} W (target ${Math.round(x.target)})`}`).join("\n")
        : "This ride has no interval data") + "\nClick to correct the verdict";
    b.onclick = () => {
      const held = !(r.held ?? false);
      setOverride(r.summary.id, v && v.held === held ? null : held);
      r.held = held;
      r.overridden = !(v && v.held === held);
      this.renderPlan();
    };
    return b;
  }

  /** After a workout ended and its ride is stored: the plan's verdict on the done view. */
  private async afterEnd(name: string | undefined) {
    if (!stageOf(name ?? null)) return;
    await this.refreshPlan();
    const since = this.startedAt ? this.startedAt - 60_000 : Date.now() - 3 * 3600_000;
    const r = this.planRides.find((x) => x.summary.workout === name && x.summary.started_at_ms >= since);
    const line = $("trainer-done-plan");
    line.hidden = !r;
    if (!r) return;
    line.className = `plan-done ${r.held ? "held" : r.held === false ? "missed" : ""}`;
    line.textContent = `${r.stage.id}: ${verdictText(r)}`;
  }

  /** Watts one + or − changes: 10 on a free target, 5 on a workout's steps. */
  private get step() {
    return this.free ? 10 : 5;
  }

  /** One + (1) or − (−1): from the keyboard, the buttons or a controller. True when live. */
  adjust(dir: 1 | -1): boolean {
    if (this.phase !== "live") return false;
    this.bias(dir * this.step);
    return true;
  }

  /** Keyboard: + / − change the watts, S skips a step. True when handled. */
  key(k: string): boolean {
    if (this.phase !== "live") return false;
    if (k === "+" || k === "=" || k === "ArrowUp") this.adjust(1);
    else if (k === "-" || k === "ArrowDown") this.adjust(-1);
    else if (k === "s" || k === "S") api.skipWorkoutStep().catch(console.error);
    else return false;
    return true;
  }

  /** Start was clicked and the engine has not reported the workout yet. */
  private starting = false;

  private begin(w: Workout) {
    this.workout = w;
    this.startedAt = Date.now();
    $("trainer-done-plan").hidden = true;
    this.barKey = "";
    this.phase = "live";
    this.rampShown = false;
    this.starting = true;
    this.show("live");
    this.cb
      .start(w)
      .catch((e) => {
        console.error(e);
        this.showSetup();
      })
      .finally(() => (this.starting = false));
  }

  private beginFree(watts: number) {
    this.workout = null;
    this.free = true;
    this.lastTarget = watts;
    this.phase = "live";
    this.starting = true;
    this.show("live");
    this.cb
      .startFree(watts)
      .catch((e) => {
        console.error(e);
        this.showSetup();
      })
      .finally(() => (this.starting = false));
  }

  private finish() {
    if (this.phase !== "live") return;
    this.phase = "done";
    const name = this.workout?.name;
    if (this.free) this.cb.endFree().catch(console.error);
    else
      this.cb
        .end()
        .then(() => this.afterEnd(name))
        .catch(console.error);
  }

  private bias(delta: number) {
    if (this.free) {
      // Counted here at once, so quick presses add up before the engine reports back.
      this.lastTarget = Math.max(0, this.lastTarget + delta);
      api.setErgTarget(this.lastTarget).catch(console.error);
      return;
    }
    const current = this.lastBias;
    api.setWorkoutBias(current + delta).catch(console.error);
  }

  private lastBias = 0;

  private showSetup() {
    this.phase = "setup";
    this.workout = null;
    this.free = false;
    this.show("setup");
    this.renderSetup();
    this.refreshPlan();
  }

  private show(view: "setup" | "live" | "done") {
    $("trainer-setup").hidden = view !== "setup";
    $("trainer-live").hidden = view !== "live";
    $("trainer-live").classList.toggle("free", this.free);
    $("trainer-minus").textContent = `− ${this.step} W`;
    $("trainer-plus").textContent = `+ ${this.step} W`;
    $("trainer-done").hidden = view !== "done";
  }

  private renderSetup() {
    $<HTMLInputElement>("trainer-ftp").value = String(this.ftp);
    for (const id of ["trainer-watts", "trainer-free-watts"]) {
      const watts = $<HTMLInputElement>(id);
      if (!watts.value) watts.value = String(Math.round((0.7 * this.ftp) / 5) * 5);
    }
    const saved = loadWorkouts();
    const card = (w: Workout, index: number) => {
      const start = el("button", { className: "primary", textContent: "Start" });
      start.onclick = (e) => {
        e.stopPropagation();
        this.begin(w);
      };
      const c = el("div", { className: "route-card" }, el("b", {}, w.name), start, el("span", { className: "meta" }, `${describe(w)}${index < 0 ? " · preset at FTP" : ""}`));
      c.onclick = () => this.cb.edit(w, index);
      return c;
    };
    this.renderPlan();
    $("trainer-workouts").replaceChildren(...saved.map((w, i) => card(w, i)), ...PRESETS.map((p) => card(fromPreset(p, this.ftp), -1)));
  }

  /** Feeds the latest engine state; drives the live and done views. */
  update(snap: EngineSnapshot) {
    this.renderDevices(snap);
    const w = snap.session.workout;
    if (this.phase === "done") {
      if (!$("trainer-done").hidden) return;
      this.renderDone(snap);
      return;
    }
    if (!w && this.phase === "setup" && snap.session.mode === "erg" && !this.starting) {
      // A free session running already (started in the other window).
      this.free = true;
      this.phase = "live";
      this.show("live");
    }
    if (this.free) {
      this.updateFree(snap);
      return;
    }
    if (!w) {
      if (this.phase === "live" && !this.starting) this.showSetup(); // ended elsewhere
      return;
    }
    if (this.phase !== "live") {
      // A workout started from the editor or before this screen opened.
      this.phase = "live";
      if (this.workout?.name !== w.name) this.workout = null;
      this.show("live");
    }
    if (w.done) {
      this.phase = "done";
      this.renderDone(snap);
      this.cb
        .end()
        .then(() => this.afterEnd(w.name))
        .catch(console.error);
      return;
    }
    const s = snap.session;
    this.lastBias = w.bias_w;
    const target = w.step_watts + w.bias_w;
    $("trainer-target").textContent = `${Math.round(target)}`;
    $("trainer-bias").textContent = w.bias_w ? `W · ${w.bias_w > 0 ? "+" : ""}${w.bias_w} W` : "W";
    const power = $("trainer-power");
    power.textContent = num(s.power_w);
    power.className = s.power_w === null ? "" : Math.abs(s.power_w - target) <= Math.max(10, target * 0.08) ? "on" : "off";
    $("trainer-cadence").textContent = num(s.cadence_rpm);
    $("trainer-hr").textContent = num(s.heart_rate_bpm);
    $("trainer-step-left").textContent = duration(Math.max(0, w.step_seconds - w.step_elapsed_s));
    $("trainer-step").textContent = `interval ${w.step + 1} / ${w.steps} · ${Math.round(w.step_watts)} W`;
    $("trainer-next").textContent = w.next_watts === null ? "last interval" : `next ${Math.round(w.next_watts)} W`;
    $("trainer-total").textContent = `${duration(Math.max(0, w.total_seconds - w.elapsed_s))} left of ${duration(w.total_seconds)}`;
    $("trainer-paused").hidden = !w.paused;
    $("trainer-elapsed").textContent = elapsedLine(s);
    const bar = $<HTMLCanvasElement>("trainer-bar");
    const key = `${bar.clientWidth}:${w.elapsed_s.toFixed(0)}:${w.name}`;
    if (key !== this.barKey) {
      this.barKey = key;
      const workout = this.workout ?? this.rebuild(snap);
      if (workout) drawWorkout(bar, workout, w.elapsed_s);
    }
  }

  /** The live view of a free session: the target and the rider, no clock. */
  private updateFree(snap: EngineSnapshot) {
    const s = snap.session;
    if (s.mode !== "erg" && !this.starting) {
      this.showSetup(); // ended elsewhere
      return;
    }
    const target = s.erg_target_w;
    this.lastTarget = target;
    $("trainer-target").textContent = `${Math.round(target)}`;
    $("trainer-bias").textContent = "W · free";
    const power = $("trainer-power");
    power.textContent = num(s.power_w);
    power.className = s.power_w === null ? "" : Math.abs(s.power_w - target) <= Math.max(10, target * 0.08) ? "on" : "off";
    $("trainer-cadence").textContent = num(s.cadence_rpm);
    $("trainer-hr").textContent = num(s.heart_rate_bpm);
    $("trainer-elapsed").textContent = elapsedLine(s);
  }

  /** A workout started elsewhere: the bar needs its steps, which the snapshot does not carry; the one last started, else a saved one, by name. */
  private rebuild(snap: EngineSnapshot): Workout | null {
    const name = snap.session.workout?.name;
    const last = currentWorkout();
    const found = (last?.name === name ? last : undefined) ??
      loadWorkouts().find((w) => w.name === name) ?? PRESETS.filter((p) => p.name === name).map((p) => fromPreset(p, this.ftp))[0];
    if (found) this.workout = found;
    return found ?? null;
  }

  private renderDone(snap: EngineSnapshot) {
    const s = snap.session;
    const st = s.stats;
    this.show("done");
    const w = snap.session.workout;
    $("trainer-done-title").textContent = w ? `${w.name}: ${w.done ? "complete!" : "ended"}` : this.free ? "Free ERG ended" : "Workout ended";
    const item = (label: string, value: string) => [el("span", {}, label), el("b", {}, value)];
    $("trainer-done-stats").replaceChildren(
      ...item("Time", duration(s.elapsed_s)),
      ...item("Average power", st.avg_power_w === null ? "–" : `${num(st.avg_power_w)} W`),
      ...item("Normalized power", st.normalized_power_w === null ? "–" : `${num(st.normalized_power_w)} W`),
      ...item("Average heart rate", st.avg_heart_rate_bpm === null ? "–" : `${num(st.avg_heart_rate_bpm)} bpm`),
      ...item("Average cadence", st.avg_cadence_rpm === null ? "–" : `${num(st.avg_cadence_rpm)} rpm`),
      ...item("Energy", `${Math.round(st.energy_kj)} kJ`),
    );
    if (s.ramp_result && !this.rampShown) {
      this.rampShown = true;
      const out = rampOutcome(s.ramp_result);
      if (s.ramp_result.ftp_w >= 50) this.ftp = s.ramp_result.ftp_w;
      $("trainer-done-title").textContent = out.title;
      $("trainer-done-stats").prepend(...out.rows.flatMap(([k, v]) => item(k, v)));
    }
  }

  /** A ramp result is saved and shown once per test. */
  private rampShown = false;

  private devicesKey = "";

  private renderDevices(snap: EngineSnapshot) {
    const parts = snap.devices
      .filter((d) => d.kind !== "controller")
      .map((d) => {
        const label = d.kind === "trainer" ? "Trainer" : "Heart rate";
        const st = d.state.state;
        return st === "connected" ? `${label}: ${d.name ?? d.id}` : st === "disconnected" ? `${label}: none` : `${label}: ${st}`;
      });
    const key = parts.join("|");
    if (key === this.devicesKey) return;
    this.devicesKey = key;
    const trainer = snap.devices.find((d) => d.kind === "trainer");
    const ok = trainer?.state.state === "connected";
    $("trainer-devices").replaceChildren(el("span", { className: ok ? "tone-ok" : "tone-bad" }, parts.join(" · ")), ok ? "" : el("span", { className: "hint" }, " — connect the trainer under Devices"));
  }

  /** This screen lives in the small always-on-top window (its button then goes back to the normal one). */
  setCompactUi(on: boolean) {
    this.compact = on;
    $("screen-trainer").classList.toggle("compact", on);
    document.body.classList.toggle("compact", on);
    $("trainer-compact").textContent = on ? "Normal window" : "Small window";
  }
}
