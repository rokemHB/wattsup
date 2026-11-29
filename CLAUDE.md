# WattsUp — notes for agents

WattsUp is Robin's gamified indoor cycling app (Zwift-like, no subscription): a
Rust workspace (`crates/core` pure logic, `crates/devices` BLE + simulator,
`crates/engine` orchestrator, `crates/cli`), a Tauri v2 shell (`src-tauri`) and
a Vite/TypeScript + Three.js front end (`ui/`). README.md pitches the product
(docs/DEVELOPMENT.md has the internals and data pipelines); TODO.md is the backlog; HARDWARE_TESTING.md the checks
that still need the real trainer.

## Rules Robin has set

- Feature work goes on a branch, then to master. Merging and pushing master is part of
  the work: the agent does it when the work is checked, as Robin would. "Robin decides"
  means what other people contribute (their pull requests, issues), decided by Robin
  together with the agent. Never force-push.
- Before **every** commit run all five, in order, and fix what they report:
  `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`,
  `cargo test --workspace`, `./node_modules/.bin/tsc --noEmit`, `npx vitest run`.
  (Use the repo's `tsc`, not `npx tsc`, which may fetch a bogus package.)
- Small commits with a message that says why.
- Verify graphics by screenshot before claiming they look right ("check the
  results yourself"). Since 2026-10-29 evening Robin wants the game run on a
  hidden monitor and closed when done: `hyprctl output create headless`, start
  the dev app, then move its window there with
  `hyprctl dispatch 'hl.dsp.window.move({ workspace = "<the headless output's
  workspace>", follow = false, window = "address:0x…" })'` and capture with
  `grim -g` on the window's geometry; `hyprctl output remove HEADLESS-N` after.
  With the screens asleep (DPMS off) an output is not drawn and grim captures
  black: wake only the headless one, `hyprctl dispatch 'hl.dsp.dpms({ action =
  "on", monitor = "HEADLESS-N" })'`. With the session locked every output shows
  the lock screen; do not get round the lock, read the app's own canvas instead
  (`renderer.render` then `renderer.domElement.toDataURL` in the same task, logged
  in chunks under 10 000 characters: Vite cuts longer console lines).
- Keep the engine UI-independent (the UI talks to it through Tauri commands and
  the `snapshot` event).

## Releases

Downloads are GitHub Releases, built by `.github/workflows/release.yml` when a tag `vX.Y.Z`
is pushed (Linux x86_64/ARM64 on Ubuntu 22.04, Windows, one universal macOS dmg, ad-hoc
signed); pushes to `release/X.Y` run the same builds without publishing. `tools/release/bump.sh X.Y.Z` sets the version in all five places and the
changelog heading; `check-version.sh` is what the workflow runs. Patch lines live on
`release/X.Y` branches. Never move a published tag. Whole procedure: docs/RELEASING.md.
User-facing changes go into `CHANGELOG.md` under Unreleased as they land. The menu's
"new version" notice (`update.rs`, `ui/src/update.ts`) reads GitHub's latest release.

## Running and looking at it

```sh
npm ci && npm run tauri dev                     # real Bluetooth
WATTSUP_SIM_ONLY=1 WATTSUP_AUTO_SIM=1 npm run tauri dev   # simulated trainer, no BLE
```
Env for jumping straight to a spot: `WATTSUP_SCREEN=<start|menu|rider|settings|
workout|map|map-download|ride|island|workout-ride>`, `WATTSUP_ISLAND_AT=lat,lon[,back]`
(network ride from there), `WATTSUP_START_M=<m>` and `WATTSUP_CAMERA=<chase|side|
front|drone|orbit>` for single routes. The Tauri CLI swallows flags, so use env.

`WATTSUP_DEV_JS='<javascript>'` runs a script in the UI once it is up, with
`wattsup.map` (the map screen object, private fields reachable), `wattsup.api`,
`wattsup.screen()` and `wattsup.world()` (the `World`; wrap `renderer.render` to
place the camera for close-ups of the rider) in scope: the only way to click, hover and drag on the
map from a script here (no mouse automation on this machine). Dispatch
`MouseEvent`s on `map.canvas` (mousedown) and `window` (mousemove, mouseup)
with `clientX/Y` from `canvas.getBoundingClientRect()`; log with
`console.warn`. With `SCREEN=map`, `ISLAND_AT="lat,lon;lat,lon"` plans a
route through those points at startup.

Close the app when you are done with a piece of work (Robin does not want it
running all the time): `tools/dev/stop.sh`.

`tools/dev/shot.sh <start_m> <camera> <out.png>` restarts the dev app and
screenshots its window (Hyprland `hyprctl` + `grim`); see its header. The
app's `console.warn` lines are forwarded by Vite into the dev log, `console.info`
is not. Rust edits restart the app (it watches `crates/*` and `src-tauri`).
Never put a `pkill -f <pattern>` inline in a command whose own text contains
the pattern: it kills the shell (exit 144); the script keeps them in a file.

Useful review spots: Sa Calobra route at 150 (front camera), 2200, 6900 (knot),
8620 (hairpins); island `ISLAND_AT` 39.7650,2.7100 (Sóller junction),
39.9300,3.1300 (Formentor), 39.8440,2.8010 (Sa Calobra top),
39.792435,2.7754993,back (Monnàber tunnel on the Ma-10).

## Data

Source data lives outside the repo in `~/wattsup-data/`: `tramuntana_osm.json`
(from `baleares.osm.pbf` through `tools/pbf_extract.py`), `dem5/` (190 IGN 5 m
chunks, lattice starting at the bbox origin), `dem_n39_e00[23].tif` (Copernicus
30 m), `tiles/` (pipeline WMTS cache) and `refs.txt` (the road whitelist). A
Python venv with `tools/requirements.txt` + `osmium` + `Pillow` is needed.
The exact build commands are in docs/DEVELOPMENT.md ("The island", "Single routes").
Outputs are committed: `crates/core/worlds/mallorca/network.{json,bin}`
(include_bytes in `network.rs`) and `ui/public/worlds/`.

`tools/build_mid.py` (also run by `build_network.py`) writes `<id>-mid.bin`: a 45 m
int16 height grid over the roads' region (`mid` in the world json, loaded as
`NetworkWorldData.mid`). `TileManager.updateMid` streams mid-distance blocks
from it, one per WMTS zoom-13 tile with zoom-14 imagery, within `MID_RADIUS_M`
(7.5 km); `resink` lowers the far layer under mid blocks and tiles, and mid
blocks under tiles, recomputed from base heights whenever a layer changes.

At ride time terrain tiles (IGN WCS elevation + PNOA WMTS imagery) stream in
through `fetch_cached` (sha256 disk cache under the app cache dir,
`~/.cache/app.wattsup.desktop/tiles` on Linux; hosts allow-listed in
`src-tauri/src/tiles.rs`). The map screen's "Download all terrain" fetches the
whole region (~175 MB). The IGN servers answer 502 now and then: fetchers retry.

## Performance (measured 2026-10-28 on the Intel UHD 620 laptop)

The frame is partly GPU fill-bound and partly draw-call-bound: on WebKit's
JavaScriptCore every draw call costs ~30 µs of CPU in `renderer.render`
(measured 2026-10-29: 221 calls = 7.5 ms), so count calls (`World.perfStats`
prints them and a CPU split). Sign posts were the usual culprit in towns;
each post is now one mesh with one canvas texture (`signs.ts`), and
`TileManager.update` still hides posts beyond `SIGN_RADIUS_M`. Never put
`PointLight`s in streamed content: each adds a loop to every lit pixel and a
change in the light count recompiles every shader (tunnel lamps are baked
into vertex colours instead). The far and mid layers skip triangles wholly
under a finer layer (`resink`, draw range on the same index buffer). An empty scene runs at the 60 Hz cap fullscreen, so
the window itself is not the limit. CSS `backdrop-filter` on the ride HUD
cost ~2 ms (removed; the menus keep theirs). The
renderer adapts the pixel ratio (0.7–1.5) every 4 s with hysteresis; each
change resizes the canvas and flashes once, so keep changes rare. What
costs per pixel: anisotropic filtering (now 2 on photos, 4 on asphalt),
MSAA, the detail shader, shadows, and a scene-wide environment map (removed:
hemisphere light instead, the sky map only on chrome and water). The sky is
baked once into a cube map. Tile builds yield to the frame every 5 ms.
`World.perfStats` logs frame statistics every 10 s at info level; to read them
in the dev log temporarily change that `console.info` to `console.warn`
(Vite forwards warn, not info). Beware: with no `SCREEN=ride`/`island` the app
idles in a menu at 15 fps and the statistics then measure nothing useful;
with `AUTO_SIM=0` the connection banner animates and skews them too.

Measuring a change (learned 2026-10-29): the frame sits on the 60 Hz cap at
the adapted render scale, so force the scale up (`renderer.setPixelRatio(1.5)`
with `adaptResolution` stubbed) until the GPU is saturated, freeze the rider
(`world.update = () => {}`, `speed = 0`) so every variant draws the same
frame, and wait until all tiles are built: a measurement taken while tiles
still build once made the PBR terrain look 10 ms dearer than Lambert; frozen,
they cost the same. Tone mapping is `NeutralToneMapping` (ACES turned the
island grey-beige); asphalt `#9a9894` times its texture is ~10 % reflectance.

GPU time per pass (learned 2026-10-30): WebKitGTK exposes no WebGL timer
queries, so stop the game loop (`world.running = false`) and time
`renderer.render` bracketed by `gl.finish()`, ten renders per sample
(`performance.now()` has 1 ms resolution in WebKit); a part's cost is the total
minus the total with that part hidden. That is not capped by the display.
Draw order is the big lever: opaque objects go front to back
(`renderer.setOpaqueSort` in `world.ts`; three's default sorts by material
first, which drew the sea and the far layer before the tiles and shaded every
pixel twice), layers lying a few centimetres on top of each other draw top
first (`LAYER_ORDER` in `scene.ts`: markings, asphalt, shoulder, corridor),
the sea after all land and the sky last (`skyBox`: three's background cube
shader, depth-tested at the far plane). Measured on five spots at render scale
1.5 this took frames from 18-28 ms to 9-14 ms of GPU time (same camera,
same frame; `tools/dev/gpu-bench.sh` reruns it). Shader cost per
material: extract the programs' GLSL from the page (`gl.getShaderSource`) and
compile each alone in a surfaceless EGL context with `INTEL_DEBUG=fs`
(`MESA_SHADER_CACHE_DISABLE=true`, or cached shaders print nothing); dumps
from the app itself interleave, because shaders compile on parallel threads.
The sun comes from the solar ephemeris (`sun.ts`) for a fixed moment
(`SUN_TIME` in `world.ts`, noon CEST on 20 May): south-east at 60°, near where
it was for the aerial photos; it used to stand in the north-north-east.

## Vegetation

`ui/src/world/trees.ts` paints a foliage atlas once (pine, holm oak, cypress,
bush, a bark patch) and builds one geometry per kind: a trunk, three crossed
cards and a top card with every normal pointing up (the material keeps it up
on back faces too, see `onBeforeCompile`). `vegetation()` in `scene.ts`
instances them per tile with near-white tints and a `customDepthMaterial`
so shadows follow the cut-out. Geometry, atlas and materials are shared and
marked `userData.shared`, which `TileManager.unload` leaves alone.

Island tiles get real trees from `ui/public/worlds/mallorca-trees.bin.gz`
(`tools/build_trees.py`, see docs/DEVELOPMENT.md): `forest.ts` builds them per 400 m cell
in `TileManager.plantForest`, one instanced mesh per kind (pine above 7 m,
round crown below) plus infill near the rider, two-card models beyond 320 m,
nothing beyond 1 km, shadows within 260 m; scattered pines and oaks are then
left out of `vegetation()` (`trees = false`). Foliage tints are multiplied by
`CANOPY_SHADE` (a canopy reflects 8-10 %; matched to photos of the Ma-10).
Ground through the road: `tools/dev/clipcheck.js` (run it as `WATTSUP_DEV_JS` on a
single route) renders every 80 m of the route from above twice, asphalt alone and
asphalt with the ground, and logs each window where ground wins, with the mesh to
blame. Run it after touching terrain, corridor or road code; on 2026-10-31 it found
the near and far grids roofing over roads in cuts, gorges and switchbacks (fixed by
keeping their vertices below the lowest road their triangles reach: `RouteIndex.lowest`),
the corridor strip of one leg running over the next (it now stops short of any other
leg's asphalt, inside the shoulder if need be) and roads crossing themselves.
Single routes have tunnels and bridges (`tools/route_tunnels.py` writes `tunnels` and
`bridges` from the route's OSM ways into the world json): the ground is not shaped to
their road (`RouteIndex` skip), a tunnel gets the island's tube and a fine 2 m patch
of ground at each portal (`portalPatch`, the 20 m grid holed under it and met exactly
at its edge), a bridge a stone deck with parapets. `WATTSUP_DEV_JS` has the app's
three.js as `wattsup.three`. Steep faces get the rock detail again at 9 m and 2.5 m and
limestone beds (`withDetail`): the 110 m photo patch alone was a smear on a road cut.
Never `group.add(...list)` an empty list: three logs "object not an instance of
THREE.Object3D. undefined" (a tile with no road in it did, on every flight).
Houses (`buildings.ts`) are laid out bay by bay on a painted atlas per plaster colour
(window, balcony, door, shopfront, garage, plain): a stone plinth from below the lowest
corner to the street, a ground floor of doors and shops, a cornice, flat or tiled roofs,
a kerbed pavement; an urban range with `"style": "village"` is whitewashed with tiled
roofs (Colmenar and Riogordo). No house or pavement goes within reach of any part of
the road (`roadDistance`): village streets bend hard.
The single routes have real trees too (`<id>-trees.bin.gz`, `build_trees.py
--route`; Sa Calobra 15 000, Málaga 193 000): `RouteForest` in `forest.ts` builds
the cells near the rider a few a frame and drops those far behind, driven by
`WorldStatics.update`. The scatter on a single route places its plants within
1.2 km of the road, its counts scaled to the route's length (spread over the
whole terrain grid, Málaga's were one per hectare and none in sight). The near
grid of a route is kept below the road wherever its triangles could span it
(`tucked` in `buildRealWorld`): on Málaga's 20 m grid a deep cut roofed the road
over at 18 km. `roadMeshes` adds points on sharp curves (`densify`), so hairpins
are curves, not corners; dashes go by distance.
Tile unload calls `dispose()` on instanced meshes: their instance buffers are
not freed otherwise.

## Electric plane (flights)

Two built-in routes, `tramuntana-flight` and `tramuntana-flight-back` (99.6 km: Port
d'Andratx along the Ma-10 and the Formentor road, Ma-2210, to the lighthouse on Cap de
Formentor), are flown by an electric plane instead of ridden: `tools/build_flight.py`
takes those roads from the network and flies their median line: one wide moving
average (a ~2.8 km window, applied twice), with no pull-back toward the road (that
made it wiggle), so it drifts across the road's sweeps (~130 m off on average) without
turning with them, with each point's height the plane's altitude
(highest ground within 150 m plus 80 m, smoothed, at most 9 % up or down) and `"flight": true`. The
engine flies a flight level (`Route::grade_at` is 0, so the trainer feels a flat road)
at the plane's own speed (`flight_speed_mps`: the cube root of the power, 100 km/h at
160 W, reached over ~3 s); with no pedalling it comes to a stop where it is. The
lighthouse itself (`landmarks.ts`) stands beyond the road's last point near it.
Network heights (`grade_limited` in `build_network.py`): the mean of the capped upper
and lower envelopes of the smoothed 5 m heights, ends pinned to the junctions first and
settled locally. Summing clipped steps and spreading the end mismatch over the edge had
put 10 km of the Formentor road on a dam up to 80 m above the valley. The front end
streams the island around it as on a free ride (`world: "mallorca"`), swaps the rider
for `Plane` (`plane.ts`: propeller turning with the cadence, a bob when standing
still), banks it 2.5 times as hard as a bike leans and follows it 22 m behind, looking
down past it so the road below stays in the picture.
The sense of speed (`World.frame`): acceleration, from the speed smoothed over the
engine's 250 ms steps, widens the view (up to +7°, −3° easing off) and drops the chase
camera back (up to 2.5 m, three times that behind the plane); speed itself widens it a
little. Measured: 5 → 12 m/s in 3 s gave 60.6 → 68° and 2 m back.
Menus work from the keyboard (`menuKey` in `main.ts`): arrows move through the visible
buttons and route cards of the main, pause and finish screens, Enter opens a card, and
a menu opens with its first button focused; the main menu's route column scrolls.

Seen from the air the island showed seams a rider never sees, fixed 2026-10-31:
terrain tiles and mid blocks hang skirts from their edges (`addSkirt`, deeper than the
coarser layer is sunk under them), sunk land never goes below sea level (`resink`), and
ground at sea level is only dropped for the sea where it is open water (`seaDrop`: a
torrent bed at 0 m stays land). The sky box turns to the fog's colour below the horizon,
mixed after the colour space conversion as three applies fog (`skyBox`); past the 30 km
far plane the scattering sky's grey made a band. The HUD shows distance flown and
altitude on a flight; the lap counter hides on free rides and flights.

## FTP ramp test

The "FTP ramp test" preset (`workouts.ts`, also on the Trainer screen) is a workout marked
`ramp`: 5 min at 100 W, then from 120 W up by 20 W a minute (30 steps). The engine
watches it (`ramp.rs`, `RideSession::ramp_step`): 10 s in a row below 85 % of the target
(or not pedalling) ends it, the workout reports done and `SessionSnapshot.ramp_result`
holds FTP = 75 % of the best 60 s power (none from under a minute of ramp), the best
minute, the highest step held for 15 s and the ramp time. Stopping it by hand gives a
result too. The finish screen and the Trainer's done view show it and save the FTP
(`rampOutcome`). Dev check: start a shortened ramp from `WATTSUP_DEV_JS` with
`wattsup.api.startWorkout({ name, ramp: true, steps })` and a last step the simulator
cannot hold. It saves the FTP in the dev app's storage: set it back after.

## Long rides and the main menu

The ride in progress is filed every 60 s and when the window closes (`store_current` in
`src-tauri/src/main.rs`, one id per ride, so the end-of-ride save replaces the same file);
ride files and the index are written beside and renamed over. While riding (ride, pause,
finish and trainer screens) `keep_awake` holds a Wayland idle inhibitor on the window
(`src-tauri/src/idle.rs`; WebKit's wake lock is refused): Omarchy's screensaver and lock
honour it (`hyprctl clients` shows `inhibitingIdle`). The main menu (`menu.ts`) has device
tiles across the top (live watts, bpm, both pucks, battery), the rider's FTP and W/kg, the
last seven days and an elevation profile per route card (`RouteInfo.profile`, 48 points).
The menu renders every frame (its 15 fps cap read as stutter). Graphics quality (Settings,
`graphics.ts`, localStorage `wattsup.graphics`): High as before; Balanced (1024 shadow map,
render scale up to 1.2, trees to 75 %); Performance (no shadows, no antialiasing, scale up
to 1.0, trees to 55 %): measured 161 -> 103 draw calls at the Sóller junction.
Terrain is never fetched mid-ride: `worldUrls` lists every file a ride can ask for (tiles'
elevation and imagery and the mid blocks' zoom-14 imagery, which "Download all terrain"
missed), and at startup `ensureTerrain` asks `cache_missing` (existence only) and fetches the
rest in the background. A network ride starts once every tile in reach is built
(`whenSettled`, tiles built in 50 ms slices four at a time behind the loading screen).
The ride HUD (`hud.ts`, after Robin's first real ride, 2026-11-10): one colour and icon per value
(power yellow, cadence blue, heart red, speed green, distance violet, climbing orange), Distance
ridden with "to go" when the ride has an end (a planned ride's destination or an open route's end;
loops and free rides have none), Climbed (`stats.ascent_m`) with the height above the sea and the
climbing left (`RouteSampler.climbAhead`, or `navigation.remaining_climb_m`). The profile shows
150 m behind to 2 km ahead (a flight: 10 km) coloured by the grade of 50 m blocks, the grade over
each 250 m written on it, and the whole ride as a strip underneath with that stretch boxed.
U turns round on single routes too (`TurnableRoute` in `route.rs`, kept by the engine since
`set_route`): the road behind stays, the road ahead is the way back, and the ride finishes at the
start; a loop laps the other way. `reset_ride` puts the route back. The trainer's cadence is the
KICKR's own smoothed figure: when pedalling stops it holds for 1-2 s, then drops to 0, and the
rider's legs follow it exactly. Málaga's houses come from OSM buildings (docs/DEVELOPMENT.md, "Single routes").
Measuring on 2026-11-09 evening was impossible: two Blender renders and Factorio from another
project held the CPU and the shared GPU (load 25; GPU time per frame the same at render scale
1.0 and 1.5). Check `uptime` before trusting a frame number.

## Route planner (map screen)

`ui/src/map.ts` is the map screen (view, click menu, waypoints, side panel,
saved plans in localStorage `wattsup.plans`); `ui/src/routing.ts` is the
Dijkstra router over the junction graph with mid-edge starts, ends and
waypoints (tests in `routing.test.ts`). A planned ride goes to the engine as
`PlannedLeg`s (`start_planned_ride`); `Navigator::planned` validates that they
join and the ride finishes at the last leg's end. The panel's time comes from
`plan_time` (`Engine::plan_time_s`, the HUD's FTP model), asked 300 ms after
the route last changed. "Destination here" on an empty plan sets
`destinationFirst`: the one waypoint is B until the start is placed. Performance rules there:
everything per frame is prebuilt (roads and route pieces as `Path2D`, every
network point's map pixel in `pointPx`), a waypoint drag re-routes at most
once per animation frame, `NetworkIndex.nearest` searches in rings and stops
early. Measured: a route of 10k points costs ~1 ms to compute, ~1.5 ms to
draw. Preferences (`RoutePreferences`: "Prefer main roads", avoided edges
from the click menu) become per-edge cost weights (`edgeWeights`,
`Router.setWeights`); lengths reported stay real. They are stored in the
saved plan (`mainRoads`, `avoid` as mid-edge points) and handed to `main.ts`
with the ride so a re-route after a wrong turn keeps them. "Import GPX…"
(`ui/src/gpx.ts`): `parseGpx` reads trkpt/rtept/wpt, `matchTrack` turns the
track into waypoints (first and last road points, then the track point the
route strays from most until all is within 60 m, then prunes needless ones).

## Trainer mode

`ui/src/trainer.ts` is the ERG-only screen (menu → Trainer, `WATTSUP_SCREEN=
trainer` or `--trainer`): quick block or a saved/preset workout, started on
the flat route with no world (`show("trainer")` disposes the world; the menu
rebuilds it). The session has `set_workout_bias` (+/− watts on every step)
and `skip_workout_step`; the snapshot's `WorkoutSnapshot.bias_w` shows it.
"Free ERG" is a target with no workout (`set_mode erg` + `set_erg_target`;
`TrainerScreen.free`). "Small window" opens a second Tauri window (label
`compact`, `index.html?compact`, 440 wide, always on top; permissions in
`src-tauri/capabilities/default.json`) and hides the main one until it closes:
a fixed size (min = max) is what Hyprland floats at map time, a live resize of a tiled
window does nothing. Never `resizable: false`: GTK then holds the first size and
neither the app nor Hyprland can change it. `fitCompactWindow` (`main.ts`) makes it
as tall as the view it shows (free ERG 182, a workout 246, setup capped at 360) and
puts it in the top right corner of the work area: Windows, macOS and X11 from the
Tauri API; on Wayland the app may not size, place or raise itself, so on Hyprland
`pin_overlay` (`src-tauri/src/overlay.rs`, `hyprctl`, Lua dispatchers with the
classic ones as fallback) resizes, pins (a pinned float shows above fullscreen
windows: checked 2026-11-25 with a fullscreen terminal) and moves it, putting the top
back after Hyprland's resize about the centre unless the rider dragged it. macOS:
`visibleOnAllWorkspaces` only (unverified); above another app's fullscreen Space would
need `NSWindowCollectionBehaviorFullScreenAuxiliary`. The interval bar of a workout the
main window started comes from `currentWorkout()` (localStorage, shared by both windows).
Robin's training plan (`ui/src/plan.ts`, branch `feat/training-plan`): units A (sweet spot /
threshold, A1-A4) and B (VO2max, B1-B4, plus 30/15s), each about an hour at % of FTP; a card per
unit on the Trainer screen. Workout names start with the stage id (`A2 · …`), which is how stored
rides are found again; `RideSample.step`/`step_w` let `judge` decide afterwards whether every work
block was ridden (95 % of its time) at 97 % of its planned watts (95 % for 30 s efforts). The next
stage goes up after a held ride; a click on the verdict corrects it (`wattsup.planOverrides`).
The small window runs the same UI in `compactWindow`
mode (trainer screen only, no world, no scan); `save_ride` dedups by start
time so both windows can end and store the same ride. Keep the live view
cheap: no canvas but the interval bar, redrawn once a second.

## Navigation and ride records

`Navigator::turn_around` cuts the legs at the rider's nearest road point and
rides the same edge back (a free ride from there); `choose` with an edge other
than the planned one, and `turn_around`, call `leave_plan` (planned=false, the
route name falls back to the road ref). `EngineSnapshot.navigation` carries
`planned`, `remaining_m`, `remaining_climb_m` and the next planned `Maneuver`
(any distance; `junction` stays the 500 m prompt), `eta_s` (the remaining
profile at the rider's average power, or `ETA_FTP_SHARE` × FTP from
`set_ftp` before a minute; a `SpeedTable` per whole-percent grade) and
`leg_end` (where the rider's current leg, or the turn they chose ahead, ends:
`Navigator::committed`). The HUD panel is in `hud.ts` (`updateNavigation`),
the arrows in `ui/src/nav.ts`. When `navigation.planned` flips, `main.ts`
routes from `leg_end` to the plan's destination with the TS `Router` and
hands the legs to `replan_ride` (`Navigator::replan` keeps the ride going:
distance and stats stay); only when that fails does `plannedRide` end with
the notice.

The session accumulates `RideStats` and one-second `RideSample`s (`account()`
in `session.rs`, reset with the ride); `Engine::ride_report()` hands them out
and `wattsup_engine::rides::RideStore` files them as `<app data dir>/rides/
ride-<unix ms>.json` plus `index.json` (rebuilt from the files if lost). The UI
stores a ride through `api.saveRide()` when it ends or is replaced
(`storeRide()` in `main.ts`: 500 m and a minute of moving at least); the Rides
screen is `ui/src/rides.ts`. Samples carry `xz` (route position); `export_ride`
writes `wattsup_engine::tcx::to_tcx` into the Downloads folder, positions from
`Network::builtin(world).origin` in the UI's flat frame (same constants as
`Frame` in `streaming.ts`).

## Gotchas

- Back and Esc: each sub-screen remembers where it was opened from (`openedFrom` in `main.ts`);
  one shared "came from" had trapped the trainer (Devices opened from it, Back, and the trainer's
  Back led to itself). Esc goes back on any screen with a `[data-back]` button.
- A ride is over once the UI stores it (`save_ride`) or drops it as too short (`close_ride`):
  the minute's autosave and the store on close then leave it alone until `reset_ride` (they had
  rewritten finished rides with the minutes after their end and without their workout). The
  report keeps the workout's name after the workout stops (`ride_workout` in `session.rs`).
  The small window never sets the route (it opens mid-workout).
- `node_modules` must never be symlinked into a git worktree of this repo.
- localStorage keys: `wattsup.devices` (the real device last used per role;
  `scan(true)` in `debug.ts` connects them after a scan), `wattsup.route`
  and `wattsup.camera` (restored at startup unless `--route`/`--camera` is
  given; `StartupInfo.route_given`), `wattsup.plans`, `wattsup.workouts`,
  `wattsup.ftp`, `wattsup.virtualGearing`, `wattsup.pixelRatio`.
- Overpass is often at capacity; use the Geofabrik PBF path.
- The WCS caps one request at ~0.1°; chunks are 0.05° (pipeline) and
  0.02°×0.025° (ride-time tiles).
- `Navigator` leg indices are local to the edge; `nearest()` returns local too.
- A standing bike waits for the first pedal stroke (`pedalling()` in `session.rs`:
  cadence ≥ 20 rpm, or ≥ 20 W when the trainer sends no cadence). Without it the
  bike rolled off every downhill start by itself, trainer or not.
- With virtual gears in SIM mode the bike's speed follows cadence × gear (`geared_speed` in
  `session.rs`, ~0.8 s lag, never below coasting): the trainer resists for that speed, and
  speed from power and mass trailed it by seconds (a slow start, late shifts; Robin's first
  ride on the real KICKR, 2026-11-02). Power physics still moves the bike otherwise.
- BLE commands are coalesced (`runner.rs`): only the newest is written, and slow writes are
  logged. A FIFO of SIM grades can fall behind a trainer that confirms writes slowly.
- One Click press is one event (`PressFilter`, shared by both pucks): presses shifted two
  gears. Each press is logged with its puck. Ride samples carry `gear` and `sent_grade_pct`.
- Roundabouts: `build_network.py` fits a circle to every OSM `junction=roundabout`
  ring (radius 6-80 m), snaps its nodes onto it and samples its pieces as arcs, at
  least 48 points round, heights a straight ramp between the junctions; each piece
  carries `ring: [x, z, r]`. The renderer draws ring pieces with edge lines only (the
  outer one broken at each entry), stops the lines of roads coming in at the ring,
  and gives rings of 8 m and more a kerbed island coloured from the photo
  (`roundaboutIsland` in `scene.ts`). Network points are therefore not evenly 5 m
  apart: measure along the road, never by a point count (`heading_span` in
  `network.rs`: three points on a ring were its tangent and a free ride circled for
  ever); rides are resampled evenly (`Route::from_polyline`).
- Terrain grid is 10 m: anything finer near the road comes from the corridor
  strip (`corridorMesh`) and, in tunnels, from the tube.

## Rider weight and routes

The Rider screen's weight (`Profile.weightKg`, localStorage `wattsup.profile`)
goes to `set_rider_mass` → `RideSession::set_rider_mass` (the rider's mass in
`RiderParams`; the trainer's own 75 kg assumption in `TrainerProfile` stays
separate, which is right: the trainer converts force to a grade with its
mass, the physics uses the rider's). Built-in single routes: `sa-calobra`,
`malaga-colmenar` ("Málaga → Riogordo": 5 km flat made-up warm-up through
the city, the A-7000 over the Puerto del León, summit 951 m at km 25.1,
A-7204 down to Riogordo at 412 m, 43.2 km), `lakeside`, `flat`; data for
the Málaga one lives in `~/wattsup-data/malaga/` (OSM json for the A-7000
and A-7204 merged as `malaga_riogordo.json`, Copernicus tile, six
overlapping IGN chunks A–F). `build_route.py` options added for it: several
`--dem-fine` files (`DemStack`; chunks must overlap, the WCS leaves a
one-pixel seam otherwise), `--from`/`--to`/`--via` (nearest road nodes),
`--merge` (collapse split carriageways), `--lead-in`/`--lead-in-bearing`
(a straight flat stretch appended AFTER the road is splined: splining
through the junction curled 450 m loops; the ground within 250 m is
levelled to it), `--urban` (stretches with houses → `urban` in the world
json → `WorldData.urban` → `buildings()` in `ui/src/world/buildings.ts`:
painted facades, four merged meshes). Ciudad Jardín's dual carriageways
and roundabouts are only partly tagged A-7000: start nodes there make
Dijkstra loop around blocks; the clean start is the lowest A-7000 endpoint
at 36.7337,-4.4158 with only A-7000/A-7204 ways as input.

## Hardware (unverified assumptions, see HARDWARE_TESTING.md)

Wahoo KICKR CORE 2 with Zwift Cog, Zwift Click v2 (keyboard shifting stays as
fallback), a Bluetooth HR strap. The Click v2's left puck stops sending buttons without
a Zwift unlock (a challenge answered by Zwift's servers; nobody outside Zwift can compute
it). WattsUp does what zwiftboard (github.com/thomaschampagne/zwiftboard) does: connects
both pucks (the left holds the pair's radio link), wakes each with `RideOn 02 03`,
`00 08 00`, `00 08 10`, answers an `FF 03` challenge with `FF 04 00`, writes RideOn every
3 s, and restarts the left puck (`18`) after 55 s without a press, before its own ~65 s
watchdog (`ble/zwift.rs`, `protocol/zwift.rs`). Only the shift buttons shift by themselves;
the face and nav buttons are UI actions the rider assigns in Settings (`controls.ts`,
`EngineSnapshot.buttons`, a numbered list so several windows can read it): by default the
right puck, which needs no unlock, shifts both ways (paddle harder, Z easier) and carries
the turns (Y, A) and auto-shift (B).
Each puck of a pair reports its own state (`Ctx.part`, `DeviceEvent::PartStatus`/`PartBattery`,
`DeviceStatus.parts`): Devices shows a row per puck, the missing one as "not found".
Menu music (`music.ts`) is generated with Web Audio (no files): it plays on the menu
screens, fades out for a ride, volume in Settings (`wattsup.musicVolume`).
Island tunnels longer than 80 m with under 8 m of terrain above them in the 45 m grid are
drawn as open road (`openTunnels` in `streaming.ts`): the Formentor lighthouse tunnel goes
through a blade of rock the grid flattens, and its tube stood out of the hillside. Virtual gearing uses FTMS SIM mode with a
computed grade; ERG mode for workouts.
