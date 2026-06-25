#!/usr/bin/env node
// Downloads static ffmpeg + ffprobe for the host platform and installs them as
// Tauri "externalBin" sidecars under src-tauri/binaries/, named with the Rust
// target triple Tauri expects (e.g. ffmpeg-x86_64-pc-windows-msvc.exe).
//
// Works on Windows / Linux / macOS and is used both locally and in CI.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, copyFileSync, chmodSync, statSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { writeFile } from "node:fs/promises";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const OUT_DIR = join(ROOT, "src-tauri", "binaries");

const platform = process.platform; // win32 | linux | darwin
const arch = process.arch; // x64 | arm64

const TRIPLES = {
  "win32:x64": "x86_64-pc-windows-msvc",
  "linux:x64": "x86_64-unknown-linux-gnu",
  "linux:arm64": "aarch64-unknown-linux-gnu",
  "darwin:x64": "x86_64-apple-darwin",
  "darwin:arm64": "aarch64-apple-darwin",
};

const key = `${platform}:${arch}`;
const triple = TRIPLES[key];
if (!triple) {
  console.error(`Unsupported host: ${key}`);
  process.exit(1);
}
const exe = platform === "win32" ? ".exe" : "";

const BTBN = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest";
const SOURCES = {
  "win32:x64": { kind: "archive", url: `${BTBN}/ffmpeg-master-latest-win64-gpl.zip` },
  "linux:x64": { kind: "archive", url: `${BTBN}/ffmpeg-master-latest-linux64-gpl.tar.xz` },
  "linux:arm64": { kind: "archive", url: `${BTBN}/ffmpeg-master-latest-linuxarm64-gpl.tar.xz` },
  // evermeet ships ffmpeg and ffprobe as separate single-binary zips
  "darwin:x64": {
    kind: "split",
    ffmpeg: "https://evermeet.cx/ffmpeg/getrelease/ffmpeg/zip",
    ffprobe: "https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip",
  },
  "darwin:arm64": {
    kind: "split",
    ffmpeg: "https://evermeet.cx/ffmpeg/getrelease/ffmpeg/zip",
    ffprobe: "https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip",
  },
};

async function download(url, dest) {
  console.log(`↓ ${url}`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  await writeFile(dest, Readable.fromWeb(res.body));
}

function extract(archive, destDir) {
  mkdirSync(destDir, { recursive: true });
  if (archive.endsWith(".zip") && platform === "darwin") {
    execFileSync("unzip", ["-o", "-q", archive, "-d", destDir], { stdio: "inherit" });
  } else {
    // bsdtar (tar.exe on Windows, tar on linux/mac) handles both zip and tar.xz
    execFileSync("tar", ["-xf", archive, "-C", destDir], { stdio: "inherit" });
  }
}

function findBinary(dir, base) {
  const want = base + exe;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const hit = findBinary(full, base);
      if (hit) return hit;
    } else if (entry.name.toLowerCase() === want.toLowerCase()) {
      return full;
    }
  }
  return null;
}

function install(srcBinary, base) {
  const target = join(OUT_DIR, `${base}-${triple}${exe}`);
  copyFileSync(srcBinary, target);
  if (platform !== "win32") chmodSync(target, 0o755);
  console.log(`✓ ${target} (${(statSync(target).size / 1e6).toFixed(1)} MB)`);
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const work = join(tmpdir(), `ffmpeg-fetch-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  const src = SOURCES[key];

  try {
    if (src.kind === "archive") {
      const ext = src.url.endsWith(".zip") ? ".zip" : ".tar.xz";
      const archive = join(work, `ffmpeg${ext}`);
      await download(src.url, archive);
      extract(archive, work);
      for (const base of ["ffmpeg", "ffprobe"]) {
        const found = findBinary(work, base);
        if (!found) throw new Error(`${base} not found in archive`);
        install(found, base);
      }
    } else {
      for (const base of ["ffmpeg", "ffprobe"]) {
        const zip = join(work, `${base}.zip`);
        await download(src[base], zip);
        const sub = join(work, base);
        extract(zip, sub);
        const found = findBinary(sub, base);
        if (!found) throw new Error(`${base} not found in archive`);
        install(found, base);
      }
    }
    console.log("ffmpeg sidecars ready.");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (!existsSync(OUT_DIR) || process.argv.includes("--force") || !sidecarsPresent()) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
} else {
  console.log("ffmpeg sidecars already present (use --force to refresh).");
}

function sidecarsPresent() {
  return (
    existsSync(join(OUT_DIR, `ffmpeg-${triple}${exe}`)) &&
    existsSync(join(OUT_DIR, `ffprobe-${triple}${exe}`))
  );
}
