// The app's screens: start, main menu, rider, settings, the ride with its HUD
// and minimap, pause and finish. The 3D world runs behind all of them.
import { api, insideTauri } from "./api";
import { applyStoredDrivetrain, latest, renderDebug, scan, showError, wireDebug } from "./debug";
import { $, el } from "./dom";
import { duration, isTypingTarget, num, shiftForKey } from "./format";
import { drawWorkout, Hud } from "./hud";
import { loadPlans, MapScreen, type RoadSpot, type SavedPlan } from "./map";
import { Minimap, type NetworkView } from "./minimap";
import { maneuverIcon, shortDistance } from "./nav";
import { RidesScreen } from "./rides";
import { TrainerScreen } from "./trainer";
import { ACCENTS, AVATARS, BIKES, JERSEYS, loadProfile, type Profile, saveProfile } from "./profile";
import { Router, type PlannedPath } from "./routing";
import type { EngineSnapshot, Junction, Navigation, Route, RouteInfo, Workout } from "./types";
import { loadNetwork, NetworkIndex, type RoadNetwork } from "./world/network";
import { Frame, prefetchUrls, prefetchWorld, worldDownloadEstimate, worldUrls } from "./world/streaming";
import { describe, fromPreset, loadFtp, loadWorkouts, PRESETS, rampOutcome, rememberCurrentWorkout, saveFtp, saveWorkouts, validStep } from "./workouts";
import { loadNetworkWorld, loadWorld, type NetworkWorldData, type WorldData } from "./world/terrain";
import { World } from "./world/world";
import { type Action, loadMapping, mappingRows } from "./controls";
import { MenuMusic, musicVolume } from "./music";
import { type Quality, quality, setQuality } from "./graphics";
import { buildDeviceTiles, profileSvg, renderDeviceTiles, renderWeek } from "./menu";
import { wireUpdate } from "./update";

type Screen = "start" | "menu" | "rider" | "settings" | "workout" | "map" | "rides" | "trainer" | "ride" | "pause" | "finish";

let screen: Screen = "start";
/**
 * Where each sub-screen was opened from, for its Back (and Esc): one entry per screen. A single
 * "came from" for all of them trapped the trainer: Devices opened from it set it to "trainer",
 * Back from Devices returned there, and the trainer's own Back then went to itself.
 */
const openedFrom: Partial<Record<Screen, Screen>> = {};
const SUB_SCREENS = new Set<Screen>(["settings", "rider", "workout", "map", "rides"]);

/** The screen Back leads to from `s`: where it was opened from; the menu for the others (the trainer). */
function backTarget(s: Screen): Screen {
  return openedFrom[s] ?? "menu";
}
let world: World | null = null;
let hud: Hud | null = null;
let minimap: Minimap | null = null;
let route: Route | null = null;
let routes: RouteInfo[] = [];
let selectedRoute = "";
let profile: Profile = loadProfile();
/** The rider screen edits a draft; Save makes it the profile, Back throws it away. */
let draft: Profile = { ...profile };
let finishShown = false;
let workouts: Workout[] = loadWorkouts();
let ftp = loadFtp();
/** The workout open in the editor and its index in the saved list (-1 = new). */
let editing: Workout = { name: "", steps: [] };
let editingIndex = -1;
let activeWorkout: Workout | null = null;
/** The island: road network and streamed world, loaded when first needed. */
const NETWORK_WORLD = "mallorca";
let network: RoadNetwork | null = null;
let networkIndex: NetworkIndex | null = null;
let networkWorld: NetworkWorldData | null = null;
let routeVersion = -1;
let lastJunctionKey = "";
/** A ride is under way (shown at least once) and not yet stored. */
let rideOpen = false;
const ridesScreen = new RidesScreen();
/** This page is the trainer's small window: no world, no scan, the trainer screen only. */
const compactWindow = api.isCompactWindow();
/** Music on the menus (music.ts), not while riding and not in the small window. */
const music = new MenuMusic();
const MUSIC_SCREENS = new Set<Screen>(["start", "menu", "rider", "settings", "workout", "map", "rides"]);

const trainerScreen = new TrainerScreen({
  start: (w) => startTrainerWorkout(w),
  end: async () => {
    await storeRide();
    await endWorkout();
  },
  startFree: (watts) => startFreeErg(watts),
  endFree: async () => {
    await storeRide();
    await api.setMode("sim");
  },
  edit: (w, index) => openWorkout(w, index),
  settings: () => show("settings"),
  compact: (on) => (on ? api.openCompactWindow() : api.closeCompactWindow()),
});

/** ERG at a fixed target with no workout: the trainer holds the watts until End. */
async function startFreeErg(watts: number) {
  await storeRide();
  await endWorkout();
  if (selectedRoute !== "flat") {
    await api.setRoute("flat");
    selectedRoute = "flat";
    fillRouteList();
  }
  await api.resetRide();
  await api.setMode("erg");
  await api.setErgTarget(watts);
  finishShown = false;
  rideOpen = true;
}

/** An ERG workout on the flat road with no world built: the trainer screen shows the numbers. */
async function startTrainerWorkout(w: Workout) {
  await storeRide();
  await endWorkout();
  if (selectedRoute !== "flat") {
    await api.setRoute("flat");
    selectedRoute = "flat";
    fillRouteList();
  }
  await api.resetRide();
  rememberCurrentWorkout(w);
  await api.startWorkout(w);
  activeWorkout = w;
  finishShown = false;
  rideOpen = true;
}

// --- screens -----------------------------------------------------------------

