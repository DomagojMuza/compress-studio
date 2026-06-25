# Compress Studio — Project Context

A single source-of-truth document describing what this project is, how it's built,
and the decisions behind it. Useful for onboarding or as AI/agent context.

---

## 1. What it is

**Compress Studio by Domagoj Muža** is a cross-platform desktop app for compressing
**images and videos**. It is a ground-up rewrite of an older Node.js + `sharp` CLI
(`../compress-images`) turned into a real GUI application.

- **Backend:** Rust + [Tauri v2](https://tauri.app)
- **Frontend:** React 18 + TypeScript + [Mantine v7](https://mantine.dev) UI, built with Vite
- **Compression engine:** a **bundled static ffmpeg + ffprobe** (no system install required by end users)
- **Targets:** Windows (`.msi` / NSIS `.exe`), Linux (`.deb` / `.AppImage`), macOS (`.dmg` / `.app`)

Identity:
- Product / display name: `Compress Studio by Domagoj Muža`
- Main binary (kept ASCII on purpose): `compress-studio.exe`
- Bundle identifier: `com.domagoj.compressstudio`
- Version: `1.0.0`

---

## 2. Key decisions (and why)

| Decision | Why |
| --- | --- |
| **Rust + Tauri** over Go/Wails/Fyne | Most popular cross-platform desktop framework, tiny binaries, polished web UI, strong sidecar support. |
| **Bundle ffmpeg** (vs native image libs) | One engine handles **both** images and video, every format, quality control, and audio removal. Robust and simple. |
| **Static ffmpeg sidecars** (BtbN / evermeet builds) | Fully portable — end users install nothing. Fetched at build time, **not committed** to git. |
| **Mantine** UI | Common, batteries-included React component lib (Slider, SegmentedControl, Modal, Dropzone, etc.). |
| **`mainBinaryName` forced to ASCII** | Display name contains "ž"; keeping the exe name ASCII keeps the binary path and ffmpeg sidecar resolution stable. |
| **List virtualization** (`@tanstack/react-virtual`) | File lists can hold thousands of items; only visible rows render. |
| **ffmpeg PATH fallback + startup self-check** | Real-world installs fail if the bundled ffmpeg is missing/blocked; app degrades gracefully and reports clearly. |

---

## 3. Features

- **Add inputs:** single file, multiple files, or whole folders — via OS drag-&-drop *or* file/folder pickers.
- **Images:** quality slider (1–100) + output format `keep / JPEG / PNG / WebP`.
- **Videos:** CRF quality (0–51), x264 preset, **remove-audio** toggle, container `keep / MP4 (H.264) / WebM (VP9)`.
- **Copy unsupported files** as-is (toggle).
- **Per-file "copy-only" (✕)**: exclude a file from compression but still **copy it verbatim** to the output (original name/extension). Shown as a blue "copy-only" badge.
- **Output folder** picker; folder structure preserved (folder contents nested under a top folder named after the dropped directory).
- **Recurse into sub-folders** toggle.
- **Live progress** per file (videos show %) + overall bar, **cancel** any time, final savings summary, **open output folder**.
- **Squoosh-style preview** (per image): eye button → modal with a draggable before/after split slider + live quality/format re-compression showing new size and "−% saved", plus "use these settings for all images".
- **ffmpeg self-check banner**: on startup the app verifies ffmpeg can run; if not, a red banner explains exactly why (not found beside app vs blocked by antivirus) and how to fix.

---

## 4. How compression maps to ffmpeg

| Type | Knob | ffmpeg args |
| --- | --- | --- |
| JPEG | quality 1–100 | `-qscale:v` mapped 31→2 (lower = better) |
| WebP | quality 1–100 | `-quality <q> -compression_level 6` |
| PNG | (lossless) | `-compression_level 9` (quality slider barely matters) |
| Other image (gif/bmp/tiff/avif, "keep") | — | default encoder, `-y` |
| Video MP4 | CRF + preset | `-c:v libx264 -crf <n> -preset <p> -pix_fmt yuv420p` |
| Video WebM | CRF | `-c:v libvpx-vp9 -b:v 0 -crf <n>` |
| Audio | remove toggle | `-an` / else `aac 128k` (mp4) or `libopus 128k` (webm) |
| Video progress | — | `-progress pipe:1 -nostats`, parsed against ffprobe duration |

Unsupported extensions: copied verbatim if "copy unsupported" is on, else skipped.

---

## 5. Backend (Rust) — API surface

Source: [src-tauri/src/compress.rs](src-tauri/src/compress.rs), registered in
[src-tauri/src/lib.rs](src-tauri/src/lib.rs).

**Tauri commands (invoked from frontend):**
- `inspect_paths(paths: string[], recursive: bool) -> FileEntry[]` — expand selection into a flat file list with `{path, name, kind: image|video|other, size}`.
- `run_job(job: Job) -> JobSummary` — async; compresses/copies everything, emits `progress` events. `Job = { inputs, outputDir, recursive, copyUnsupported, copyOnly: string[], image, video }`.
- `cancel_job()` — sets a cancel flag and kills the running ffmpeg child.
- `check_ffmpeg() -> string` — startup self-check; runs `ffmpeg -version`, returns version or a diagnostic error.
- `preview_compress(path, image) -> { tempPath, origSize, newSize }` — compresses one image to a temp file for the preview modal.

**Events:** `progress` → `{ index, total, file, status: processing|done|copied|skipped|error, percent, origSize, newSize, message }`.

**State:** `AppState { cancel: AtomicBool, child: Mutex<Option<CommandChild>> }` (`.manage()`d).

**ffmpeg resolution** (`tool_command`): prefers the binary shipped next to the
executable (Tauri sidecar); if missing, falls back to a system `ffmpeg`/`ffprobe`
on PATH; `diagnose()` produces user-actionable errors.

---

## 6. Frontend structure

- [src/App.tsx](src/App.tsx) — main UI: input area, file list (virtualized), settings panel, progress/summary, action bar, self-check banner.
- [src/PreviewModal.tsx](src/PreviewModal.tsx) — Squoosh-style preview (split slider + live re-compress).
- [src/types.ts](src/types.ts) — shared TS types mirroring the Rust structs + `formatBytes`.
- [src/main.tsx](src/main.tsx) — React root, `MantineProvider` (dark), notifications.

Images in the preview are shown via Tauri's **asset protocol** (`convertFileSrc`),
enabled in [tauri.conf.json](src-tauri/tauri.conf.json) (`security.assetProtocol`,
scope `["**"]`) and the `protocol-asset` cargo feature.

---

## 7. Project layout

```
compress-studio/
├─ src/                      React + Mantine frontend
│  ├─ App.tsx                main UI
│  ├─ PreviewModal.tsx       compression preview
│  ├─ types.ts, main.tsx, styles.css
├─ src-tauri/
│  ├─ src/
│  │  ├─ main.rs             entrypoint
│  │  ├─ lib.rs              builder + command registration
│  │  └─ compress.rs         ffmpeg orchestration, progress, cancel, preview, self-check
│  ├─ capabilities/default.json   permissions (shell from Rust, dialog, opener, asset)
│  ├─ binaries/              ffmpeg/ffprobe sidecars (git-ignored, fetched)
│  ├─ icons/                 generated app icons
│  ├─ Cargo.toml             tauri = { features = ["protocol-asset"] }, shell/dialog/opener plugins, walkdir
│  └─ tauri.conf.json
├─ scripts/fetch-ffmpeg.mjs  downloads static ffmpeg/ffprobe for the host triple
├─ assets/icon-source.png    icon source (placeholder, swap freely)
├─ .github/workflows/release.yml   GitHub Actions matrix build (see §10 caveat)
├─ package.json
└─ README.md
```

---

## 8. Build & run

Requires Node 18+ (project uses **nvm → 22.14.0**), Rust stable, the platform C
toolchain (Windows: **MSVC Build Tools**), and the Tauri OS prerequisites.

```bash
npm install
npm run setup:ffmpeg     # download ffmpeg/ffprobe sidecars for this OS
npm run icons            # one-time: generate icons from assets/icon-source.png
npm run tauri:dev        # hot-reloading dev app
npm run tauri:build      # installers -> src-tauri/target/release/bundle/
```

Output (Windows): `src-tauri/target/release/bundle/{msi,nsis}/`. Raw exe +
ffmpeg/ffprobe at `src-tauri/target/release/`.

---

## 9. Local toolchain notes (this machine)

- Node managed by **nvm-windows**; use `nvm use 22.14.0`. (A separate winget Node 24
  install once caused an npm/nvm path conflict — prefer the nvm-managed node.)
- Rust via rustup (`~/.cargo/bin` — prepend to PATH for builds), MSVC Build Tools installed.
- ffmpeg 8.1.1 present on PATH; the build fetches BtbN static builds as sidecars.
- **npm `--prefix` quirk:** once `src-tauri/binaries/` exists, `npm install --prefix <dir>`
  misbehaved (looked for `binaries/package.json`). Fix: run npm **from inside** the project dir.

---

## 10. Distribution & CI status

- **GitHub Actions** workflow exists ([.github/workflows/release.yml](.github/workflows/release.yml))
  building all 3 OSes on tag push — **but the git remote is Bitbucket**, so it will not run there.
  Options to actually produce Linux/macOS artifacts: **Bitbucket Pipelines** (Linux container → AppImage/deb),
  or build locally via **Docker/WSL** (Linux) / a Mac (macOS). *Not yet wired.*
- The installer correctly bundles `ffmpeg.exe` + `ffprobe.exe` next to `compress-studio.exe` (verified).
- macOS target in the GH workflow is **x86_64** (runs on Apple Silicon via Rosetta 2); no notarization.

---

## 11. Known issues / TODO

1. **Preview rendering unverified in packaged app** — preview images load via the asset
   protocol; not yet confirmed in a release build. Fallback if blank: stream bytes as base64
   (no protocol/scope needed).
2. **Cross-platform builds not produced** — see §10. Need Bitbucket Pipelines or Docker/WSL/Mac.
3. **Code signing** — the unsigned ~194 MB `ffmpeg.exe` and installer trip antivirus/SmartScreen
   on other machines (root cause of earlier "cannot find file"). Long-term fix: a code-signing cert.
4. **PNG quality** — lossless; the quality slider has minimal effect (documented in the UI).
5. **In-place edge case** — if output folder == source folder with "keep" format, encode writes to a
   temp name then renames; verbatim copy onto itself is not specially guarded.
6. Minor: list row height is a fixed estimate (30px) for the virtualizer.

---

## 12. History / lineage

- Replaces the old `../compress-images` Node CLI (`sharp`, JPEG/PNG/WebP only, no video, no UI).
- A stray `"compress-images": "file:../compress-images"` dependency was removed to keep this
  project standalone.
- `index.html` title and `Cargo.toml` `protocol-asset` feature were set/confirmed during development.
```
