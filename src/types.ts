export type FileKind = "image" | "video" | "other";

export interface FileEntry {
  path: string;
  name: string;
  kind: FileKind;
  size: number;
}

export interface ImageSettings {
  quality: number;
  format: "keep" | "jpeg" | "png" | "webp";
}

export interface VideoSettings {
  crf: number;
  preset: string;
  removeAudio: boolean;
  format: "keep" | "mp4" | "webm";
}

export interface Job {
  inputs: string[];
  outputDir: string;
  recursive: boolean;
  copyUnsupported: boolean;
  copyOnly: string[];
  image: ImageSettings;
  video: VideoSettings;
}

export interface Progress {
  index: number;
  total: number;
  file: string;
  status: "processing" | "done" | "copied" | "skipped" | "error";
  percent: number;
  origSize: number;
  newSize: number;
  message: string | null;
}

export interface JobSummary {
  total: number;
  compressed: number;
  copied: number;
  skipped: number;
  errors: number;
  origBytes: number;
  newBytes: number;
  cancelled: boolean;
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}