function show(next: Screen) {
  if (SUB_SCREENS.has(next) && next !== screen) openedFrom[next] = screen === "pause" || screen === "trainer" ? screen : "menu";
  if (next === "rider") draft = { ...profile };
  screen = next;
  // Riding gives the desktop no input: keep its screensaver and lock away meanwhile.
  api.keepAwake(next === "ride" || next === "pause" || next === "finish" || next === "trainer").catch(console.error);
  // Settings opened from a paused ride or the trainer stay quiet.
  music.setPlaying(!compactWindow && MUSIC_SCREENS.has(next) && (next !== "settings" || backTarget("settings") === "menu"));
  for (const s of ["start", "menu", "rider", "settings", "workout", "map", "rides", "trainer", "pause", "finish"]) $(`screen-${s}`).hidden = s !== next;
  if (next === "map") mapScreen.scheduleDraw();
  if (next === "rides") ridesScreen.open().catch(showError);
  if (next === "trainer") {
    // Trainer mode runs without the 3D world: nothing renders behind the numbers.
    world?.dispose();
    world = null;
    hud = null;
    minimap = null;
    $("world").hidden = true;
    trainerScreen.open();
  } else if (next === "menu" && !world) {
    $("world").hidden = false;
    buildWorld().catch(showError);
  }
  if (next === "pause") $("pause-end-workout").hidden = !activeWorkout;
  if (next === "menu") {
    fillWorkoutList();
    fillMenuDashboard();
  }
  $("hud").hidden = !(next === "ride" || next === "pause" || next === "finish");
  if (next === "rider") fillRiderScreen();
  world?.setCamera(next === "ride" || next === "pause" || next === "finish" ? (startupCamera ?? remembered(CAMERA_KEY) ?? "chase") : "orbit");
  // A menu opened from the keyboard (Esc) can be worked from it straight away.
  if (MENU_SCREENS.has(next)) requestAnimationFrame(() => menuTargets()[0]?.focus({ preventScroll: true }));
}

function back() {
  if (screen === "rider") {
    draft = { ...profile };
    applyProfile(profile);
  }
  show(backTarget(screen));
}

// --- rider profile -------------------------------------------------------------

/** Shows a profile everywhere: badges and the 3D rider. Does not store it. */
function applyProfile(p: Profile) {
  for (const id of ["menu-avatar", "hud-avatar"]) $(id).textContent = p.avatar;
  for (const id of ["menu-name", "hud-name"]) $(id).textContent = p.name || "Rider";
  world?.setRider(p.jersey, p.accent, p.bike);
  api.setRiderMass(p.weightKg).catch(console.error);
}

function draftChanged(): boolean {
  return (Object.keys(profile) as (keyof Profile)[]).some((k) => profile[k] !== draft[k]);
}

function previewDraft() {
  applyProfile(draft);
  $<HTMLButtonElement>("rider-save").disabled = !draftChanged();
}

function saveDraft() {
  profile = { ...draft, name: draft.name.trim() || "Rider" };
  saveProfile(profile);
  applyProfile(profile);
  $<HTMLButtonElement>("rider-save").disabled = true;
  back();
}

function choices(id: string, options: string[], current: string, pick: (v: string) => void, swatch: boolean) {
  const box = $(id);
  box.replaceChildren(
    ...options.map((v) => {
      const b = el("button", { className: v === current ? "on" : "", title: v });
      if (swatch) b.style.background = v;
      else b.textContent = v;
      b.onclick = () => {
        pick(v);
        previewDraft();
        fillRiderScreen();
      };
      return b;
    }),
  );
}

function fillRiderScreen() {
  const name = $<HTMLInputElement>("rider-name");
  if (document.activeElement !== name) name.value = draft.name;
  const weight = $<HTMLInputElement>("rider-weight");
  if (document.activeElement !== weight) weight.value = String(draft.weightKg);
  choices("rider-avatars", AVATARS, draft.avatar, (v) => (draft.avatar = v), false);
  choices("rider-jerseys", JERSEYS, draft.jersey, (v) => (draft.jersey = v), true);
  choices("rider-accents", ACCENTS, draft.accent, (v) => (draft.accent = v), true);
  choices("rider-bikes", BIKES, draft.bike, (v) => (draft.bike = v), true);
  $<HTMLButtonElement>("rider-save").disabled = !draftChanged();
}

// --- workouts ------------------------------------------------------------------

function fillWorkoutList() {
  const card = (w: Workout, onEdit: () => void, saved: boolean) => {
    const c = el(
      "div",
      { className: "route-card", tabIndex: 0 },
      el("b", {}, w.name),
      el("button", { className: "primary", textContent: saved ? "Edit" : "Open" }),
      el("span", { className: "meta" }, describe(w)),
    );
    c.onclick = onEdit;
    return c;
  };
  $("workout-list").replaceChildren(
    ...workouts.map((w, i) => card(w, () => openWorkout(w, i), true)),
    ...PRESETS.map((p) => card(fromPreset(p, ftp), () => openWorkout(fromPreset(p, ftp), -1), false)),
  );
}

/** The menu's rider numbers, chosen route, device tiles and the last seven days. */
function fillMenuDashboard() {
  const kg = profile.weightKg;
  $("menu-rider-stats").textContent = `FTP ${ftp} W · ${kg} kg · ${(ftp / kg).toFixed(1)} W/kg`;
  $("menu-ride-route").textContent = selectedRoute === NETWORK_WORLD ? "Mallorca, free ride" : (routes.find((r) => r.id === selectedRoute)?.name ?? "");
  if (latest) renderDeviceTiles(latest);
  api
    .rides()
    .then((rides) => renderWeek($("menu-week"), rides))
    .catch(console.error);
}

function openWorkout(w: Workout, index: number) {
  editing = { name: w.name, steps: w.steps.map((s) => ({ ...s })), ramp: w.ramp };
  editingIndex = index;
  show("workout");
  fillWorkoutEditor();
}

