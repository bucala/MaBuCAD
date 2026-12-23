<div align="center">

<img src="public/mabucad-icon.png" alt="MaBuCAD logo" width="120" height="120" />

# MaBuCAD

### Parametric 3D/2D CAD for the Windows desktop

History-based feature modelling, a constraint-driven 2D sketcher, and a real OpenCASCADE
B-Rep kernel — in the spirit of the mainstream CAD tools, running native on Windows 11 via
Tauri.

<br />

[![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?style=for-the-badge&logo=tauri&logoColor=white)](https://tauri.app)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Three.js](https://img.shields.io/badge/Three.js-r185-000000?style=for-the-badge&logo=three.js&logoColor=white)](https://threejs.org)
[![Rust](https://img.shields.io/badge/Rust-stable-000000?style=for-the-badge&logo=rust&logoColor=white)](https://rustup.rs)
[![OpenCASCADE](https://img.shields.io/badge/OpenCASCADE-WASM-CC6600?style=for-the-badge)](https://replicad.xyz)

![Platform](https://img.shields.io/badge/platform-Windows%2011%20x64-0078D6?logo=windows&logoColor=white)
![License](https://img.shields.io/github/license/bucala/MaBuCAD)
![Last commit](https://img.shields.io/github/last-commit/bucala/MaBuCAD)
![Repo stars](https://img.shields.io/github/stars/bucala/MaBuCAD?style=social)

<br />

[**Features**](#-features) &nbsp;•&nbsp;
[**Screenshot**](#-screenshot) &nbsp;•&nbsp;
[**Architecture**](#-architecture) &nbsp;•&nbsp;
[**Getting started**](#-getting-started) &nbsp;•&nbsp;
[**Formats**](#-supported-formats) &nbsp;•&nbsp;
[**Roadmap**](#-roadmap) &nbsp;•&nbsp;
[**Changelog**](./CHANGELOG.md)

</div>

---

## ✨ Features

<table>
  <tr>
    <td width="33%" valign="top">

### 🧩 Parametric feature tree

Every feature (sketch, extrude, fillet, pattern…) is a step in an ordered, replayable
history — rollback, suppress, rename, reorder by dragging the rollback bar, undo/redo, all
live in the Feature Manager tree. Undo is gesture-aware: dragging a view, a note or a
dimension label costs exactly one undo step, not one per pointer frame. Ordinary selection
keeps your chosen manager tab; an explicit command opens Properties and returns to the
previous tab when finished.

  </td>
  <td width="33%" valign="top">

### ✏️ Constraint-based sketcher

Line/rectangle/circle/arc/spline/construction/point, trim, fillet, offset, mirror,
linear/circular pattern, 10 geometric relations and smart/ordinate dimensioning, solved by a
damped-Newton solver that reports live degrees of freedom. Smart Dimension follows an
Inventor-style propose-then-commit flow, and dragging a point suggests
coincident/tangent/midpoint relations live ("constrains smart") — both shown as a preview
until you commit to them. Relations work select-then-apply or apply-then-select, either
order; a length dimension can be switched between Horizontal/Vertical/Aligned from its
right-click menu without re-adding it; and selected geometry gets a real halo highlight, not
just a colour swap. Length dimensions have two endpoint arrows, extension lines and a
connecting leader when their text moves beyond the measured span. Angle dimensions have a
real arc and arrows, with a connecting leader outside the measured sector.

  </td>
  <td width="33%" valign="top">

### 🧱 Real B-Rep kernel

Solids are genuine OpenCASCADE boundary representation, compiled to WebAssembly and driven
through [replicad](https://replicad.xyz) — not a triangle soup, which is what makes fillet,
shell and exact STEP export possible at all. Rebuilds resume from a content-addressed
prefix cache: editing a late feature replays only the tail of the history, and a no-change
rebuild costs little more than re-meshing the result.

  </td>
  </tr>
  <tr>
    <td width="33%" valign="top">

### 🛠️ A full PartDesign set

Extrude/Cut, Revolve/Cut, Sweep/Cut (straight or spline path), Loft, a Hole Wizard driven by
real Autodesk clearance/tap-drill tables — Simple, Clearance, Tapped or Taper Tapped (NPT),
with a real Counterbore/Spotface/Countersink seat and an actual conical drill point on a
blind hole — Fillet, Chamfer, Shell, Draft, Rib, Linear/Circular Pattern, Mirror and
reference geometry. Sketches go on the origin planes, on offset reference planes, or flush
on any flat face of the body, and features follow when a plane's offset changes.

The **Assembly** document places saved parts as components: move and rotate them with a
gizmo or exact values, ground or float them, and relink a part file that has moved. Mates
(coincident, concentric, parallel, distance, angle, lock) hold them together, and moving one
takes the rest along. Interference finds components that overlap, STEP export keeps the
assembly structure, and a drawing can show the assembly with its parts list and
item balloons, printed or saved to PDF at true size.

  </td>
  <td width="33%" valign="top">

### 🎯 Selections that stay put

Pick edges, faces and axes right on the model for Fillet, Chamfer, Shell, Draft, patterns,
Mirror and Up To Surface. A pick is stored by the feature and sketch entity that made the
face, so it survives resizing, cuts and reordering, and a sketch on a face moves with the
face. A pick that is really gone is reported, never guessed.

  </td>
  <td width="33%" valign="top">

### 🔄 STEP / STL interchange

STEP exports the active model's exact B-Rep. STL exports a binary mesh for manufacturing
and 3D printing. Imports become features with geometry embedded in the saved
`.mabucad` document.

  </td>
  </tr>
  <tr>
    <td width="33%" valign="top">

### 🎨 Three skins, five accents

Light, Gray or Dark, each re-tinted live by any of five accent colours (or the original
Fluent blue) via `color-mix()`, plus Model Colour / Model Edge Colour overrides — all
gathered into their own Settings ▸ Colours tab.

  </td>
  <td width="33%" valign="top">

### 🪟 Windows 11 native

Tauri 2 shell with the real caption bar, Snap Layouts, per-monitor DPI and a translucent
Mica backdrop — Fluent 2 design tokens throughout, not an imitation.

  </td>
  <td width="33%" valign="top">

### 🧪 A real regression suite

Playwright covers sketching, extrusion, drawing projections, document round trips and
closing a modified tab. Vitest exercises the sketch solver, document state and the real
WASM kernel. Rust tests cover native file access and safe replacement on save.

  </td>
  </tr>
  <tr>
    <td width="33%" valign="top">

### 🌍 9 languages

A language switcher for English, Slovak, Czech, German, French, Italian, Spanish, Russian
and Chinese. English and Slovak are fully translated today — including every ribbon hover
tooltip and the three manager dock panels (Sketch, Inspect, Properties); the rest fall
back to English string-by-string until translated. A unit test pins the Slovak
dictionary's coverage of the ribbon and feature catalog, so a new command can't ship
with a silent gap.

  </td>
  <td width="33%" valign="top">

### 🧭 Real 3D Navigation controls

Zoom-to-cursor, ViewCube visibility, origin indicator and XYZ axis labels — all genuinely
wired to the viewport, not decorative checkboxes.

  </td>
  <td width="33%" valign="top">

### 💾 Save, close & recover

Save confirms the destination the first time you save a file opened in Windows. Closing
a modified tab or the app offers to save, close without saving, or cancel. Enable Autosave
to keep a recovery snapshot for each modified document. Restore Autosave opens a separate
tab without adopting an existing file's path.

  </td>
  </tr>
  <tr>
    <td width="33%" valign="top">

### ⌨️ Rebindable keyboard shortcuts

Settings ▸ Shortcuts lets you rebind actions such as New (`Ctrl+N`), Open (`Ctrl+O`),
Save (`Ctrl+S`), Save As (`Ctrl+Shift+S`) and Import (`Ctrl+Shift+O`). Delete, Hide/Show,
Undo and Redo can also be rebound.

  </td>
  <td width="33%" valign="top">

### 🖼️ Custom viewport backgrounds

Settings ▸ Colours ▸ Viewport Background: solid colour, a gradient from centre or bottom
with an intensity slider, or an uploaded image with its own opacity slider — on top of the
existing theme-matched default.

  </td>
  <td width="33%" valign="top">

### 🪲 Debug Mode

An opt-in diagnostic log (Settings ▸ General) that captures uncaught errors, unhandled
rejections, console warnings and rebuild failures to a plain-text file next to the
installed executable — attach it when reporting a problem.

  </td>
  </tr>
</table>

---

## 📸 Screenshot

<div align="center">

<img src="assets/screenshots/app-ui.png" alt="MaBuCAD application UI" width="90%" />

<sub>A mounting plate built from four features — a sketched profile, an extrude, a
Hole Wizard bolt pattern and a fillet — shown in the Feature Manager tree.</sub>

</div>

---

## 🏗️ Architecture

```
┌───────────────────────────────────────────────────────────┐
│ Tauri (Rust)      native window, Mica backdrop, scoped     │
│                   read/write file commands for interchange │
├───────────────────────────────────────────────────────────┤
│ React UI          ribbon, feature tree, property manager,  │
│   └── Zustand     sketch panel, status bar — one store per │
│                   concern (document, sketch, geometry,     │
│                   viewport, settings)                      │
├───────────────────────────────────────────────────────────┤
│ Viewport          react-three-fiber, frameloop="demand",   │
│                   CAD navigation (orbit/pan/zoom), a       │
│                   viewcube, B-Rep edge overlay drawn        │
│                   separately from the shaded triangulation │
├───────────────────────────────────────────────────────────┤
│ Sketch solver     damped Newton over constraint/dimension  │
│                   residuals; sparse finite-difference      │
│                   Jacobian; DOF from its rank               │
├───────────────────────────────────────────────────────────┤
│ Geometric kernel  OpenCASCADE compiled to WASM (replicad), │
│                   lazy-loaded on first feature; the whole  │
│                   document rebuilds from feature history   │
│                   on every change, not incrementally       │
└───────────────────────────────────────────────────────────┘
```

<details>
<summary><b>🔍 Key engineering decisions</b></summary>

<br />

- **The whole document rebuilds from feature history on every change** — `kernel/rebuild.ts`
  replays every feature above the rollback bar into one solid, rather than patching an
  existing one. Simpler to reason about than incremental topological-naming updates. The
  replay is checkpointed through `kernel/rebuildCache.ts`: each clean prefix of the
  history is cached under a content hash of everything it reads (features, their
  sketches), so a rebuild resumes from the longest still-matching prefix and replays only
  the tail — an edit of a late feature no longer pays for the whole chain, and a
  no-change rebuild costs little more than re-meshing. An import is rebuilt from its embedded
  B-Rep, and checkpoints cover only features before the first active import. An identity-based
  eviction plan accounts for shared kernel shapes.
- **A Part is a single fused body, by design** — the same rule FreeCAD's PartDesign Body
  documents ("each Body is one contiguous solid"), rather than SolidWorks' / Inventor's /
  Onshape's multi-body parts, where a single part can hold several solids that become
  boolean operands or separate BOM entries. Deliberate: because the kernel rebuilds one
  solid from feature history, a single-body rule keeps every extrusion/revolve and boolean
  deterministic — there is never a body to choose between — and every feature's picks stay
  geometric proxies. Multi-body modelling (bodies as boolean operand *sets*, per-body
  display and BOM) is a consciously deferred capability, not an oversight.
- **Every sketch-based feature embeds its own profile via its true world-space plane**
  (`kernel/rebuild.ts`'s `replicadPlaneFor`), derived from the same quaternion the 3D
  viewport's reference planes and sketch mode already use (`sketch/planeBasis.ts`) — not
  the kernel's own literal "XY" plane regardless of which plane the sketch was actually
  drawn on. An earlier version of this app took that shortcut (build everything in a
  shared local "XY" frame, then apply a single whole-mesh *cosmetic* rotation — the last
  feature's own plane — for on-screen placement only), which only ever produced correct
  underlying kernel geometry when every feature in the document happened to share one
  plane that also happened to be the kernel's own "XY" (the Front plane, not coincidentally
  the default) — a lone feature on the Top or Right plane was already wrong in the actual
  B-Rep even by itself, and two features on *different* planes combined by a boolean fused
  or cut geometry each built as if both were on Front. Fixed by building every profile,
  and (for Revolve) its axis, in its own plane's real world coordinates from the start, so
  `fuse`/`cut` always combines solids that are already correctly placed.
- **A mate should move a component no more than it has to.** `assembly/mateSolver.ts` takes
  the smallest damped least-squares step that satisfies the mates, first turning components,
  then shifting them, and only then both at once; solving both together from the start swings
  a part about a hinge it only had to slide to. Facing exactly the wrong way is a dead end
  for any such method, so it restarts from quarter turns and keeps the nearest solution.
- **Picked edges and faces need names the kernel doesn't give them** — it rebuilds from
  scratch every time, so nothing about a face persists by itself. `kernel/topology.ts` names
  each face when a feature creates it (feature id + sketch entity, or start/end cap) and
  carries the names through every boolean, blend, shell and draft using OpenCASCADE's own
  modification history. An edge is known by the two faces it joins. `topology/topoRef.ts`
  matches a stored pick against those names; position only decides between pieces of one split
  face or edge. No match is a visible feature error, not a guess.
  Picking against an already-rounded result would mean clicking edges that already moved, so
  pick mode previews the body as it was just *before* the feature being edited.
  That live preview rebuild (`geometryStore.ts`'s `rebuildPreview`) shares `rebuild.ts`'s
  own replay/checkpoint machinery with every real rebuild for performance, but runs with
  `persist=false` — the one difference is it never writes its own result back into the
  shared `currentShape`/checkpoint chain, so Export, Measure and a drawing's own projection
  keep reading the last *confirmed* tree for as long as edge-pick mode stays open, never a
  throwaway suppressed-feature preview.
- **A drawing's Front/Top/Right views are this app's own planes, not replicad's** — the
  vendored kernel's six named projection cameras are a fixed, Z-up rig (its own Front looks
  down world −Y, Top down world −Z, Right down world −X) with no relation to this app's own
  Y-up `REFERENCE_PLANES` (Front's normal is world +Z, Top's is world +Y, Right's is world
  +X — the same basis every sketch-based feature embeds through, see the plane bullet
  above). `drawingProjection.ts`'s `APP_TO_REPLICAD_PLANE` maps each of this app's six view
  labels onto whichever replicad camera actually looks straight at that plane's own face —
  verified by projecting a real, intentionally asymmetric profile through all six candidate
  cameras with the real kernel and checking which one lands each app label's profile
  unmirrored, rather than derived by hand (this exact class of sign/handedness mapping is
  easy to get backwards without checking against real output).
- **A memory-corruption bug found and fixed in the vendored kernel**: STEP export goes
  through replicad's `shape.blobSTEP()` rather than its module-level `exportSTEP()`, and
  that choice is load-bearing. `exportSTEP()` builds a throwaway XCAF document and cleans up
  two internally-linked OpenCascade objects through independent `FinalizationRegistry`
  callbacks the JS engine runs at a time of its own choosing — when both eventually fire,
  they can free the same underlying object twice, corrupting the WASM heap silently. Caught
  by forcing V8's GC after a single export and watching the *next*, unrelated kernel call
  throw. `blobSTEP()` deletes everything it touches synchronously before returning, the same
  pattern replicad's own import functions already use safely — verified stable under the
  identical stress test that broke `exportSTEP()`.
- **`raycast={undefined}` is not "leave it alone"**: react-three-fiber still assigns
  `instance.raycast = undefined` as an own property on the underlying `three.js` object,
  which shadows `LineSegments.prototype.raycast` — the real hit-testing implementation — on
  the prototype chain, silently breaking every click against it with no console error. Found
  while wiring up edge picking (the edge overlay used this pattern to opt out of raycasting
  when not needed); fixed by passing the real prototype method instead of `undefined`.
- **A `frameloop="demand"` canvas can miss the very first click after a tool switch**: r3f's
  pointer raycasting reads matrices from the last *rendered* frame, and nothing was asking
  for a fresh one at the moment a tool changed — if a click's pointerdown/up landed before
  the browser's next paint, it could raycast against stale state and hit nothing. This
  root-caused what had looked all session like sporadic sketch-tool test flakiness; the fix
  (an explicit `invalidate()` on tool change) narrows the window without fully closing it —
  a real user's natural reaction time practically never triggers it, but a scripted client
  clicking with zero gap still can, rarely.
- **The accent colour is one CSS custom property, not a colour per component**: `tokens.css`
  derives every hover/active/subtle/selection/text shade from a single `--accent-hex` via
  `color-mix()`, so a Settings swatch re-tints the whole app in one write. Scene colours
  (sketch previews, selection highlights) can't read a CSS variable — `three.js` materials
  need an actual value — so `useSceneAccentColor()` mirrors the same derivation in
  JavaScript for the viewport.
- **A point drag re-tessellates one entity, not the whole sketch**: the sketch store
  rewrites the sketch immutably on every pointer-move, so a naive `useMemo([entity,
  sketch])` re-tessellates every circle/arc/spline on each drag frame. Each entity instead
  gets a cheap version key (`sketchRender.ts`'s `entityPointVersion`) built from the
  coordinates of only the points it references (plus radius, for circles/arcs), resolved
  through one shared Map-backed point lookup per render rather than a linear pool scan;
  the memoised `EntityView` compares that key, so the expensive tessellation reruns only for
  the entity whose own points actually moved — measured at ~5x less per-frame geometry
  work on a 240-entity sketch (reader construction included), with a unit suite pinning
  the key's stability contract.
- **Fluent-only where it doesn't cost correctness**: the window keeps its native Windows
  caption bar (`decorations: true`) rather than a custom-drawn one, so Snap Layouts, rounded
  corners and per-monitor DPI come from the OS. Mica needs `transparent: true`, so the page
  background is transparent inside Tauri and opaque in a plain browser, switched by a
  `data-tauri` attribute `main.tsx` sets once at startup.

</details>

<details>
<summary><b>🧰 Tech stack</b></summary>

<br />

| Layer | Technology |
| --- | --- |
| Desktop shell | Tauri 2 (Rust) — native window, file access, MSI/NSIS packaging |
| Frontend | React 19 + TypeScript, built with Vite 7 |
| Styling | CSS custom properties and CSS Modules, following Windows 11 Fluent 2 |
| State | Zustand — one store per concern (document, sketch, geometry, viewport, settings) |
| Viewport | Three.js 0.185 via react-three-fiber 9 and drei 10 |
| Geometric kernel | OpenCASCADE (WebAssembly) via replicad |

</details>

---

## 🚀 Getting started

> [!IMPORTANT]
> **Prerequisites (Windows 11 x64):** [Visual Studio 2022 Build Tools](https://visualstudio.microsoft.com/downloads/)
> with the *Desktop development with C++* workload, [Rust](https://rustup.rs)
> (`stable-x86_64-pc-windows-msvc`), and **Node.js 24** to match CI and installer builds.
> Windows 11 includes WebView2. See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```powershell
npm install
npm run tauri dev      # desktop app with hot reload

# …or run the browser-only dev server (native dialogs replaced by browser fallbacks)
npm run dev             # http://localhost:24200
```

### Document workflow

- On Windows, **Save** confirms the file path on the first write after **Open**. Later
  saves reuse that path. **Save As** lets you choose another destination.
- When closing the app, **Save all and close** saves modified tabs in order. If you cancel
  a file picker or a save fails, the workspace stays open. A retry saves the remaining changes.
- **File ▸ Autosave** takes a recovery snapshot of each modified tab every 60 seconds.
  Use **File ▸ Restore Autosave** to open a recovery copy.
- When a linked drawing source is missing or no longer readable, choose the part again
  from **Update Views** to restore the link.

<details>
<summary><b>✅ Quality gates</b></summary>

<br />

```powershell
npm run lint                       # ESLint
npm run typecheck                  # TypeScript checks
npm test                           # Vitest, including real OpenCASCADE WASM tests
npx playwright install chromium    # browser setup before the first E2E run
npm run test:e2e                    # dev-server tests and production-preview CSP tests
npm run build                       # typecheck and production frontend build
cargo test --manifest-path src-tauri/Cargo.toml
npm run tauri build -- --no-bundle  # Windows executable in src-tauri/target/release/
npm run tauri build                 # MSI and NSIS installers in src-tauri/target/release/bundle/
```

`scripts\build-msi.ps1` wraps install + typecheck + `tauri build` into one command:

```powershell
.\scripts\build-msi.ps1                          # full build
.\scripts\build-msi.ps1 -SkipChecks -SkipInstall  # fastest rebuild once deps/types are known-good
.\scripts\build-msi.ps1 -Target msi -Open         # just the MSI, then open the output folder
```

The same build also runs on GitHub Actions (`.github/workflows/installer.yml`), so an
installer can be produced without a local Rust toolchain: Actions ▸ **Installer** ▸
*Run workflow* builds both installers for whatever version the repo carries and uploads
them as workflow artifacts, and pushing a `v*` tag (e.g. `v0.19.0`) builds and attaches
them to a GitHub Release for that tag — the publishing path, since the CI workflow only
gates branch pushes.

</details>

<details>
<summary><b>🧪 Regression testing</b></summary>

<br />

Playwright tests that a blank tab cannot export a different tab's model, imported STEP
geometry survives Save/Open, and a dirty background tab can be saved and closed while
another tab remains active. A separate production-preview suite checks drawing workflows
under the app's content security policy. GitHub Actions runs frontend checks on Linux
and Cargo check, tests and Clippy on Windows for pushes and pull requests targeting
`main`. [Changelog](./CHANGELOG.md)

</details>

---

## 📂 Project layout

```
src/
  commands/ribbonConfig.ts   Declarative ribbon: tabs, groups and commands
  commands/commandRegistry.ts  Maps ribbon command ids to store actions
  commands/interchange.ts    Export/import commands, reported through a status toast
  components/
    layout/                  AppShell — the four-row application grid
    menubar/                 Menu strip and quick access toolbar
    ribbon/                  Command manager rendered from ribbonConfig
    manager/                 Left dock hosting Feature/Property/Configuration tabs
    tree/                    Feature manager design tree
    property/                Context-sensitive property manager and sketch panel
    settings/                Application Options dialog (theme, accent, units, tolerances)
    viewport/                Graphics area: canvas, scene contents and CAD navigation
    statusbar/               Sketch status, cursor readout, unit system
  assembly/mateSolver.ts      Rigid-body solver: placement, conflicts, remaining freedom
  assembly/mates.ts           Document mates and picked faces -> solver input
  assembly/parts.ts           Placed parts and the bill of materials
  commands/balloons.ts        Item numbers on assembly drawings
  kernel/viewAxes.ts          Which way each drawing view and section looks
  kernel/viewPlaces.ts        Corners, edges, holes and outlines of a view, named by the model
  kernel/dimensionShape.ts    Lines, arrows and text of drawing dimensions
  kernel/placePicking.ts      Picking those places and finding them again after a change
  commands/reattachAnnotations.ts  Moves dimensions and symbols with the changed part
  commands/freePlace.ts       Finds room on the sheet for a new view
  kernel/itemMap.ts           Which component is seen where in a view
  kernel/assemblyShape.ts     Whole-assembly shape: export and overlap checks
  kernel/occ.ts               Lazy OpenCASCADE WebAssembly boot
  kernel/profile.ts           Closed-loop extraction from a sketch
  kernel/rebuild.ts           Feature history -> solid -> triangulated mesh
  kernel/rebuildCache.ts      Content-addressed prefix cache for the replay
  kernel/io.ts                 STEP/STL export and import against the kernel
  sketch/solver.ts             Damped Newton solver; per-constraint sparse Jacobian
  sketch/residuals.ts          Constraint/dimension residual blocks + variable deps
  sketch/sketchModel.ts        Sketch construction, snapping and measuring
  sketch/planeBasis.ts         Sketch 2D <-> world transforms
  state/documentStore.ts       Feature history, selection, undo/redo
  state/sketchStore.ts         Active sketch, tools, selection and solving
  state/geometryStore.ts       Rebuilt mesh, rebuild status, transient toast
  state/settingsStore.ts       Theme, accent colour, tolerances — persisted to localStorage
  state/featureCatalog.ts      Per-kind naming, icons and default parameters
  hooks/                       Tauri app info, theme + accent colour resolution
  styles/tokens.css            Fluent design tokens, theme skins, accent derivation
  types/document.ts            Feature and document model
src-tauri/
  src/lib.rs                   Tauri builder, plugin and command registration
  src/fileio.rs                 Scoped read/write commands for interchange
  tauri.conf.json               Window, Mica effect, CSP and bundle configuration
scripts/build-msi.ps1          Wraps install + typecheck + `tauri build` into one command
e2e/                           Playwright regression suite driving the real dev server
playwright.config.ts           Test config: boots the Vite dev server as the test target
vitest.config.ts              Unit-test config: pure TypeScript logic under Node, no browser
eslint.config.js              ESLint flat config: hook discipline + unused code, no style rules
.github/workflows/ci.yml       CI: typecheck, build, e2e, cargo check + clippy
```

---

## 💾 Supported formats

| Format | Import | Export | Notes |
| :---: | :---: | :---: | --- |
| **STEP** | ✅ | ✅ | Exact B-Rep (`ADVANCED_BREP`), round-trips exactly |
| **STL** | ✅ binary | ✅ binary | Triangulated mesh, for manufacturing hand-off / 3D printing |
| **IGES** | — | — | The bundled OpenCASCADE build has no IGES support compiled in; the ribbon button stays visibly present but disabled, with the reason in its tooltip |
| **`.mabucad`** (document) | ✅ | ✅ | Native project format with feature history, sketches and embedded STEP/STL geometry. Older format versions are migrated on open. |
| **`.mabucad-settings`** | ✅ | ✅ | App-wide preferences (theme, accent, tolerances) — for backup or a second machine |

---

## 🗺️ Roadmap

| Area | Scope | Status |
| --- | --- | :---: |
| Project shell | Tauri + React + Vite scaffolding, Fluent 2 UI chrome | ✅ |
| Viewport | CAD navigation, reference planes, origin, viewcube (full-cycle up/down/left/right rotation), axis-cross legend | ✅ |
| Document model | Feature tree, rollback, suppress, undo/redo, rename, drag-reorder | ✅ |
| Sketcher | Full entity set, 10 relations (Fix extends to lines/circles/arcs, pins radius too), dimensioning (incl. point-to-line, auto-detected parallel-distance; driving vs driven/reference dimensions — parenthesised, value follows the geometry live, auto-driven when a commit would over-define), conflicting-constraint highlighting + a Sketch Doctor panel section listing the singly-responsible offenders with one-click delete and the still-free entities with click-to-select, blue = under-defined / black = fully-defined entity colouring (from the solver's own freedom analysis, so it always agrees with the DOF readout), damped-Newton solver | ✅ |
| Core solids | Extrude/Cut-Extrude, Revolve/Cut-Revolve, both building one fused body per disjoint sketch contour with a per-contour profile picker, not just one region | ✅ |
| Import/Export | STEP (exact B-Rep) and STL, native + browser-fallback dialogs | ✅ |
| Sketch tools | Trim (lines, circles, splines, drag-to-window multi-select), Fillet, Offset, Mirror, Linear/Circular Pattern, Convert to Construction | ✅ |
| Reference geometry | Plane, Axis, Point, Coordinate System, with a 3D presence. Reference planes are sketchable: offset (and chainable) from any plane, flippable, or made flush with a picked flat face | ✅ |
| Hole Wizard | Simple/Clearance/Tapped/Taper Tapped, real ISO clearance and tap-drill data, Counterbore/Spotface/Countersink seats, conical drill point, Inventor-style cosmetic thread texture on tapped holes (a real diagonal-line wrap at the hole's actual pitch/diameter/winding, not a plain indicator) | ✅ |
| Dress-up | Fillet, Chamfer, Shell, Draft, Rib — Fillet/Chamfer start pass-through and arm edge-pick mode immediately, applying to every edge only if none are ever picked; a picked edge that no longer exists is reported on the feature. Shell opens and Draft tilts picked faces (Draft about a picked neutral face); with none picked, by world axis | ✅ |
| Advanced solids | Sweep/Cut-Sweep (straight and spline paths, profile swept from where it was drawn), Loft (between profiles on parallel offset planes, at their real positions); both keep the profile's holes. No guide curves yet | 🟡 |
| Pattern/Mirror (feature-level) | Linear Pattern, Circular Pattern, Mirror, and patterns of patterns. Directions, axes and mirror planes come from a picked edge or face, a reference plane (Mirror), or a world axis | ✅ |
| Theming | Light/Gray/Dark skins, 5 live accent colours, Model/Edge colour overrides | ✅ |
| 3D Navigation | Zoom-to-cursor, ViewCube toggle + navigation arrows (full-cycle rotation, correct left/right direction), origin indicator + axis labels | ✅ |
| Selection filter | Body/Face/Edge priority — left-click cycles, right-click opens a direct-pick dropdown | ✅ |
| Document recovery | Per-document autosave, recovery copies, and save prompts when closing modified tabs or the Windows app | ✅ |
| New Document picker | Visual Part/Assembly/Drawing chooser, all three wired | ✅ |
| Localisation | 9-language switcher; English and Slovak fully translated | 🟡 |
| Boundary surface | Guide-curve boundary blending | ⬜ |
| Multi-document workspace | Tabbed Part/Drawing documents, each with its own history, undo and sketches | ✅ |
| Assembly | Insert saved parts as components (first one grounded, later ones placed beside it), move/rotate by gizmo or exact values, Ground/Float, Suppress, Delete, Relink for missing files, Update Components after editing a part. Mates: Coincident, Concentric, Parallel, Distance, Angle, Lock on picked faces and edges, with remaining freedom shown per component. Interference check, STEP/STL export with structure, drawing views and Bill of Materials of an assembly. Mates to the origin planes, sub-assemblies, exploded views, and minimum clearance are next | 🟡 |
| Drawing | ISO E/ISO A projection method (per-document, symbol in the title block, click to toggle); Insert Model View opens an orientation picker (Front/Top/Bottom/Left/Right/Back/Isometric — pick one, it becomes the sheet's main view) rather than placing a fixed default set; Projected View overlays real directional arrows (plus an Isometric corner button) around a clicked standard view, each arrow computed from the actual ISO-E/ISO-A step relationships so only genuinely reachable further views are offered; placed views re-lay out on demand, with an amber out-of-date marker on the Update Views button whenever the source part file changed on disk since the last projection — cleared by the update itself, which also recognises a byte-identical part file and skips the multi-second rebuild instead of reproducing the cache it already has. Also: Section (real kernel cut, ISO 128-3 hatched, cutting-plane line + arrows + A-A callout left on the source view), Detail (2D crop, ISO 128 torn boundary, leadered letter left on the source view), Auxiliary (bounded 30° tilted kernel projection), Broken (masked band with break marks) and Crop (rectangular same-scale crop) views, ISO 6410 thread circles on tapped holes, draggable views/notes, active-view annotation binding (double-click a view to activate it — new/re-anchored annotations bind to it and move with it, inside a highlight frame offset clear of the view's own geometry), sheet zoom-to-cursor + middle-mouse pan, Edit Background shortcut, ISO 5457 zone-label sizing, Sheet Formats/Borders/Title Blocks (A4–A0, import/export as templates); Smart Dimension (distances, angles, radii and diameters; 5 tolerance modes: symmetric/deviation/limits/basic/fit), Ordinate, Datum Feature, Geometric Tolerance (14 characteristics, ⌀ prefix, MMC/LMC modifiers, per-datum modifiers, draggable leader anchor), Surface Finish (ISO 21920-1: machining required/prohibited, all-around, lay direction, allowance, draggable leader anchor), Weld (ISO 2553: 13 joint types, arrow/other side, all-around, field weld, draggable leader anchor), Hole Callout (picked straight from a projected Hole Wizard circle — designation/class with LH-only direction, drilled depth vs. THRU (adopted ASME wording — ISO 15786 itself signals a through hole by omitting the depth), ISO 15786 ⌴/⌵ counterbore/spotface/countersink seat lines, Slovak-localised wording) annotations — every leader/GD&T anchor snaps to a corner, any point along a straight edge, or a hole's centre; Hole Table and BOM tables. A fast/precise (coarse) hidden-line toggle was investigated and dropped: the shipped WASM kernel binds only OCCT's exact `HLRBRep_Algo`, never the tessellated `HLRBRep_PolyAlgo` that FreeCAD TechDraw's Coarse View uses, and the one knob replicad does expose measures 60 ms against 59 ms per view — a toggle trading fidelity for nothing, in a command where the part rebuild (~70%, 2.4 s on a 64-hole plate) is the real cost Item balloons (single and automatic) linked to the Bill of Materials; Print / PDF of the sheet at true size. Dimensions and symbols are attached to corners, edges, holes and outlines of the model: Update Views moves them with the part and marks in red those whose place is gone. New views find a free place on the sheet. | ✅ |
| Inspect | Measure, Mass Properties, Section Properties, Check Geometry, Draft Analysis, Parent/Child, Equations, Sensors, Appearance; Curvature dropped (no kernel support) | ✅ |

Standard, Section and Auxiliary drawing views keep their creation-direction alignment
while dragging, with **Unlink Position / Re-link Position** for independent placement.
Bound annotations follow both dragging and projection relayouts. Smart Dimension and
Ordinate pick real vertices within one view at any sheet zoom or pan, ignoring geometry
hidden by Detail/Crop clips or a Broken mask. Escape exits the active drawing tool.

<sub>✅ done &nbsp;•&nbsp; 🟡 partial &nbsp;•&nbsp; ⬜ planned — see
[`CHANGELOG.md`](./CHANGELOG.md) for the full dated history, including bugs found and fixed
along the way.</sub>

---

<div align="center">

<img src="public/mabucad-icon.png" alt="MaBuCAD" width="48" height="48" />

**MaBuCAD** — built with Tauri, React, TypeScript, Three.js and OpenCASCADE.

<sub>Made for Windows 11 • Fluent 2 design • Real B-Rep, not a triangle soup</sub>

</div>
