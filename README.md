# Compress Studio

Cross-platform desktop app for compressing **images and videos**. Rewrite of the
old Node/`sharp` CLI as a real GUI app.

- **Backend:** Rust + [Tauri v2](https://tauri.app)
- **Frontend:** React + [Mantine](https://mantine.dev) UI
- **Engine:** a bundled static [ffmpeg](https://ffmpeg.org) (+ ffprobe) — no system install needed by end users
- **Targets:** Windows (`.msi`/`.exe`), Linux (`.deb`/`.AppImage`), macOS (`.dmg`/`.app`)

## Features

- Add **single files, multiple files, or whole folders** (drag & drop or pickers).
- **Images:** quality slider, output format `keep / JPEG / PNG / WebP`.
- **Videos:** CRF (quality) slider, x264 preset, **remove audio** toggle, container `keep / MP4 (H.264) / WebM (VP9)`.
- **Unsupported extensions** are copied to the output folder untouched (toggle).
- Choose any **output folder**; folder structure is preserved.
- Live per-file progress + a final savings summary. Cancel any time.

## How compression maps to ffmpeg

| Type | Knob | ffmpeg |
| --- | --- | --- |
| JPEG | quality 1–100 | `-qscale:v` 31→2 |
| WebP | quality 1–100 | `-quality` + `-compression_level 6` |
| PNG | (lossless) | `-compression_level 9` |
| Video MP4 | CRF + preset | `libx264 -crf -preset -pix_fmt yuv420p` |
| Video WebM | CRF | `libvpx-vp9 -b:v 0 -crf` |
| Audio | remove toggle | `-an` / `aac` / `libopus` 128k |

## Develop

Requirements: Node 18+, Rust (stable) with the platform C toolchain, and the
[Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```bash
npm install
npm run setup:ffmpeg     # downloads ffmpeg/ffprobe sidecars for your OS
npm run tauri:dev        # hot-reloading dev app
```

## Build a local installer

```bash
npm install
npm run setup:ffmpeg
npm run icons            # one-time: generate app icons from assets/icon-source.png
npm run tauri:build      # outputs to src-tauri/target/release/bundle/
```

## Release all three platforms (CI)

Push a tag and GitHub Actions builds + drafts a release with installers for
Windows, Linux and macOS:

```bash
git tag v1.0.0
git push origin v1.0.0
```

See [.github/workflows/release.yml](.github/workflows/release.yml). The workflow
fetches the correct static ffmpeg per runner via `npm run setup:ffmpeg`, so the
binaries are **not** committed to git.

> macOS builds are x86_64 (run on Apple Silicon via Rosetta 2). Apple notarization
> is not configured; users may need to right-click → Open the first time.

## Project layout

```
compress-studio/
├─ src/                 React + Mantine UI
├─ src-tauri/
│  ├─ src/compress.rs   ffmpeg orchestration, progress events, cancel
│  ├─ src/lib.rs        Tauri command registration
│  ├─ binaries/         ffmpeg/ffprobe sidecars (git-ignored, fetched)
│  └─ tauri.conf.json
├─ scripts/fetch-ffmpeg.mjs
└─ .github/workflows/release.yml
```