function fillWorkoutEditor() {
  $<HTMLInputElement>("workout-name").value = editing.name;
  $<HTMLInputElement>("workout-ftp").value = String(ftp);
  const preset = $<HTMLSelectElement>("workout-preset");
  preset.replaceChildren(el("option", { value: "", textContent: "Load a preset…" }), ...PRESETS.map((p, i) => el("option", { value: String(i), textContent: p.name })));
  const routeSel = $<HTMLSelectElement>("workout-route");
  const current = routeSel.value || "flat";
  routeSel.replaceChildren(...routes.map((r) => el("option", { value: r.id, textContent: r.name })));
  routeSel.value = routes.some((r) => r.id === current) ? current : routes[0]?.id ?? "";
  $("workout-delete").hidden = editingIndex < 0;
  $("workout-steps").replaceChildren(
    ...editing.steps.map((step, i) => {
      const numberInput = (min: string, max: string, stepSize: string, value: number) => {
        const input = document.createElement("input");
        input.type = "number";
        input.min = min;
        input.max = max;
        input.step = stepSize;
        input.value = String(value);
        return input;
      };
      const watts = numberInput("0", "1500", "5", step.watts);
      const minutes = numberInput("0.5", "180", "0.5", step.seconds / 60);
      watts.addEventListener("input", () => {
        step.watts = Number(watts.value);
        refreshWorkoutSummary();
      });
      minutes.addEventListener("input", () => {
        step.seconds = Number(minutes.value) * 60;
        refreshWorkoutSummary();
      });
      const remove = el("button", { className: "small", textContent: "×" });
      remove.onclick = () => {
        editing.steps.splice(i, 1);
        fillWorkoutEditor();
      };
      const row = el("div", { className: "step-row" });
      const wattsField = el("label", { className: "row" });
      wattsField.append(watts, el("span", {}, "W"));
      const minutesField = el("label", { className: "row" });
      minutesField.append(minutes, el("span", {}, "min"));
      row.append(el("span", {}, String(i + 1)), wattsField, minutesField, remove);
      return row;
    }),
  );
  refreshWorkoutSummary();
}

function refreshWorkoutSummary() {
  const ok = editing.steps.length > 0 && editing.steps.every(validStep);
  $("workout-summary").textContent = ok ? describe(editing) : editing.steps.length ? "every step needs watts and a duration" : "add a step or load a preset";
  $<HTMLButtonElement>("workout-start").disabled = !ok;
  $<HTMLButtonElement>("workout-save").disabled = !ok;
  if (ok) drawWorkout($("workout-preview") as HTMLCanvasElement, editing, 0);
}

function saveWorkout() {
  const w: Workout = { name: editing.name.trim() || "Workout", steps: editing.steps.map((s) => ({ ...s })), ramp: editing.ramp };
  if (editingIndex >= 0) workouts[editingIndex] = w;
  else {
    workouts.push(w);
    editingIndex = workouts.length - 1;
  }
  saveWorkouts(workouts);
  fillWorkoutList();
  show(backTarget("workout"));
}

async function startWorkout() {
  const w: Workout = { name: editing.name.trim() || "Workout", steps: editing.steps.map((s) => ({ ...s })), ramp: editing.ramp };
  const routeId = $<HTMLSelectElement>("workout-route").value || selectedRoute;
  await startRide(routeId);
  await api.startWorkout(w);
  activeWorkout = w;
  hud?.setWorkout(w);
}

async function endWorkout() {
  if (!activeWorkout) return;
  activeWorkout = null;
  hud?.setWorkout(null);
  await api.stopWorkout();
}

// --- the island map --------------------------------------------------------------

/** The last route ridden and camera used, restored on the next start. */
const ROUTE_KEY = "wattsup.route";
const CAMERA_KEY = "wattsup.camera";
/** A camera from the command line (for looking at a spot) beats the remembered one. */
let startupCamera: string | null = null;

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage may be unavailable
  }
}

