<h1 align="center">Trail Train</h1>

<p align="center"><b>A local ultra-training dashboard that turns your Strava and Oura data into one call for today and a full plan for race day.</b></p>
<p align="center">A headless Claude Code agent reads every snapshot and acts as your coach.</p>

<p align="center">
  <img src="https://img.shields.io/badge/React-19-61dafb?style=flat-square" alt="React 19">
  <img src="https://img.shields.io/badge/TypeScript-Vite-3178c6?style=flat-square" alt="TypeScript, Vite">
  <img src="https://img.shields.io/badge/Node-%E2%89%A522.18-339933?style=flat-square" alt="Node 22.18+">
  <img src="https://img.shields.io/badge/coach-Claude%20Code-d97757?style=flat-square" alt="Coach: Claude Code">
  <img src="https://img.shields.io/badge/status-personal%20project-lightgrey?style=flat-square" alt="Personal project">
</p>

<p align="center">
  <img src="docs/hero.png" alt="Trail Train: a training dashboard with a course elevation profile, load and recovery sparklines, and a coach panel" width="800">
  <br>
  <sub><i>Strava and Oura on one pre-dawn dashboard, measured against the race plan.</i></sub>
</p>

## Features

Every screen opens on its answer in one sentence. The numbers, the reasoning and the settings behind it sit one click down, so nothing is hidden and nothing is in the way. The screenshots show an invented race, the fixture the test suite runs on.

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/today.png" alt="The today view: a one-line call from the coach, the week ahead day by day, and three cards for the last seven days, training load and recovery" width="100%">
      <br><sub><i>Today: the call, the week ahead and where you stand.</i></sub>
      <h3>One call for today</h3>
      <p>The app opens on what to do today and whether the week is on plan, written by the coach from your latest data. Below it are the next seven days and three cards for volume, load and recovery. The coach's reasoning is one button away.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/trends.png" alt="The trends view: seven-day distance, vert and acute to chronic load, then readiness, HRV, resting heart rate and sleep, each with a 30-day sparkline" width="100%">
      <br><sub><i>Trends: load and recovery over 30 days.</i></sub>
      <h3>Load and recovery trends</h3>
      <p>Seven-day distance and vert, acute to chronic load, readiness, HRV, resting heart rate and sleep, each with a 30-day sparkline and a plain-language verdict. A chart of the block shows actual against plan, by distance or vert, cumulative or weekly.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/race-plan.png" alt="The race tab: an expected finish time with its range, cards for the goal, the tightest cutoff and the night, and the course elevation and pace profile" width="100%">
      <br><sub><i>Race: expected finish, goal, tightest cutoff and night.</i></sub>
      <h3>A finish time with a range</h3>
      <p>A pacing model fitted to your own runs projects an expected finish with a best and worst case. Three cards answer the questions that matter: how your goal compares, which cutoff is tightest, and how long you run in the dark. Sliders for fatigue, hold-back, altitude and stops are behind <b>adjust</b>.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/stations.png" alt="The station table: one line per aid station with ETA, range, stop, fuel and cutoff margin, and one station opened to show its split, cutoff and fuel" width="100%">
      <br><sub><i>One line per aid station; open one for the rest.</i></sub>
      <h3>Every aid station on one line</h3>
      <p>ETA with its range, planned stop, fuel to carry and cutoff margin for each station. Open a station for its notes, the split into it, an editable stop time, the fuel for the leg and the crew drive.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/model-check.png" alt="The model check: four one-line verdicts on the goal, the model fit, altitude and the inputs, with the altitude explanation opened" width="100%">
      <br><sub><i>The model check, with one verdict opened.</i></sub>
      <h3>A model that shows its work</h3>
      <p>Four verdicts say whether to trust the projection: how the goal sits in the range, how the model back-tests against your long runs, what altitude and acclimation add, and whether the inputs are current. Each opens to the evidence.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/fuel-plan.png" alt="The fuel tab: carbs and fluid per hour as a headline, six section buttons, and a table of legs with one opened to show what to eat and drink" width="100%">
      <br><sub><i>Fuel: the hourly targets, then leg by leg.</i></sub>
      <h3>A fuel plan you can read</h3>
      <p>Carbs and fluid per hour as one sentence, then one line per leg with what to carry. The plan is split into six sections shown one at a time: race day, caffeine, before, drop bags, if it goes wrong, and after. Each card keeps its reasoning behind a <b>why</b>.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/caffeine.png" alt="The caffeine section: a chart of caffeine on board across the race with each dose numbered, against the darkness and heat windows" width="100%">
      <br><sub><i>Caffeine on board, dose by dose, through the night.</i></sub>
      <h3>Caffeine timed for the night</h3>
      <p>Caffeinated gels are held until dark, spaced apart, and charted against your body weight, the hours of darkness and the heat of the day. The full dose list says when, where and from which bag.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/crew-sheet.png" alt="The printer-friendly crew sheet: a table of stations with best, expected and worst ETAs, cutoffs, stops, access and GPS" width="100%">
      <br><sub><i>The crew sheet: ETAs, cutoffs and access for every station.</i></sub>
      <h3>Crew sheet</h3>
      <p>A light, printer-friendly handout with ETAs, cutoffs, stops, access, drive times and GPS for each aid station. The planner also exports a single-file crew page that works with no signal.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/training-plan.png" alt="The training tab's plan: the next 14 calendar days above six weeks of plan blocks, each with a key session and distance and vert targets" width="100%">
      <br><sub><i>Training: your calendar and the six weeks ahead.</i></sub>
      <h3>A plan that knows your calendar</h3>
      <p>The next 14 days from Google Calendar, with travel and family days marked, sit above the coach's six-week plan and its key sessions. The same tab holds the course profile with the race countdown and a log of every run.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/settings.png" alt="The settings page on its connections tab, showing Strava and Oura as connected with their last sync and what each holds" width="100%">
      <br><sub><i>Settings: every data source and when it last synced.</i></sub>
      <h3>Settings and connections</h3>
      <p>One page for what the coach knows about you: athlete numbers, goals, coach notes, calendars, and the connections to Strava, Oura, Google Calendar and Claude, each with its last sync and setup steps.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/screenshots/coach.png" alt="The coach rail: flags computed locally, a readout with watch-outs and recommendations, and a chat box with suggested questions" width="100%">
      <br><sub><i>The coach rail: flags, readout and chat.</i></sub>
      <h3>Headless Claude coach</h3>
      <p>Flags computed locally, a structured readout and chat come from <code>claude -p</code> on your existing subscription, with no API key. The coach sees the same snapshots as the dashboard, and on race week the plan on your screen.</p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/screenshots/race-day-phone.png" alt="The phone race-day view showing the next station, ETA range and pick-up list" width="100%">
      <br><sub><i>Race day on a phone.</i></sub>
      <h3>Race day on your phone</h3>
      <p>A phone view at <code>#/race-day</code> shows the next station, best, expected and worst ETAs, what to pick up, and the stations after it.</p>
    </td>
  </tr>
</table>