function remembered(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The planned ride about to start: the HUD shows its whole profile, not a window. */
let plannedRide = false;
/** The plan being ridden, to route back to its destination after a wrong turn. */
let plannedPath: PlannedPath | null = null;
let plannedName = "";
let router: Router | null = null;
/** The plan's routing preferences (edge weights), so a re-route keeps to them. */
let plannedWeights: Float64Array | null = null;
/** The leg end a re-plan was last tried from: a second failure there ends the plan. */
let rerouteKey = "";
let rerouting = false;

/**
 * The rider left the plan: route from the end of their current leg back to the
 * destination and hand it to the engine. False when there is no way (or the
 * same spot failed before), which ends the plan.
 */
function reroute(nav: Navigation): boolean {
  const dest = plannedPath?.legs[plannedPath.legs.length - 1];
  const from = nav.leg_end;
  if (!dest || !from || !network) return false;
  const key = `${from.edge}:${from.index}`;
  if (key === rerouteKey) return false;
  rerouteKey = key;
  router ??= new Router(network);
  router.setWeights(plannedWeights);
  const to = { edge: dest.edge, i: network.edges[dest.edge].start + dest.to };
  const path = router.route({ edge: from.edge, i: from.index }, to);
  if (!path) return false;
  rerouting = true;
  api
    .replanRide(NETWORK_WORLD, plannedName, path.legs)
    .then(() => {
      plannedPath = path;
      hud?.notice(`Re-routed · ${shortDistance(path.length_m)} to ${plannedName}`);
    })
    .catch((e) => console.warn(`re-route failed: ${e}`))
    .finally(() => (rerouting = false));
  return true;
}

const mapScreen = new MapScreen({
  freeRide: (at, forward) => startNetworkRide(at, forward).catch(showError),
  plannedRide: (path, name, start, weights) => {
    plannedWeights = weights;
    startPlannedRide(path, name, start).catch(showError);
  },
});
mapScreen.onPlansChanged = () => fillRouteList();

async function ensureNetwork(): Promise<boolean> {
  if (network && networkWorld) return true;
  try {
    const [net, data] = await Promise.all([loadNetwork(NETWORK_WORLD), loadNetworkWorld(NETWORK_WORLD)]);
    if (!net) return false;
    network = net;
    networkIndex = new NetworkIndex(net);
    networkWorld = data;
    return true;
  } catch (e) {
    showError(`island not available: ${e}`);
    return false;
  }
}

async function openMap(plan?: SavedPlan) {
  $("loading-text").textContent = "Loading the island…";
  $("loading").hidden = false;
  const ok = await ensureNetwork();
  $("loading").hidden = true;
  if (!ok) return;
  $("map-title").textContent = networkWorld!.name;
  mapScreen.open(network!, networkIndex!, networkWorld!);
  if (!downloading) {
    const est = worldDownloadEstimate(network!, networkWorld!);
    $("map-download-text").textContent = `Terrain streams in as you ride and is kept on disk. The whole region is about ${Math.round(est.bytes / 1e6)} MB (${est.files} files).`;
  }
  show("map");
  if (plan) mapScreen.load(plan);
}

let downloading: { cancelled: boolean } | null = null;

/** Fetches the whole region's terrain into the disk cache, with progress on the map screen; a second click cancels. */
async function downloadTerrain() {
  if (!network || !networkWorld) return;
  const button = $<HTMLButtonElement>("map-download");
  const bar = $<HTMLProgressElement>("map-download-bar");
  const text = $("map-download-text");
  if (downloading) {
    downloading.cancelled = true;
    return;
  }
  downloading = { cancelled: false };
  button.textContent = "Cancel";
  bar.hidden = false;
  bar.value = 0;
  const mb = (b: number) => (b / 1e6).toFixed(0);
  const failed = await prefetchWorld(network, networkWorld, (done, total, bytes) => {
    bar.value = done / total;
    text.textContent = `Downloading terrain: ${done} of ${total} files, ${mb(bytes)} MB so far.`;
  }, downloading);
  const cancelled = downloading.cancelled;
  downloading = null;
  button.textContent = "Download all terrain";
  bar.hidden = true;
  text.textContent = cancelled ? "Download stopped. Click again to continue; what is already here stays." : failed ? `Done, but ${failed} files could not be fetched. Click again to retry them.` : "All terrain is on disk. Rides in this region work offline now.";
}

/**
 * Rides never wait on the internet: at startup every terrain file of the island that is not
 * on disk yet is fetched in the background (the menu shows it), so all rides run from disk.
 */
async function ensureTerrain() {
  if (compactWindow || !(await ensureNetwork())) return;
  const missing = await api.cacheMissing(worldUrls(network!, networkWorld!));
  const note = $("menu-terrain");
  if (!missing.length) {
    note.textContent = "All terrain on disk";
    return;
  }
  note.hidden = false;
  const failed = await prefetchUrls(missing, (done, total) => (note.textContent = `Downloading terrain: ${done} of ${total}`), { cancelled: false });
  note.textContent = failed ? `Terrain: ${failed} files could not be fetched (retried next start)` : "All terrain on disk";
}

/** Keeps the ride on disk if it was one: 500 m and a minute of moving at least. Called before a ride is over or replaced. */
async function storeRide() {
  if (!rideOpen) return;
  rideOpen = false;
  const s = latest?.session.stats;
  if (!s || s.distance_m < 500 || s.moving_s < 60) {
    await api.closeRide();
    return;
  }
  await api.saveRide();
}

/** A free ride from a road point, toward the edge's end if `forward`. */
async function startNetworkRide(at: RoadSpot, forward: boolean) {
  await storeRide();
  await endWorkout();
  plannedRide = false;
  await api.startOnNetwork(NETWORK_WORLD, at.x, at.z, forward);
  await beginNetworkRide(at);
}

/** A ride along a route planned on the map. */
async function startPlannedRide(path: PlannedPath, name: string, start: RoadSpot) {
  await storeRide();
  await endWorkout();
  plannedRide = true;
  plannedPath = path;
  plannedName = name;
  rerouteKey = "";
  await api.startPlannedRide(NETWORK_WORLD, name, path.legs);
  await beginNetworkRide(start);
}

async function beginNetworkRide(at: { x: number; z: number }) {
  selectedRoute = NETWORK_WORLD;
  await buildWorld();
  // The tiles around the start stream in; hold the loading screen until the ground is there.
  if (world?.tiles) {
    $("loading-text").textContent = "Loading the terrain around you…";
    $("loading").hidden = false;
    world.update(latest ?? (await api.snapshot()));
    // Wait for the ground under the route's first point: that is where the rider stands.
    const start = (await api.route())?.points[0];
    const tiles = world.tiles;
    const ticker = setInterval(() => {
      $("loading-text").textContent = tiles.pending ? `Loading the terrain around you… ${tiles.pending} tile${tiles.pending === 1 ? "" : "s"} to go` : "Loading the terrain around you…";
    }, 300);
    // All the ground within reach, not just the tile underfoot: nothing pops in once riding.
    tiles.fast = true;
    await tiles.whenReady(start?.x ?? at.x, start?.z ?? at.z, 30000);
    await tiles.whenSettled(20000);
    tiles.fast = false;
    clearInterval(ticker);
    $("loading").hidden = true;
  }
  await api.resetRide();
  finishShown = false;
  rideOpen = true;
  show("ride");
}

function renderJunction(j: Junction | null, distance: number) {
  const box = $("hud-junction");
  box.hidden = !j;
  if (!j) {
    lastJunctionKey = "";
    return;
  }
  $("hud-junction-dist").textContent = `Junction in ${Math.max(0, Math.round(j.at_m - distance))} m`;
  const key = `${j.node}:${j.options.map((o) => `${o.edge}${o.chosen ? "*" : ""}`).join(",")}`;
  if (key === lastJunctionKey) return;
  lastJunctionKey = key;
  $("hud-junction-options").replaceChildren(
    ...j.options.map((o) => {
      const b = el("button", { className: o.chosen ? "on" : "" });
      const arrow = el("span", { className: "arrow" });
      arrow.innerHTML = maneuverIcon(o.turn);
      b.append(arrow, el("span", { className: "road" }, o.ref ?? (o.to.length ? o.turn.replace("_", " ") : "side road")), el("span", { className: "to" }, o.to.join(" · ")));
      b.onclick = () => api.chooseTurn(o.edge).catch(showError);
      return b;
    }),
  );
}

/** Left or right arrow: the option next to the chosen one in that direction. */
function turnKey(dir: -1 | 1) {
  const j = latest?.junction;
  if (!j) return;
  const current = j.options.findIndex((o) => o.chosen);
  const next = j.options[Math.min(j.options.length - 1, Math.max(0, current + dir))];
  if (next && !next.chosen) api.chooseTurn(next.edge).catch(showError);
}

// --- routes and the world -----------------------------------------------------

function fillRouteList() {
  const tag = (text: string, kind = "") => el("span", { className: `tag ${kind}` }, text);
  const island = el(
    "div",
    { className: "route-card", tabIndex: 0 },
    el("b", {}, "Mallorca · Serra de Tramuntana"),
    el("button", { className: "primary", textContent: "Map" }),
    el("span", { className: "meta" }, tag("Open world", "world"), "plan a route or ride free on every road of the range"),
  );
  island.onclick = () => openMap().catch(showError);
  const plans = loadPlans()
    .filter((p) => p.world === NETWORK_WORLD)
    .map((p) => {
      const card = el("div", { className: "route-card", tabIndex: 0 }, el("b", {}, p.name), el("button", { className: "primary", textContent: "Map" }), el("span", { className: "meta" }, tag("Planned"), `${(p.length_m / 1000).toFixed(1)} km`));
      card.onclick = () => openMap(p).catch(showError);
      return card;
    });
  $("route-list").replaceChildren(
    island,
    ...plans,
    ...routes.map((r) => {
      const km = (r.length_m / 1000).toFixed(1);
      // What kind of ride it is, at a glance: loops never end (the pick for a long session).
      const kind = r.flight ? tag("Plane", "plane") : r.closed ? tag("Loop · no end", "loop") : tag(r.climb_m > 300 ? "Climb" : "A → B", "climb");
      const card = el(
        "div",
        { className: `route-card with-profile${r.id === selectedRoute ? " selected" : ""}`, tabIndex: 0 },
        el("b", {}, r.name),
        profileSvg(r.profile ?? []),
        el("button", { className: "primary", textContent: r.flight ? "Fly" : "Ride" }),
        el("span", { className: "meta" }, kind, r.world && !r.flight ? tag("Real terrain") : "", `${km} km · ${Math.round(r.climb_m)} m up`),
      );
      card.onclick = () => startRide(r.id).catch(showError);
      return card;
    }),
  );
}

/** Builds the 3D world for the engine's current route. */
async function buildWorld() {
  const loading = $("loading");
  loading.hidden = false;
  route = await api.route();
  if (!route) {
    loading.hidden = true;
    return;
  }
  $("loading-text").textContent = `Building ${route.name}…`;
  await new Promise((r) => setTimeout(r, 50));
  let terrain: WorldData | undefined;
  let networkView: NetworkView | undefined;
  $("attribution").textContent = "";
  if (route.world === NETWORK_WORLD) {
    if (!(await ensureNetwork())) return;
    $("attribution").textContent = networkWorld!.attribution;
    networkView = { data: networkWorld!, index: networkIndex! };
  } else if (route.world) {
    try {
      terrain = await loadWorld(route.world);
      $("attribution").textContent = terrain.attribution;
    } catch (e) {
      showError(`terrain for ${route.world} not loaded (${e}); riding a procedural world`);
    }
  }
  world?.dispose();
  world = new World($<HTMLCanvasElement>("world"), route, terrain, networkView ? { data: networkView.data, net: network! } : undefined);
  world.onFrame = () => hud?.frame();
  hud = new Hud(world.sampler, !!networkView && !plannedRide);
  minimap = new Minimap($<HTMLCanvasElement>("minimap"), route, terrain, networkView);
  routeVersion = latest?.route_version ?? -1;
  hud.setWorkout(activeWorkout);
  applyProfile(screen === "rider" ? draft : profile);
  show(screen);
  loading.hidden = true;
}

async function startRide(id: string) {
  await storeRide();
  await endWorkout();
  plannedRide = false;
  if (id !== selectedRoute || !world) {
    await api.setRoute(id);
    selectedRoute = id;
    remember(ROUTE_KEY, id);
    fillRouteList();
    await buildWorld();
  }
  // Building the world takes seconds and the trainer keeps going: the ride starts now.
  await api.resetRide();
  finishShown = false;
  rideOpen = true;
  show("ride");
}

/** Buttons that shift harder / easier, which on the Trainer screen add / take watts. */
const ERG_UP = new Set(["shift_up_right", "shift_down_right", "paddle_right", "plus"]);
const ERG_DOWN = new Set(["shift_up_left", "shift_down_left", "paddle_left", "minus"]);

/** Controller button actions (see controls.ts), and the last press handled. */
let buttonMap: Record<string, Action> = loadMapping();
let lastButtonSeq = -1;

/** Acts on the presses this window has not handled yet. */
function handleButtons(snap: EngineSnapshot) {
  const presses = snap.buttons ?? [];
  const newest = presses.length ? presses[presses.length - 1].seq : 0;
  // The first snapshot: what happened before this window was there is not ours to replay.
  if (lastButtonSeq < 0) {
    lastButtonSeq = newest;
    return;
  }
  for (const p of presses) {
    if (p.seq <= lastButtonSeq) continue;
    lastButtonSeq = p.seq;
    const last = document.getElementById("controls-last");
    if (last) last.textContent = p.button;
    if (screen === "trainer") {
      // ERG ignores gears: the shift buttons (and buttons set to shift) change the watts.
      const action = buttonMap[p.button];
      if (ERG_UP.has(p.button) || action === "shift_up") trainerScreen.adjust(1);
      else if (ERG_DOWN.has(p.button) || action === "shift_down") trainerScreen.adjust(-1);
      continue;
    }
    if (screen !== "ride") continue;
    switch (buttonMap[p.button] ?? "none") {
      case "shift_up":
        api.shift("up");
        break;
      case "shift_down":
        api.shift("down");
        break;
      case "turn_left":
        turnKey(-1);
        break;
      case "turn_right":
        turnKey(1);
        break;
      case "u_turn":
        uTurn();
        break;
      case "auto_shift":
        api.setAutoShift(!(latest?.session.auto_shift ?? false)).catch(showError);
        break;
      case "camera":
        if (world) remember(CAMERA_KEY, world.cycleCamera());
        break;
    }
  }
}

/** Turns the rider round (U, the HUD button, a controller button) and says what happened. */
function uTurn() {
  api
    .turnAround()
    .then((ok) => {
      if (!ok) hud?.notice("Nothing behind to turn onto yet", 4);
      else if (!latest?.navigation) hud?.notice(route?.closed ? "Turned round · lapping the other way" : "Turned round · back to the start", 5);
      else hud?.notice("Turned round", 4);
    })
    .catch(showError);
}

function onSnapshot(snap: EngineSnapshot) {
  renderDebug(snap);
  if (screen === "menu") renderDeviceTiles(snap);
  handleButtons(snap);
  world?.update(snap);
  if (world && snap.route_version !== routeVersion && routeVersion >= 0) {
    // The navigator extended or re-planned the road ahead.
    routeVersion = snap.route_version;
    api
      .route()
      .then((r) => {
        if (r && world) {
          route = r;
          world.setRoute(r);
          hud?.setSampler(world.sampler);
          minimap?.setRoute(r);
        }
      })
      .catch(showError);
  }
  if (plannedRide && snap.navigation && !snap.navigation.planned && !rerouting) {
    // The rider took another turn or turned around: back to the destination by a new way,
    // or, when there is none, the plan is over and the road goes on.
    if (!reroute(snap.navigation)) {
      plannedRide = false;
      hud?.setWindowed(true);
      hud?.notice("Off the planned route · free ride from here");
    }
  }
  if (screen === "trainer") trainerScreen.update(snap);
  // The small window may end a session the main window started: it stores the ride then.
  if (compactWindow && (snap.session.workout || snap.session.mode === "erg")) rideOpen = true;
  if (screen === "ride" || screen === "pause") {
    hud?.update(snap);
    minimap?.update(snap);
    renderJunction(snap.junction, snap.session.distance_m);
    if (snap.session.stats.moving_s === 0 && snap.session.virtual_speed_kmh === 0 && !snap.session.workout) {
      // A standing bike waits for the first pedal stroke (it does not roll off downhill by itself).
      hud?.notice("Pedal to start", 1);
    }
    const pending = world?.tiles?.pending ?? 0;
    $("hud-tiles").textContent = pending ? `· loading ${pending} tiles` : "";
    if ((snap.session.finished || snap.session.workout?.done) && !finishShown) {
      finishShown = true;
      showFinish(snap);
    }
  }
}

function showFinish(snap: EngineSnapshot) {
  const s = snap.session;
  const st = s.stats;
  $("finish-title").textContent = activeWorkout ? `${profile.avatar} ${activeWorkout.name}: complete!` : `${profile.avatar} ${route?.name ?? "Ride"}: done!`;
  // The ride is over: keep it before the workout is stopped or anything else changes.
  storeRide()
    .then(() => endWorkout())
    .catch(showError);
  const item = (label: string, value: string) => [el("span", {}, label), el("b", {}, value)];
  $("finish-stats").replaceChildren(
    ...item("Time", duration(s.elapsed_s)),
    ...item("Distance", `${(st.distance_m / 1000).toFixed(2)} km`),
    ...item("Average power", st.avg_power_w === null ? "–" : `${num(st.avg_power_w)} W${st.normalized_power_w === null ? "" : ` · NP ${num(st.normalized_power_w)}`}`),
    ...item("Average heart rate", st.avg_heart_rate_bpm === null ? "–" : `${num(st.avg_heart_rate_bpm)} bpm`),
    ...item("Average speed", `${st.avg_speed_kmh.toFixed(1)} km/h`),
    ...item("Climbing", `${Math.round(st.ascent_m)} m`),
    ...item("Energy", `${Math.round(st.energy_kj)} kJ`),
  );
  if (s.ramp_result) {
    const out = rampOutcome(s.ramp_result);
    if (s.ramp_result.ftp_w >= 50) ftp = s.ramp_result.ftp_w;
    $("finish-title").textContent = `${profile.avatar} ${out.title}`;
    $("finish-stats").prepend(...out.rows.flatMap(([k, v]) => item(k, v)));
    fillWorkoutList();
  }
  show("finish");
}

// --- wiring --------------------------------------------------------------------

function wire() {
  buildDeviceTiles($("menu-tiles"), () => show("settings"));
  const volume = $<HTMLInputElement>("settings-music");
  const volumeText = () => ($("settings-music-value").textContent = `${volume.value} %`);
  volume.value = String(musicVolume());
  volumeText();
  volume.oninput = () => {
    music.setVolume(Number(volume.value));
    volumeText();
  };
  for (const ev of ["pointerdown", "keydown"]) window.addEventListener(ev, () => music.unlock());
  const graphics = $<HTMLSelectElement>("settings-graphics");
  graphics.value = quality();
  graphics.onchange = () => {
    setQuality(graphics.value as Quality);
    world?.applyQuality();
  };
  $("controls-mapping").replaceChildren(...mappingRows((m) => (buttonMap = m)));
  if (!compactWindow) wireUpdate();
  wireDebug();
  $("start-go").onclick = () => show("menu");
  $("menu-ride").onclick = () => startRide(selectedRoute || routes[0]?.id).catch(showError);
  $("menu-rides").onclick = () => show("rides");
  $("menu-trainer").onclick = () => show("trainer");
  $("menu-rider").onclick = () => show("rider");
  $("menu-settings").onclick = () => show("settings");
  $("menu-quit").onclick = () =>
    storeRide()
      .catch(showError)
      .finally(() => api.quit().catch(showError));
  $("hud-uturn").onclick = uTurn;
  // Back buttons: delegated at the document, so they work whatever else happens to the panels.
  document.addEventListener("click", (e) => {
    if ((e.target as Element | null)?.closest?.("[data-back]")) {
      e.preventDefault();
      back();
    }
  });
  $("pause-resume").onclick = () => show("ride");
  $("pause-end-workout").onclick = () => {
    endWorkout().catch(showError);
    show("ride");
  };
  $("menu-new-workout").onclick = () => openWorkout({ name: "", steps: [] }, -1);
  $("workout-save").onclick = saveWorkout;
  $("workout-start").onclick = () => startWorkout().catch(showError);
  $("workout-delete").onclick = () => {
    if (editingIndex >= 0) workouts.splice(editingIndex, 1);
    saveWorkouts(workouts);
    fillWorkoutList();
    show("menu");
  };
  $("workout-add").onclick = () => {
    const last = editing.steps[editing.steps.length - 1];
    editing.steps.push({ watts: last?.watts ?? Math.round(ftp * 0.6), seconds: last?.seconds ?? 300 });
    fillWorkoutEditor();
  };
  $<HTMLInputElement>("workout-name").oninput = () => (editing.name = $<HTMLInputElement>("workout-name").value);
  $<HTMLSelectElement>("workout-preset").onchange = () => {
    const i = Number($<HTMLSelectElement>("workout-preset").value);
    if (Number.isFinite(i) && PRESETS[i]) {
      const w = fromPreset(PRESETS[i], ftp);
      editing.name = w.name;
      editing.steps = w.steps;
      editing.ramp = w.ramp;
      fillWorkoutEditor();
    }
  };
  $<HTMLInputElement>("workout-ftp").onchange = () => {
    ftp = Math.min(600, Math.max(50, Number($<HTMLInputElement>("workout-ftp").value) || 200));
    saveFtp(ftp);
    api.setFtp(ftp).catch(console.error);
    fillWorkoutEditor();
  };
  $("pause-restart").onclick = () => startRide(selectedRoute).catch(showError);
  $("pause-settings").onclick = () => show("settings");
  $("pause-menu").onclick = () => {
    storeRide()
      .then(() => endWorkout())
      .catch(showError);
    show("menu");
  };
  $("finish-again").onclick = () => startRide(selectedRoute).catch(showError);
  $("finish-menu").onclick = () => show("menu");
  $("toggle-debug").onclick = toggleDebug;
  $("close-debug").onclick = toggleDebug;
  $("map-download").onclick = () => downloadTerrain().catch(showError);
  const name = $<HTMLInputElement>("rider-name");
  name.oninput = () => {
    draft.name = name.value.slice(0, 24);
    previewDraft();
  };
  const weight = $<HTMLInputElement>("rider-weight");
  weight.onchange = () => {
    const kg = Number(weight.value);
    draft.weightKg = kg >= 30 && kg <= 200 ? kg : profile.weightKg;
    weight.value = String(draft.weightKg);
    previewDraft();
  };
  $("rider-save").onclick = saveDraft;

  window.addEventListener("keydown", (e) => {
    if (e.key === "F11") {
      e.preventDefault();
      api.toggleFullscreen().catch(showError);
      return;
    }
    if (isTypingTarget(e.target)) return;
    if (e.key === "Escape") {
      if (!$("debug").hidden) toggleDebug();
      else if (screen === "map" && mapScreen.escape()) return;
      else if (screen === "ride") show("pause");
      else if (screen === "pause") show("ride");
      // Every panel with a Back button goes back on Esc too (the small window has nowhere to go).
      else if (!compactWindow && $(`screen-${screen}`).querySelector("[data-back]")) back();
      return;
    }
    if (screen === "start" && e.key === "Enter") {
      show("menu");
      return;
    }
    if (menuKey(e)) return;
    if (e.repeat) return;
    if (screen === "ride" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      turnKey(e.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (screen === "ride" && (e.key === "u" || e.key === "U")) {
      uTurn();
      return;
    }
    if (screen === "trainer" && trainerScreen.key(e.key)) {
      e.preventDefault();
      return;
    }
    const dir = shiftForKey(e.key);
    if (dir) {
      e.preventDefault();
      api.shift(dir);
      return;
    }
    if (e.key === "d" || e.key === "D") toggleDebug();
    else if ((e.key === "c" || e.key === "C") && world && screen === "ride") remember(CAMERA_KEY, world.cycleCamera());
    else if (e.key === "a" || e.key === "A") api.setAutoShift(!(latest?.session.auto_shift ?? false)).catch(showError);
  });
}

/** Screens worked with the keyboard: arrow keys move between their buttons and cards. */
const MENU_SCREENS = new Set(["menu", "pause", "finish"]);

/** What the arrow keys can reach on the screen showing: its visible buttons and route cards, in order. */
function menuTargets(): HTMLElement[] {
  const section = $(`screen-${screen}`);
  return [...section.querySelectorAll<HTMLElement>("button, .route-card")].filter(
    (el) => el.offsetParent !== null && !(el as HTMLButtonElement).disabled && !(el.tagName === "BUTTON" && el.closest(".route-card")),
  );
}

/** Up and down (and left and right) through a menu, Enter on a card; true when the key was used. */
function menuKey(e: KeyboardEvent): boolean {
  if (!MENU_SCREENS.has(screen)) return false;
  const targets = menuTargets();
  if (!targets.length) return false;
  const at = targets.indexOf(document.activeElement as HTMLElement);
  if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
    e.preventDefault();
    const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1;
    const next = targets[at < 0 ? (step > 0 ? 0 : targets.length - 1) : (at + step + targets.length) % targets.length];
    next.focus();
    next.scrollIntoView({ block: "nearest" });
    return true;
  }
  if (e.key === "Enter" && at >= 0 && targets[at].classList.contains("route-card")) {
    e.preventDefault();
    targets[at].click();
    return true;
  }
  return false;
}

function toggleDebug() {
  const drawer = $("debug");
  drawer.hidden = !drawer.hidden;
}

/** The small window never grows past this: the setup list scrolls inside it. */
const COMPACT_MAX_H = 360;

/**
 * The small window: as tall as the view it shows (setup, live numbers or done), so no empty band
 * stays under the numbers, refitted whenever that view changes size; after the first fit it goes
 * into the top right corner, above other windows.
 */
function fitCompactWindow() {
  const screen = $("screen-trainer");
  const body = screen.querySelector<HTMLElement>(".panel-body");
  const views = ["trainer-setup", "trainer-live", "trainer-done"].map((id) => $(id));
  if (!body) return;
  const padding = (e: Element) => parseFloat(getComputedStyle(e).paddingBottom) || 0;
  let fitted = 0;
  let placed = false;
  let timer = 0;
  const fit = () => {
    const shown = views.find((v) => !v.hidden);
    if (!shown) return;
    const bottom = shown.getBoundingClientRect().bottom + body.scrollTop - screen.getBoundingClientRect().top;
    const height = Math.min(COMPACT_MAX_H, Math.ceil(bottom + padding(body) + padding(screen)));
    if (Math.abs(height - fitted) < 2) return;
    fitted = height;
    const place = !placed;
    placed = true;
    api
      .fitCompactWindow(height, place)
      .then((done) => console.warn(`small window: ${height} px high, ${done}`))
      .catch((e) => console.warn("small window: no fit", e));
  };
  const observer = new ResizeObserver(() => {
    clearTimeout(timer);
    timer = window.setTimeout(fit, 120);
  });
  for (const v of views) observer.observe(v);
}

async function start() {
  if (!insideTauri()) {
    $("not-tauri").hidden = false;
    return;
  }
  wire();
  applyStoredDrivetrain();
  applyProfile(profile);
  const startup = await api.startupInfo();
  routes = await api.routes();
  selectedRoute = startup.route;
  startupCamera = startup.camera ?? null;
  const lastRoute = remembered(ROUTE_KEY);
  // Not in the small window: it opens during a workout, and setting the route there had moved
  // the running trainer ride onto the remembered route (a workout stored as "Málaga → Riogordo").
  if (!compactWindow && !startup.route_given && lastRoute && lastRoute !== selectedRoute && routes.some((r) => r.id === lastRoute)) {
    await api.setRoute(lastRoute);
    selectedRoute = lastRoute;
  }
  fillRouteList();
  await api.onSnapshot(onSnapshot);
  api.setFtp(ftp).catch(console.error);
  onSnapshot(await api.snapshot());
  if (compactWindow) {
    trainerScreen.setCompactUi(true);
    show("trainer");
    fitCompactWindow();
    return;
  }
  const wanted = startup.screen ?? (startup.start_m > 0 ? "ride" : "start");
  if (wanted === "workout") openWorkout(fromPreset(PRESETS[0], ftp), -1);
  else show((["start", "menu", "rider", "settings", "rides", "trainer", "ride"] as Screen[]).includes(wanted as Screen) ? (wanted as Screen) : "start");
  // Trainer mode (`--trainer`): no world at all until the menu is opened.
  if (wanted !== "trainer") await buildWorld();
  if (startup.camera && world) world.setCamera(startup.camera);
  scan(true).catch(showError);
  // After the first picture is up: the network loads and the cache is checked meanwhile.
  setTimeout(() => ensureTerrain().catch(console.error), 3000);
  if (startup.screen === "island") {
    // For looking at the island: start at a given lat,lon (toward the edge's end unless ",back"), else on the Ma-10.
    if (await ensureNetwork()) {
      let forward = true;
      let at: RoadSpot;
      if (startup.island_at) {
        const [lat, lon, dir] = startup.island_at.split(",");
        const [x, z] = new Frame(networkWorld!.origin.lat, networkWorld!.origin.lon).toXZ(Number(lat), Number(lon));
        const near = networkIndex!.nearest(x, z, 5000);
        at = { x: network!.xyz[near.i * 3], z: network!.xyz[near.i * 3 + 2], edge: near.edge, i: near.i };
        forward = dir !== "back";
      } else {
        const e = network!.edges.findIndex((x) => x.ref === "Ma-10" && x.count > 80);
        const p = network!.edges[e].start + 20;
        at = { x: network!.xyz[p * 3], z: network!.xyz[p * 3 + 2], edge: e, i: p };
      }
      await startNetworkRide(at, forward);
      if (startup.camera && world) world.setCamera(startup.camera);
    }
  } else if (startup.screen === "map" || startup.screen === "map-download") {
    await openMap();
    // For testing the download: start it right away.
    if (startup.screen === "map-download") downloadTerrain().catch(showError);
    // For looking at the planner: WATTSUP_ISLAND_AT="lat,lon;lat,lon[;…]" plans a route through those points.
    if (startup.island_at?.includes(";")) mapScreen.planThrough(startup.island_at.split(";").map((p) => p.split(",").map(Number) as [number, number]));
  }
  if (startup.dev_js) {
    // Test driving: WATTSUP_DEV_JS runs with `wattsup.map` (the map screen), `wattsup.api`, `wattsup.screen()`,
    // `wattsup.world()` and `wattsup.three` (the app's own three.js, for probes such as tools/dev/clipcheck.js) in scope.
    Object.assign(window, { wattsup: { map: mapScreen, api, screen: () => screen, world: () => world, three: await import("three") } });
    new Function(startup.dev_js)();
  }
  if (startup.screen === "workout-ride") {
    // For looking at the workout HUD: ride the first preset on the flat road.
    openWorkout(fromPreset(PRESETS[0], ftp), -1);
    $<HTMLSelectElement>("workout-route").value = "flat";
    await startWorkout();
  }
}

start().catch(showError);