- **Local and personal.** Runs on your laptop; your Strava and Oura snapshots and OAuth tokens never enter git.
- **Shareable, privately.** An optional Google sign-in gate gives a few invited runners their own account and data on your Mac, reached over your tailnet ([Sharing it](#sharing-it-accounts-and-google-sign-in)).
- **A race is a folder.** Everything race-specific (name, date, aid chart, cutoffs, climbs, crew rules, fueling, colour theme) lives in `races/<slug>/`. Switch races from the top bar and the whole app follows.
- **Generic mode.** With no active race the race panels hide and training is driven by `config/goals.json` (event class, horizon, phase, volume band) instead of a fixed countdown. Finished races are archived in place and stay readable.
- **Live data.** Strava, Oura and Google Calendar sync, with a one-click resync that streams progress.
- **Miles or kilometres.** One toggle in the top bar switches every figure.
- **Race-week tooling.** Tune-up (B) races and live tracking alongside the pacing, fuel, crew and phone views above.

## How it works

A top bar and four tabs, each built answer first:

- **Top bar**: the race switcher, the tabs, block week and race countdown, time since the last sync, the coach toggle, the mi/km toggle, resync and settings.
- **Today**: the coach's call for the day, the week ahead, and where you stand on volume, load and recovery. **Trends** opens from here.
- **Training**: the course (countdown and elevation profile with aid stations), the plan (14 calendar days and the agent's six weeks of `plan_blocks`), and the run log. An **other** tab in the log lists non-run activities, visible to you and the coach but never counted in load, trajectory or pacing. The course is hidden in generic mode.
- **Race**: the projected finish, the station table, the model check and the climbs.
- **Fuel**: hourly targets and the leg-by-leg plan, with caffeine, pre-race, drop bags, troubleshooting and recovery as separate sections.
- **The coach**: a rail with deterministic flags (acute:chronic load, HRV trend, RHR drift, sleep debt, block delta), the readout from a headless `claude -p` session, and the chat.

Data flows in through `npm run sync:*` scripts that write snapshots to `web/public/`; `npm run coach` computes facts from them and prompts Claude with the full context. The pre-dawn dark theme takes its accent from the race (the screenshots use the `alpine` preset). Set in Bricolage Grotesque, Archivo and Spline Sans Mono.

## Get started

```bash
cd web
npm install
npm run dev          # http://localhost:38100 (fixed port, strictPort)
```

**Node 22.18 or newer** (`engines.node` in `web/package.json`). That is not a
preference: several scripts import the app's TypeScript *directly* —
`scripts/race-config.mjs` reads `web/src/themes/visual.ts`, and
`scripts/crew-export.mjs` runs the very `projectRace()` the browser bundles —
which works because Node strips the types on load, with no build step, and has
done so unflagged since 22.18. Every source reached that way stays inside what
stripping can erase (`erasableSyntaxOnly` is set in each tsconfig), so there is
one pacing model and one theme table rather than a server-side copy of each. On
an older Node those imports throw on the first type annotation.

Traffic also runs the other way. `scripts/contracts.mjs` is the single source
for the tables all three runtimes have to agree on — the goal phases, the
physiology fields and their bounds, the race statuses, the provenance
vocabulary, the editable race keys — because neither the client bundle nor
`web/vite.config.ts` can import a `.mjs` file. `npm run contracts` projects
them into `web/src/contracts.ts`; that file is generated, committed, and
regenerated by the `predev`, `prebuild` and `pretest` hooks, and a node test
fails if the committed copy has drifted from its source. Edit the table in
`scripts/contracts.mjs` — never the generated file.

Or launch it as a Mac app — `./macos/build-app.sh` installs **Trail Train.app**
to `/Applications`: the Dock icon starts the server and opens the dashboard,
and quitting it stops the server. See `macos/README.md`.

### Pick a race (or don't)

```bash
ls races/                       # the folders you have
$EDITOR config/active-race.json # {"slug": "<folder name>"} — or {"slug": null}
```

`config/active-race.json` is gitignored: which race you are training for is a
per-machine choice, and a fresh checkout starts at `{"slug": null}` rather
than silently adopting somebody else's race.

- **Race mode** (`slug` set) — the block, countdown, course views, crew sheet
  and fuel plan all come from that folder.
- **Generic mode** (`slug: null`) — the race panels hide, and the training
  block is driven by `config/goals.json` (gitignored, like the pointer):
  ```json
  { "event_class": "100mi", "horizon_weeks": 24, "phase": "base", "volume_band": [40, 60] }
  ```
  Panel gating is live; the rolling-window block that reads `goals.json` is
  still landing, so scripts currently fall back to the most recent race
  folder when nothing is active.

A race folder holds (see `docs/PRD-modular-races.md` §5):

| file | what | committed? |
|---|---|---|
| `race.json` | name, date, timezone, distance, elevation, aid chart with cutoffs, climb windows, crew info, coach notes, sources | yes |
| `course.gpx` | the organizer's route export | yes |
| `block.json` | weekly mileage + vert targets for this build | yes |
| `nutrition.json` | fueling constants + per-station drop-bag gear | yes |
| `plan.json` | the coach agent's current 6-week plan | no |
| `result.json` | the finish, once it happens | no |
| `crew.private.json` | crew base address + emergency numbers | no |
| `build/` | generated `course.json` / `crew-base.json` | no |

Folders whose name starts with `_` are templates, never races
(`races/_fixtures/` holds the test ones).

### How a race looks

A race can recolour Trail Train; it cannot rebrand it. `race.json`'s `visual`
block picks one of five presets in `web/src/themes/presets.ts` —
`trail-train-default` (today's palette), `desert`, `alpine`, `forest`, `night` —
each a variation on the same pre-dawn identity, same token structure and same
three typefaces, changing only hue and temperature.

```json
"visual": {
  "theme_preset": "desert",
  "accent": "#e58045",
  "hero": "rim.jpg",
  "overrides": { "--panel": "#191310" }
}
```

- `theme_preset` selects the palette. Generic mode (no race) is always
  `trail-train-default`.
- `accent` is enough on its own: the pressed and washed variants
  (`--lamp-deep`, `--lamp-glow`) are derived from it.
- `overrides` sets individual tokens — any of the custom properties `:root`
  declares in `web/src/index.css` — and wins over both.
- `hero` is an image **in the race folder** (`.jpg`/`.png`/`.webp`, 8 MB cap).
  It renders behind the elevation profile in the ribbon, masked away from the
  name and the countdown. Without one, the ribbon looks exactly as it always
  has. The dev server serves it from `GET /api/races/:slug/asset/:name`, and
  only that one nominated file — nothing else in the folder is reachable.

Switching race swaps the palette in place: the resolved tokens are written
onto `:root` with a `data-theme` attribute, no reload and no re-render of any
data. Nothing is persisted — the pointer is the only state.

`scripts/visual.test.mjs` and `scripts/theme-presets.test.mjs` hold the rules:
every preset keeps body text at 4.5:1 and its accent at 3:1 against both the
page field and a raised panel, and a `visual` block that names an unknown
preset, a colour that is not a colour, a token that does not exist, or a hero
that is a path rather than a filename is refused when the folder is written.
The Mac app icon and the favicon are Trail Train's, not the race's, and never
change.

### Build the course

The Race views read a `course.json` derived from the folder's GPX: aid
stations snapped to the track, climbs detected and matched to `race.json`'s
windows, a smoothed elevation profile, and the overview-map polyline.

```bash
cd web
npm run course:build                                # the active race
npm run course:build -- --race <slug>               # a specific folder
```

It writes `races/<slug>/build/course.json` (and `build/crew-base.json` whenever
the folder has a `crew.private.json` — the race-week lodging in it is optional,
the emergency numbers stand on their own) — generated output, gitignored. The
dev server serves them at `/course.json` and `/crew-base.json`. With no active
race and no `--race`, the command lists the slugs it could have built rather
than guessing.

Aid stations are resolved to GPX waypoints by the authored `gpx_wpt` first,
then by name, then by charted mile. A station the matcher can't place
confidently warns and falls back to a distance snap — an unseen GPX from a
race site never fails the build.

### Altitude and acclimation

A course that spends its day above 10,000 ft is not the same race as one at
sea level, and the pacing model says so. `scripts/altitude.mjs` and
`web/src/race/altitude.ts` are one curve written twice — the scripts and the
Vite bundle share no module graph — and `scripts/altitude.test.mjs` loads both
and compares them constant by constant, so a change mirrored in only one file
fails the suite rather than quietly giving the planner and the crew sheet two
different races.

The curve, with its sources cited in the file header:

- **Nothing below 5,000 ft** (≈1,500 m), where submaximal endurance
  performance is still unaffected.
- **1.8 % of pace per 1,000 ft** above that, which is the middle of the
  1.5–2 % band and deliberately gentler than the ~2 %/1,000 ft VO₂max loss:
  an ultra is run well below VO₂max.
- **Your own elevation raises the threshold, never lowers it.** Set
  `physiology.home_elevation_ft` in `config/profile.json` (or in the settings
  dialog) and you only pay for what is above home. Living at 3,000 ft does not
  make 5,000 ft cost anything, and living higher than the race is not a bonus.
- **Acclimation buys back at most half of it.** Half of that benefit by day 3,
  ~90 % by day 14, on a saturating curve whose two parameters are *solved*
  from those two published anchors rather than typed in. The other half is
  structural — less oxygen in the air — and never goes away.

Where the days come from: the calendar sync's travel events. The last travel
event before race day whose destination or title matches the race location
sets `arrival_at_altitude`; with nothing matching, the default is **1 day**
(you drive up the day before), and the planner shows the number with its
source and lets you override it per race.

The penalty is applied **per segment**, from the course profile's mean
elevation between two aid stations, and scaled by a per-race `altitude_pct`
slider that works like `tech_pct` — 100 is the model as written, 0 turns it
off entirely. A race whose `features.altitude` is `false` gets no term at all
rather than a hidden one.

**Calibration.** The model check back-tests the curve against your own high
runs: activities whose mean elevation (from the cached streams) is ≥ 2,000 ft
above home, predicted versus actual. With at least five of them it suggests an
`altitude_pct`; with fewer it shows the model default and says
*uncalibrated* — a suggestion drawn from two runs would be noise wearing a
number.

### Tune-up races

A **tune-up** is a B-race folder: a 50K eight weeks out that the coach should
taper into and recover from, not a second training target. `race.json` gains
`kind: "a" | "b"` (absent means `a`) and, for a `b`, `parent_slug` — the A race
whose block it sits inside.

- **A tune-up is never `active`.** "Active" means *this is the training
  target*, and only one folder may hold it. A tune-up is `draft` before its
  date and `archived` after it, and is browsed read-only like any other
  non-active folder. The validator enforces this, so a tune-up cannot take the
  block from the A race it sits in — `kind` is the gate, not a fourth status.
  It also refuses a `parent_slug` that names no folder, names the tune-up
  itself, or names another tune-up: a B race hangs off an A race, and tune-ups
  do not chain.
- **The folder is small on purpose.** `race.json`, optionally `course.gpx` and
  a built course, optionally a result. No block, no nutrition, no plan — the
  block it is training inside belongs to the A race.
- **`weeks_out`** is counted in the A race's own timezone and rounded to whole
  weeks, so a block planned from Durango reads the same on a laptop anywhere.
  Negative means the tune-up now falls *after* race day, which the coach
  should see rather than have hidden.
- **Where it shows up.** The race switcher groups tune-ups under their A race;
  *Add tune-up…* is an action on the topline strip while the A race is loaded;
  the trajectory chart marks each one; the
  dashboard payload and the coach's facts both carry `b_races[]` from the same
  helper, so the menu, the chart and the prompt cannot describe different
  races. Opening one gives a reduced planner — station table if it has a
  course, ETAs and a goal — with crew, drop bags, pacers and night defaulted
  off.

The quick form (*Add tune-up…* on the topline strip) is `POST /api/races`: name, date, distance,
gain and an optional GPX. It derives the slug, validates the folder and builds
the course if a GPX came with it. No agent turn is involved — "run intake" is
still there for a race worth researching properly.

### Checks

```bash
cd web
npm run check:races                       # the whole harness
TRAIL_CHECK_QUIET=1 npm run check:races   # one line per section
npm run check:races -- --live             # + re-fetch a draft's sources
npm run check:races -- --no-ui            # without the browser flows
```

The regression harness for the race pipeline. Ten sections, each printing
PASS, FAIL or SKIP with a reason; any FAIL exits non-zero. The run prints its
own wall time at the end of the summary. They are ordered cheap first: a
failure in the altitude curve should show up in milliseconds, not after a
vite build.

1. **Race literals** — the grep gate. A race is a folder, so no race's name,
   short code, trailhead town or aid-station name may appear in code again.
   It scans `scripts/`, `web/src/`, `web/vite.config.ts`, `macos/`,
   `README.md` and `web/index.html`, skipping `*.test.mjs` (the retired race
   *is* their fixture) and the checker itself. A line whose first non-space
   characters open or continue a comment is history, not coupling, and prints
   as an INFO mention; every other hit fails. Two constants are listed
   exceptions in `scripts/check-races.mjs`, each named with its reason —
   `LEGACY_KNOB_SLUG` (the one-time localStorage migration target for pacing
   knobs saved before knobs were per-race) and `STYLE_REFERENCE_SLUG` (the
   hand-authored block and nutrition pair the intake planner shows its agent
   as a style reference). Add a third only by adding it there, with a reason.
2. **Folders** — every folder under `races/` validates. Drafts get draft
   semantics (a hole they declared in `unresolved[]` is allowed); active and
   archived folders must validate outright. At most one folder may be active,
   and each `block.json` / `nutrition.json` has to pass both its writer-side
   validator and the loader the client uses.
3. **Altitude curve** — the pacing penalty is monotone in elevation, in days
   at altitude and in home elevation; it still lands on the pinned points the
   model was published with (5.4 % at 8,000 ft unacclimated, 9.45 % at 12,000
   ft after three days, and the two acclimatization anchors); and the `.mjs`
   and `.ts` twins agree on every constant and on 270 sampled inputs. Pure
   arithmetic, no I/O.
4. **Tune-up folders** — PRD-v2 §3's B-race rules, exercised over
   `races/_fixtures/` used as real A races: a tune-up validates carrying no
   block or nutrition, is never `active`, needs a parent that is on disk and
   is itself an A race, cannot chain or parent itself, and lands under its A
   race with the right `weeks_out`.
5. **Tracker fixtures** — every committed page under
   `scripts/fixtures/trackers/` still parses through the registry to the
   checkpoint it was saved for, through an **injected** fetch that is
   asserted to have been called exactly once. A documented stub has to say it
   is one; an adapter with neither a fixture nor a listed reason fails here.
6. **Reference rebuild** — the archived reference race is copied to a temp
   dir with every `gpx_wpt` and its sun times stripped, then put back through
   stage 2. The matcher has to recover the waypoints from names alone, the
   snapped miles have to walk forwards, the recomputed sunrise and sunset have
   to land within five minutes of the committed pair, and not one field
   stamped `user` or `agent` may be rewritten. Nothing is written into
   `races/`, and no network call is made.
7. **Draft expectations** — the validation case in `docs/PRD-modular-races.md`
   §12, asserted against that draft folder: the station count, timezone,
   cutoff, feature flags, high point, first crew access, results host, and
   that the transcription of the organizer's image-only aid chart is still
   flagged for a human. The draft is uncommitted, so this section SKIPs with
   a notice in a fresh checkout.
8. **Crew export** — the handout (below) is rendered from a fixture race and
   checked for the one property nothing else would notice breaking: it
   references nothing outside itself, every `http(s)` string in it sits inside
   the embedded data rather than in markup, and it is under the 2 MB budget.
9. **Build and tests** — `npm run build` and `npm test`, with their tails.
10. **Browser flows** — `npm run test:ui`, the Playwright suite below, with its
   tail and its wall time. It is the only section that drives a browser, so it
   is the only one that can be turned off: `--no-ui`, or `TRAIL_CHECK_NO_UI=1`
   where nobody is there to pass a flag. Either way it reports SKIP *with the
   switch that skipped it* — a check that quietly does not run is worse than
   one that fails.

`--live` adds one thing to section 7: each source the draft cites is
re-fetched and hashed against the cached copy in its `sources/`, so an
organizer who has revised the manual, the chart or the GPX since intake shows
up as `CHANGED`. It is the only part of the harness that touches the network,
it is off by default, and it is not a re-intake — re-running the agent is what
"refresh from sources" does.

### Browser tests

```bash
cd web
npm run test:ui                    # every flow, ~30 s
npx playwright test -c tests/playwright.config.ts --headed    # watch them
npx playwright test -c tests/playwright.config.ts print.spec  # one file
```

`web/tests/` drives the real app in a real browser, one flow per spec file:

| spec | what it drives |
| --- | --- |
| `generic.spec.ts` | the dashboard with no race active, every panel, clean console |
| `switcher.spec.ts` | generic → a race → back, and an archive opening read-only |
| `review.spec.ts` | the review dialog's fill / acknowledge / save round trip |
| `race-day.spec.ts` | race-day mode's position hold (phone viewport) |
| `print.spec.ts` | what the three 3×5 cards and the crew sheet put on paper |
| `a11y.spec.ts` | all nine dialogs: role, name, initial focus, Tab trap, Escape |
| `archive.spec.ts` | the archive dialog's activity picker and its ±1-day rule |
| `offline.spec.ts` | race day with the laptop gone, and no browsed archive in it |
| `refresh.spec.ts` | refresh from sources: the diff, then Accept and Reject |
| `crew-export.spec.ts` | exporting the crew page and opening it with no network |
| `widths.spec.ts` | 320 / 390 / 768 / 1024 / 1280, four views, no sideways scroll |
| `b-race.spec.ts` | the tune-up quick form, and no agent turn behind it |
| `chat.spec.ts` | a coach turn, and the race state the browser sends with it |
| `topline.spec.ts` | the per-race action strip under the command bar, state by state |
| `add-tuneup-reentry.spec.ts` | the tune-up form's double-submit guard |
| `tuneup-fixes.spec.ts` | tune-up regressions found in review |
| `course-availability.spec.ts` | a tune-up with no GPX: no failed course fetch, no console noise |
| `network-message.spec.ts` | an unreachable dev server is reported as such, not as a corrupt race config |
| `settings-lock.spec.ts` | concurrent `PUT /api/settings` calls don't lose an edit |
| `launch-retry.spec.ts` | the test launcher's port-collision retry |

Two of them are worth knowing about before you read them.

**`print.spec.ts` does not assert on the DOM.** The printable documents are
light-paper components in a dark app, and everything that makes them come out
right lives in `@media print` — invisible on screen, which is how it rots. So
it prints the page the way a printer would (`page.pdf()` renders in print
media), rasterises each sheet with **ghostscript** and counts light pixels. A
card that has fallen back to the dark palette prints at under 20 % light
against a bar of 88 %. Without `gs` on `PATH` the section skips, loudly.

**`refresh.spec.ts` reaches no further than 127.0.0.1.** `scripts/race-intake
.mjs` really fetches a race's `links.site`, so the launcher points one fixture
race at a synthetic race website this same vite serves (`web/tests/fixtures/
site/`), and `TRAIL_FAKE_AGENT` answers the agent turn from
`web/tests/fixtures/agent/`. Everything between those two — the validation,
the course build, the merge, `diff.json`, Accept and Reject — is the real
code.

It runs against a **throwaway project root**, never your checkout.
`web/tests/launch.mjs` builds a temp directory with synthetic config, race
folders and `web/public/*.json`, starts `vite` on a free port (never 38100),
and points it there with `TRAIL_PROJECT_ROOT`. Two environment variables make
that possible, and both are inert when unset:

- **`TRAIL_PROJECT_ROOT=<absolute path>`** — the repo root every script and the
  dev server reads and writes under, instead of the checkout. One helper,
  `projectRoot()` in `scripts/lib.mjs`, is where a script gets it; the dev
  server resolves the same variable once into `PROJECT_ROOT` and uses it for
  every `/api` route *and* for `publicDir`, so the snapshots the page fetches
  and the files the API writes always come from the same place. A relative
  value is ignored with a warning. **Anything new that needs the repo root
  must call `projectRoot()`** — `scripts/project-root.test.mjs` fails the
  build if a script goes back to deriving it from its own `import.meta.url`.
- **`TRAIL_FAKE_AGENT=<file>`** — `runClaudeJson` (`scripts/agent-run.mjs`)
  resolves with that file's contents instead of spawning the `claude` CLI, so
  the agent-backed flows can be driven without a live sign-in. A missing file
  is a hard error, never a quiet fall-through to a real spawn. The dashboard's
  streaming `/api/chat` endpoint does not go through `runClaudeJson` — it
  spawns the CLI itself so it can stream — so it honours the same variable
  independently: set, it answers with the file's text through the same SSE
  path, and nothing is spawned. Global setup sets it for the whole run, so no
  test can reach a real spawn even by accident.
- **`TRAIL_FAKE_SYNC=1`** — `/api/refresh` skips the Strava, Oura and Google
  Calendar sync steps, so a test can never hit a real account. The launcher sets
  it unconditionally and refuses to start vite without it.
- **`TRAIL_CREW_SHELL=<file>`** — the prebuilt single-file crew shell the crew
  export renders into, instead of running `vite build` per request. The suite
  builds it once from the checkout's `web/` (~25 ms) and passes it down, since
  a temp project root has no `crew.html`, no vite config and no
  `node_modules` to build one with.
- **`TRAIL_TEST_FIXTURES=1`** — serves `scripts/fixtures/` at `/__fixtures__/`
  and appends one extra tracker adapter that claims URLs by that *path*. It is
  what lets the race-day flow poll a real HTTP route instead of a
  volunteer-run timing site. That adapter re-uses the real OpenSplitTime
  parser (a double that parsed differently would be worth nothing) but reports
  its `source` as `"fixture"`, never as the platform it stands in for. Unset —
  every real run, every `npm run build`, every `node --test` — it is not in
  the registry at all and the product behaves exactly as it did before the
  flag existed.

The fixtures are synthetic by construction and stay that way:
`scripts/ui-fixtures.test.mjs` greps every committed fixture — and the
generated snapshots — for anything shaped like an e-mail address, a phone
number, a street address or a real host, and fails on a match. The dashboard
snapshots are generated at launch rather than committed, because every panel
is a function of "how long ago"; a frozen snapshot would read as months stale
within a year. Race folders live under `races/_fixtures/`, which `listRaces`
skips, so they are never a race the app can open.

### Athlete profile

The agent uses your name, location, local trail names and the title words you
give your long runs (`long_run_name_patterns`) in its prompts and in Strava
classification. The race planner uses the `physiology` block: `body_kg` drives
every mg/kg caffeine figure and `long_run_ref_mi` is the distance the pacing
fit is read at (your own long-run regime, not the race distance). All of it is
yours rather than any race's, so a race folder can be shared without it. Copy
the example and personalize — this file is gitignored:

```bash
cp config/profile.example.json config/profile.json
$EDITOR config/profile.json
```

The physiology numbers are also editable in the dashboard's ⚙ settings page, on its Athlete tab.
Leave them out and the plan still builds, against impersonal defaults (75 kg,
20 mi) it tells you it is using. Race-week lodging and emergency numbers are
NOT here — they live in `races/<slug>/crew.private.json`.

## Data sources

The dashboard initially shows empty states. Connect each data source:

### Strava

Uses [r-huijts/strava-mcp](https://github.com/r-huijts/strava-mcp)'s OAuth
config at `~/.config/strava-mcp/config.json`. Once you've authorized the
strava-mcp client there:

```bash
npm run sync:strava
```

Writes `web/public/strava.json` (runs) and `web/public/cross-train.json`
(everything else) for the dashboard to read. A second sync,
`npm run sync:streams`, fetches and caches altitude streams for recent runs
and writes `web/public/climbs.json`, which feeds the race view's
training-climbs-vs-race comparison. Only runs feed the metrics;
non-run activities surface in the log's "other" tab and in the coach
agent's context.

### Oura

Personal Access Tokens are deprecated — Oura now requires OAuth2.

1. Register an app at <https://cloud.ouraring.com/oauth/applications>:
   - Redirect URI: `http://localhost:5174/oura-callback`
   - Scopes: `daily heartrate tag personal`
2. Save credentials to `~/.config/oura/config.json`:
   ```json
   {
     "clientId": "...",
     "clientSecret": "...",
     "redirectUri": "http://localhost:5174/oura-callback"
   }
   ```
3. Authorize once:
   ```bash
   npm run auth:oura
   ```
4. Pull data anytime:
   ```bash
   npm run sync:oura
   ```

### Google Calendar

The agent uses your calendar for schedule realism — travel days, races,
work blocks, appointments. Setup mirrors Oura's OAuth dance:

1. Enable the Calendar API for your GCP project:
   <https://console.cloud.google.com/apis/library/calendar-json.googleapis.com>
2. Configure the OAuth consent screen (External), then publish it so its
   status reads "In production". Left in "Testing", Google expires the
   sign-in every 7 days. Publishing needs a home page and a privacy policy
   link on the Branding page; this repository and its `PRIVACY.md` will do.
   Leave the logo empty, or Google asks for verification.
3. Create an OAuth 2.0 Client ID (Web application):
   - Redirect URI: `http://localhost:5174/google-callback`
   - Scope: `calendar.readonly`
4. Save the client credentials to `~/.config/google/config.json`:
   ```json
   { "clientId": "...", "clientSecret": "...", "redirectUri": "http://localhost:5174/google-callback" }
   ```
   (or export `GOOGLE_CAL_API_CLIENT_ID` / `GOOGLE_CAL_API_CLIENT_SECRET` as
   env vars, e.g. in `~/.keys` sourced by your shell — either works)
5. Authorize once (writes tokens to `~/.config/google/tokens.json`):
   ```bash
   npm run auth:google
   ```
6. Pull events anytime:
   ```bash
   npm run sync:google
   ```

Events are classified locally (race / travel / appointment / training /
work / other) and the upcoming 14 days are surfaced to the agent so it
won't propose a key session on a day you're flying.

## The coach

### Claude coach (headless agent)

Uses your local Claude Code CLI (`claude -p`) via your existing subscription —
**no API key needed**. Same pattern as
[agent-trade](https://github.com/scalefreegan/agent-trade)'s `claude_wrapper.py`.

```bash
npm run coach
```

Reads `strava.json` + `oura.json`, computes deterministic facts, prompts
Claude with full data context, and writes `web/public/coach.json` (summary,
watch-outs, recommendations, and 6 weeks of `plan_blocks` with key sessions).

### What the coach knows on race week

Every chat turn carries a compact **race-state block** built in the browser
from the planner you are looking at: the goal and its projected finish, the
per-station expected ETAs, the knob settings, a fuel and caffeine summary,
whether the block is stale or the review still has holes, and the last
checkpoint once race day has started. It is sent with the request rather than
read from disk on purpose — those numbers are recomputed on every knob drag
and never written anywhere, and a server-side fallback would answer about the
active race while you are looking at a different one.

Generic mode sends no block at all. The server validates the shape and caps
its size (it is a trust boundary — `/api/chat` is a local HTTP endpoint), and
logs what the block cost in tokens against the turn budget, since it is the
one part of the system prompt that grows with your plan *and* is re-sent on
every turn of the thread.

## Persistent agentic state

State is split in two: what is true about the **athlete** stays in
`web/public/state.json` (gitignored, v3), and what is true about a **race**
lives in that race's folder under `races/<slug>/`.

`state.json` (v3):

- **agent_notes** — running list of observations the coach has made and
  wants to remember (capped at 30, newest kept).
- **preferences** — athlete-set rules (training philosophy, weekly rest
  day, fueling target, heat threshold, coach context sections and dated
  temporary constraints). Agent reads them and may only APPEND context.

The race side is the folder table under **Setup → Pick a race**.

`state.json` is bootstrapped from defaults the first time `sync-strava` or
`coach` runs. A v2 file (race + block + plan_blocks inside state.json) is
migrated on first load: it is copied to `web/public/state.v2.backup.json`
first — the split refuses to run if that backup cannot be written — and the
race data is written into the folder, never overwriting a file already there.
After that the files are the source of truth — edit them directly to change
block targets, preferences, etc. `coach.mjs` merges agent updates atomically
(write-then-rename) so a malformed agent response can never corrupt state;
plan_blocks land in the active race's `plan.json`, or `config/generic-plan.json`
when no race is active.

## Weather

`sync-strava` calls Open-Meteo's free historical archive for each activity
(no key, hourly resolution) to get `temp_min_c / temp_max_c / temp_avg_c /
apparent_avg_c / humidity_avg` during the run window. Cached to
`~/.cache/trail-train/weather.json` so re-syncs don't re-hit the API. The
agent uses these to flag heat exposure (≥24 °C / 75 °F = "hot run") and
suggest acclimation work — which matters as much as the race's own heat
profile in `race.json`. Skip with `--no-weather` if you ever need to.

## Live resync

The top bar's **resync** button POSTs to `/api/refresh`, which runs the
sync scripts sequentially and streams progress via SSE. The chat input in
the coach rail hits `/api/chat`, which spawns a fresh `claude -p` for each
turn with the full conversation history + the latest snapshots in scope.
Both endpoints are dev-only Vite middleware.

```bash
npm run sync:all     # strava + oura + google calendar
npm run coach        # regenerate readout + plan
```

## Race day on your phone

`#/race-day` is the phone view: race-local now, elapsed (or a countdown
before the gun), the next station with its best/expected/worst ETA and
cutoff margin, what to pick up there from the fuel plan, the drop-bag
contents, the crew drive with a leave-by time, and the two stations after
that. Same projection the planner and the printed cards use, so the numbers
agree. Tap **just left…** or type a mile if the clock has drifted from where
you actually are. To reach it from a phone on the same Wi-Fi, start the
server with `cd web && npx vite --host` and open
`http://<your-laptop's-LAN-IP>:38100/#/race-day` — but `--host` alone only
serves the page: the state-changing endpoints pin both `Origin` and `Host`
to loopback and will 403 from the LAN. Name the origin you are allowing, and
only that one, in `TRAIL_ALLOWED_ORIGINS` (comma-separated exact origins, no
wildcard, read at startup — restart to change it):

```bash
cd web
TRAIL_ALLOWED_ORIGINS=http://192.168.1.42:38100 npx vite --host
```

Unset — the default — nothing changes and the server stays loopback-only.
Only do this on a network you trust: this way there is no sign-in, so anyone
on that Wi-Fi who knows the port can drive the dashboard. Sign-in comes with
the accounts gate ([Sharing it](#sharing-it-accounts-and-google-sign-in)),
which is reached over the tailnet, not the LAN. A reload with the
laptop asleep or out of range falls back to the last race payload and
course profile this phone loaded, labelled as such; that cache is
`localStorage`, **not** a service worker, so the *first* load of the day
still needs the server reachable.

### On your tailnet

For standing access from your own devices, away from home included, serve
the dashboard to your private tailnet with Tailscale instead of `--host`.
The server stays on loopback; `tailscale serve` terminates HTTPS and proxies
to it:

```bash
tailscale serve --bg --https=38100 http://localhost:38100
```

Then name that exact origin in `TRAIL_TAILNET_ORIGINS`, in the shell or in
the gitignored repo-root `.env.local` (which is what Trail Train.app's server
sees), and restart the server:

```bash
TRAIL_TAILNET_ORIGINS=https://<mac>.<tailnet>.ts.net:38100
```

Same rules as `TRAIL_ALLOWED_ORIGINS`: comma-separated exact origins, no
wildcard, read at startup. This way there is no sign-in, so every device on
your tailnet can drive the dashboard. For Google sign-in and an account per
person, put the gate in front instead
([Sharing it](#sharing-it-accounts-and-google-sign-in)). Either way, do not
use `tailscale funnel`, which would put it on the public internet.

### Live tracking and the manual checkpoint

Race day can follow the timing company instead of the clock. Put the race's
tracker page in `race.json`:

```json
"tracking": { "url": "https://www.opensplittime.org/events/<event>/spread", "bib": "412", "name": "Last, First" }
```

Intake fills the URL when it can find one; the bib and name are editable on
the review screen. `GET /api/races/:slug/tracker` then polls the matching
adapter with a 60-second cache, and the race-day page polls that while it is
open (backing off on failure). **Nothing polls on its own** — there is no
timer, no warm-up, no prefetch. A background poller would hammer a
volunteer-run timing site for a page nobody is looking at.

| platform | support | how |
|---|---|---|
| **OpenSplitTime** | real | its "spread" view is one server-rendered table, one row per entrant, one column per station — the first GET carries every split, so there is nothing to drive |
| **MAProgress** | documented stub | `app.maprogress.com` renders from a SignalR websocket *after* load, so the first response carries no checkpoint at all. The adapter says so with a tagged `unsupported` error rather than returning nothing and looking broken |
| **UltraLive** | next | not written yet |

Adding one is a file in `scripts/trackers/` exporting `matches(url)` and
`fetchLastCheckpoint(req, fetchImpl)`, registered in
`scripts/trackers/index.mjs`. The fetch is **injected** all the way down, so
every adapter test parses a committed page from `scripts/fixtures/trackers/`
and nothing in the suite touches a tracker. `check:races` re-parses those
pages on every run, and fails if an adapter arrives with neither a fixture
nor a stated reason for having none.

**The manual checkpoint outranks the tracker.** Tap a station and give a time
— "passed Slabtown at 14:20" — and that becomes the hold. The rule is by
*observation time*, not by source: whichever of the two was seen later wins,
so a tracker that catches up past your typed time takes over again on its
own, and one that is stuck at a station you left an hour ago does not. Both
feed the same pure helper (`checkpointHold()`), which is also what the crew
page's updater runs — so the projection on the phone, on the crew's sheet and
on the planner is one model, not three.

## The crew page

Your crew will be in a canyon with no signal, reading a phone. So the crew
handout is **one HTML file** — no network, no fonts, no sibling assets — that
they open from Files, AirDrop or a text message and that keeps working with
airplane mode on.

```bash
cd web
node ../scripts/crew-export.mjs --race <slug>          # races/<slug>/build/crew-<date>.html
node ../scripts/crew-export.mjs --race <slug> --knobs knobs.json --out ~/Desktop/crew.html
```

or press **export crew page** in the planner, which does the same thing at the
knobs currently on screen and downloads the result.

What is in it: every station with its best / expected / worst ETA at the
current goal and its cutoff margin, the crew stops flagged with drive times
and directions, what to hand over at each one from the fuel plan, drop-bag
contents, emergency contacts, the race's crew rules, an inline SVG course
profile and map, and a **checkpoint updater** — type "passed Tin Cup at 14:20"
and the whole sheet re-projects, locally, in the file, with no server. There
is a print stylesheet, because half of crewing is done off paper.

The numbers are computed by importing the very modules the browser bundles
(`projectRace`, `planFuel`, `nightWindow`, `checkpointHold`), type-stripped by
Node — there is deliberately no server-side copy of the pacing model to drift
from the planner's. `web/crew.html` is a second Vite entry inlined to a single
file; `scripts/crew-export.mjs` injects the race's data into its
`<script id="crew-data">` block and refuses to write anything over **2 MB**.
`scripts/check-races.mjs` re-exports a fixture race on every run and fails if
the document references *anything* outside itself.

## Sharing it: accounts and Google sign-in

Trail Train can be shared with a few other runners, each with their own
data, while it keeps running on your Mac. It is off until you write its
config. Without `~/.trail-train/gate.json`, `npm run dev` and Trail
Train.app behave exactly as described above.

What turning it on does (the design is in
[`docs/PRD-accounts.md`](docs/PRD-accounts.md)):

- **A gate sits in front.** `gate/` takes port 38100 and signs people in
  with Google. Everything else is passed through to that person's own copy
  of the app: one Vite process each, started on first use and stopped with
  the gate.
- **One app and one data folder per person.** A friend's races, profile,
  snapshots and plan live in `~/.trail-train/users/<id>/root/`. Their
  Strava, Oura and Google Calendar tokens live in
  `~/.trail-train/users/<id>/secrets/`, and they connect those from the
  browser with **Connect** buttons. Their code is your checkout's (the
  folder symlinks to it), so they always run what you run.
- **Your data doesn't move.** Your app still runs against this checkout and
  your machine-level tokens in `~/.config/`, now on port 38110 behind the
  gate. You sign in too, on localhost included.
- **Invite-only.** Only the emails in `gate.json` get in. Anyone else who
  signs in with Google is told to ask you for access.
- **Tailnet-only.** Friends reach it through Tailscale machine sharing and
  `tailscale serve`. Nothing is exposed to the public internet. Never use
  `tailscale funnel` for this.
- **A daily AI allowance.** Coach, chat, intake and plan runs all spend
  *your* Claude account (`claude -p`). Each invited person gets a few runs a
  day (`defaultDailyAgentRuns`, 10 unless you change it), counted per
  `claude` start, retries included. Past that the app says "Today's AI
  allowance is used up — it resets at midnight." Your own runs are
  uncapped.
- **A storage limit.** Each invited person's folder may hold 1 GB, so
  nobody's uploads, races and syncs can fill your disk. Past it, uploads,
  new races, race builds and resyncs are refused with a message to ask you
  for more room; edits to what is already there keep working. Set
  `TRAIL_ROOT_QUOTA_MB` in the gate's environment to change it for everyone.
  Your own folder has no limit.
- **Sign-out keeps the browser's copy.** What the app keeps in the browser
  (coach chat, drafts, race-day position, offline race copies) stays after
  signing out, so the same person comes back to it. It is wiped when a
  *different* Trail Train person signs in on that browser. Nothing kept is
  shown before the gate has said who is signed in. The one exception is a
  tab the gate has already confirmed that same person in: a race-day reload
  there opens with no signal. On a shared or borrowed computer, clear the
  site's data in the browser after signing out.

### Setting it up

**1. Install the gate.** It has its own `package.json`. Node 22.18 or
newer is required:

```bash
cd gate && npm ci      # web/ needs its usual `npm ci` too
```

**2. Write `~/.trail-train/gate.json`.** The gate creates the folder (mode
700) on first start, and if the file is missing it refuses to start and
prints a template. Fill it in like this (mode 600 is plenty):

```json
{
  "googleClientId": "<client-id>.apps.googleusercontent.com",
  "owner": "<you>@gmail.com",
  "origins": ["http://localhost:38100", "https://<mac>.<tailnet>.ts.net"],
  "defaultDailyAgentRuns": 10,
  "users": [
    { "email": "<friend>@gmail.com" },
    { "email": "<another-friend>@gmail.com", "dailyAgentRuns": 5 }
  ],
  "port": 38100,
  "ownerPort": 38110
}
```

- `googleClientId`: the Web client from step 3. Sign-in only verifies the
  ID token against Google's public keys, so no client secret goes here.
- `owner`: your Google address. It is always allowed, maps to this checkout,
  and has no cap.
- `origins`: every exact URL the app is opened at. Keep
  `http://localhost:38100`, which Trail Train.app opens and health-checks.
  The gate refuses any host not listed here.
- `connectOrigin` (optional): the origin Strava, Oura and Google send
  people back to after **Connect**, so it is the one redirect address you
  register with them (steps 3–5). It must be one of `origins`, and an
  `https` one other people can reach: the gate refuses a `localhost` or
  plain `http` one, since every Connect would then go to that person's own
  machine. Left out, it
  is the first `https` one, your tailnet URL (Strava, which always accepts
  localhost, stays on localhost if you press Connect there). Pressing
  Connect anywhere else, say on the Mac itself at `localhost`, goes through
  `connectOrigin` and then back to where you started, so **that browser
  must be able to open the tailnet URL**: the Mac has to be on your tailnet
  with `tailscale serve` running (step 6).
- `users`: the invited people. `dailyAgentRuns` overrides the default for
  one person, and `0` turns their AI runs off.
- `port` / `ownerPort`: leave these at the defaults shown (and you can
  leave them out). The Mac app expects 38100.

The gate checks the file strictly and lists every problem at once. Once it
is running, it picks up an edit on the next request, with no restart. If an
edit doesn't pass the check, the gate keeps the last good version and logs
why.

**3. Google Cloud.** Use a client of type *Web application* in your
project. The one you made for Calendar works and keeps everything in one
place.

- **Authorized JavaScript origins:** `http://localhost`,
  `http://localhost:38100` and `https://<mac>.<tailnet>.ts.net`. Google
  wants both localhost entries for a localhost port.
- **Sign-in needs no redirect URI.** The Google button returns the ID token
  to the page.
- **Calendar from the browser:** under *Authorized redirect URIs*, add
  `https://<mac>.<tailnet>.ts.net/__gate/connect/google/callback`. Add it on
  the client in `~/.config/google/config.json`, because the gate's Connect
  flows use your app credentials.
- **Test users:** while the consent screen's publishing status is
  *Testing*, add each friend under *Audience → Test users*, or Google turns
  them away. As with yours, their Calendar grant then lapses every 7 days.

**4. Strava.** Friends authorize your Strava API app
(<https://www.strava.com/settings/api>):

- Set **Authorization Callback Domain** to `<mac>.<tailnet>.ts.net`.
  `localhost` is always allowed besides it, so your own
  `strava-mcp` / CLI authorization keeps working.
- A new app has an athlete capacity of 1 ("Single Player Mode"). Upgrade it
  to 10 from the API Settings dashboard. Going past 10 means submitting the
  app for Strava's review, and no further athlete can connect until it's
  reviewed.

**5. Oura.** In your app at
<https://cloud.ouraring.com/oauth/applications>, add the redirect URI
`https://<mac>.<tailnet>.ts.net/__gate/connect/oura/callback` next to the
existing localhost one.

**6. Tailscale.** Serve the gate to your tailnet over HTTPS. It stays on
loopback, and `tailscale serve` terminates TLS and proxies to it:

```bash
tailscale serve --bg http://localhost:38100     # → https://<mac>.<tailnet>.ts.net
tailscale serve status                          # the exact origin to put in gate.json
```

Then share the Mac with each friend from the
[Machines](https://console.tailscale.com/admin/machines) page of the admin
console (**Share…**). They need their own Tailscale account, and they reach
the Mac only by its full name, `<mac>.<tailnet>.ts.net`. If you already
serve the plain dashboard on `--https=38100` (see [On your tailnet](#on-your-tailnet)),
that origin, `https://<mac>.<tailnet>.ts.net:38100`, works too. Whichever
you use, list it in `origins` and in the Google, Strava and Oura settings
exactly as `tailscale serve status` prints it. The gate passes `origins` to
every app it starts, so `TRAIL_TAILNET_ORIGINS` isn't needed behind it.

**7. Start it.** Quit and reopen Trail Train.app. With `gate.json` present
it runs the gate instead of vite (see [`macos/README.md`](macos/README.md)).
Or, from the repo root:

```bash
node gate/server.mjs        # not `npm start`, so a TERM reaches the gate itself
curl http://localhost:38100/__gate/health    # → Trail Train gate: ok
```

Open <http://localhost:38100>, sign in with your own Google account, and
your dashboard is where it was. The gate's own output is in
`~/Library/Logs/TrailTrain.log` (or the terminal), and each person's app
logs to `~/.trail-train/logs/<id>.log`, yours to `owner.log`.

### Inviting someone

1. Add `{ "email": "<friend>@gmail.com" }` to `users` in `gate.json`. The
   gate picks it up without a restart.
2. Share the Mac with them on Tailscale (step 6). While the consent screen
   is in Testing, also add them as a Google test user (step 3).
3. Send them `https://<mac>.<tailnet>.ts.net`. Their first sign-in creates
   their account and an empty folder, and opens on Today. There is no
   setup wizard: Today points them at **Settings → Connections → Strava**,
   which is step one (**Connect Strava**, then **resync** from the top
   bar, and the coach writes its first readout). Oura and Google Calendar
   are optional, with **Connect** buttons on the same page.

An account belongs to a Google identity, not to an address. If they later
change the address on that Google account, update `gate.json` to match.

Each address is pinned to the first Google account that signs in with it,
yours included. A different Google account presenting the same address is
refused with "this email is already linked to another Google account — ask
the owner", and the gate's log names that account's `sub`. To move or reset
a pin, quit the app (or stop the gate) first, since the gate keeps
`~/.trail-train/users.json` in memory while it runs. Then either rename the
entry's key (the old `sub`) to the new `sub`, which hands the account and
its data to the new Google account, or delete the entry, which lets the next
Google account that signs in with the address start a fresh account.

### Removing someone

Take their entry out of `users`. That is immediate: their next request
fails, every session they have on every device ends, and their app process
is stopped. Then revoke the Tailscale share, and remove them as a Google
test user if you added one.

Their data stays in `~/.trail-train/users/<id>/` (their id is next to their
email in `~/.trail-train/users.json`), so adding them back restores
everything. To delete it for good, quit the app (or stop the gate) first,
since the gate keeps `users.json` in memory while it runs. Then delete
`users/<id>/`, `logs/<id>.log` and their entry in `users.json`. Deleting
their tokens here doesn't revoke what they granted. They can do that from
Strava's, Oura's and Google's own account settings.

## Safety & backups

Anything that's *not* in git lives only on your laptop and would be lost if it
dies. Three layers of safety:

**1. Tagged clean release on the remote.** `v0.1.0-rc.1` is an annotated tag
at the first scrubbed snapshot, and it lives on `origin` — pull it back any time:
```bash
git fetch --tags
git checkout v0.1.0-rc.1
```

**2. Local snapshot backups.** One command copies your personal data
(Strava + Oura + coach snapshots, athlete profile, OAuth credentials) to a
timestamped, mode-0700 directory outside the repo:
```bash
npm run backup           # writes ~/Documents/trail-train-backups/<YYYY-MM-DD-HHmm>/
npm run restore:list     # list available backups
npm run restore          # restore the most recent (snapshots + profile only)
node ../scripts/restore.mjs --oauth                    # also restore OAuth tokens
node ../scripts/restore.mjs --from 2026-05-26-1430     # pick a specific backup
node ../scripts/restore.mjs --gate                     # also the accounts gate's home
node ../scripts/restore.mjs --gate --oauth             # …and invited people's tokens
```
Keeps the last 10 by default (`--keep N` to change), prunes older. OAuth
files are written mode 0600. Wire into `launchd` / `cron` for automatic
recurring backups.

With accounts on ([Sharing it](#sharing-it-accounts-and-google-sign-in)),
the backup also takes `~/.trail-train`: `gate.json`, `users.json`, and each
invited person's whole data folder and tokens, all treated as sensitive. It
leaves out `sessions.json`, because a restored copy would bring back
sign-ins ended since, and people simply sign in again. It also leaves out
`logs/` and the caches. Restore never touches the gate's home unless you pass
`--gate`, so rolling back your own snapshot doesn't roll back everyone else's.
Quit Trail Train first, and check `gate.json` afterwards: it comes back as it
was, so anyone you removed since is invited again.

**3. Recovery flow if everything is lost.** All personal data is reproducible
from the original sources:
```bash
git clone git@github.com:scalefreegan/trail-train.git
cd trail-train/web && npm install
cp ../config/profile.example.json ../config/profile.json   # then personalize
# restore OAuth tokens from your backup OR re-auth from scratch
npm run sync:all && npm run coach
```

## Data privacy

Personal Strava + Oura snapshots are gitignored. The OAuth tokens live in
`~/.config/{oura,strava-mcp}/` outside the repo. Nothing personal lands in
git. With accounts on, everyone else's data and tokens live under
`~/.trail-train/` (mode 700), also outside the repo; [`PRIVACY.md`](PRIVACY.md)
says what is kept and how someone is removed.

## Tech

React 19 · Vite · TypeScript · Motion · headless `claude -p`.

## License

[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). You may use, change and share Trail Train, but if you distribute it or run a changed version as a network service, you must offer its users the complete source under the same license.
