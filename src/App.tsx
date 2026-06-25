import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Divider,
  Group,
  Paper,
  Progress as MProgress,
  ScrollArea,
  SegmentedControl,
  Select,
  Slider,
  Stack,
  Switch,
  Text,
  Title,
  Tooltip,
} from "@mantine/core";
import { Dropzone } from "@mantine/dropzone";
import { notifications } from "@mantine/notifications";
import {
  IconAlertTriangle,
  IconArrowRight,
  IconCheck,
  IconEye,
  IconFile,
  IconFiles,
  IconFolderOpen,
  IconFolderPlus,
  IconPhoto,
  IconPlayerPlay,
  IconPlayerStop,
  IconTrash,
  IconUpload,
  IconVideo,
  IconX,
} from "@tabler/icons-react";
import { PreviewModal } from "./PreviewModal";
import {
  FileEntry,
  ImageSettings,
  JobSummary,
  Progress,
  VideoSettings,
  formatBytes,
} from "./types";

interface LogRow {
  index: number;
  file: string;
  status: "pending" | Progress["status"];
  percent: number;
  origSize: number;
  newSize: number;
  message: string | null;
}

const PRESETS = [
  "ultrafast",
  "superfast",
  "veryfast",
  "faster",
  "fast",
  "medium",
  "slow",
  "slower",
  "veryslow",
];

const kindIcon = (kind: string) => {
  if (kind === "image") return <IconPhoto size={16} />;
  if (kind === "video") return <IconVideo size={16} />;
  return <IconFile size={16} />;
};

export default function App() {
  const [roots, setRoots] = useState<string[]>([]);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [recursive, setRecursive] = useState(true);
  const [outputDir, setOutputDir] = useState<string | null>(null);
  const [copyUnsupported, setCopyUnsupported] = useState(true);

  const [image, setImage] = useState<ImageSettings>({ quality: 80, format: "keep" });
  const [video, setVideo] = useState<VideoSettings>({
    crf: 26,
    preset: "medium",
    removeAudio: false,
    format: "keep",
  });

  const [running, setRunning] = useState(false);
  const [rows, setRows] = useState<LogRow[]>([]);
  const [summary, setSummary] = useState<JobSummary | null>(null);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [ffmpegError, setFfmpegError] = useState<string | null>(null);
  const [previewEntry, setPreviewEntry] = useState<FileEntry | null>(null);

  // Verify the bundled ffmpeg can actually run on this machine at startup.
  useEffect(() => {
    invoke<string>("check_ffmpeg")
      .then(() => setFfmpegError(null))
      .catch((err) => setFfmpegError(String(err)));
  }, []);

  const addRoots = (paths: string[]) =>
    setRoots((prev) => Array.from(new Set([...prev, ...paths])));

  const removeEntry = (path: string) =>
    setRemoved((prev) => {
      const next = new Set(prev);
      next.add(path);
      return next;
    });

  const clearAll = () => {
    setRoots([]);
    setRemoved(new Set());
    setRows([]);
    setSummary(null);
  };

  // OS-level drag & drop of files/folders onto the window.
  useEffect(() => {
    const un = getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "drop") addRoots(event.payload.paths);
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  // Resolve the chosen files/folders into a flat file list whenever the
  // selection or the recursive flag changes.
  useEffect(() => {
    if (roots.length === 0) {
      setEntries([]);
      return;
    }
    let cancelled = false;
    invoke<FileEntry[]>("inspect_paths", { paths: roots, recursive })
      .then((res) => !cancelled && setEntries(res))
      .catch((err) =>
        notifications.show({ color: "red", title: "Scan failed", message: String(err) })
      );
    return () => {
      cancelled = true;
    };
  }, [roots, recursive]);

  // Live progress events from the Rust backend.
  useEffect(() => {
    const un = listen<Progress>("progress", (e) => {
      const p = e.payload;
      setRows((prev) => {
        const next = prev.slice();
        next[p.index] = {
          index: p.index,
          file: p.file,
          status: p.status,
          percent: p.percent,
          origSize: p.origSize,
          newSize: p.newSize,
          message: p.message,
        };
        return next;
      });
    });
    return () => {
      un.then((f) => f());
    };
  }, []);

  const visibleEntries = useMemo(
    () => entries.filter((e) => !removed.has(e.path)),
    [entries, removed]
  );

  const counts = useMemo(() => {
    let img = 0,
      vid = 0,
      other = 0,
      bytes = 0;
    for (const e of visibleEntries) {
      bytes += e.size;
      if (e.kind === "image") img++;
      else if (e.kind === "video") vid++;
      else other++;
    }
    return { img, vid, other, bytes };
  }, [visibleEntries]);

  const overall = useMemo(() => {
    if (rows.length === 0) return 0;
    const total = entries.length || rows.length;
    let done = 0;
    let partial = 0;
    for (const r of rows) {
      if (!r) continue;
      if (["done", "copied", "skipped", "error"].includes(r.status)) done++;
      else if (r.status === "processing" && r.percent > 0) partial += r.percent / 100;
    }
    return Math.min(100, ((done + partial) / total) * 100);
  }, [rows, entries.length]);

  async function pickFiles() {
    const sel = await open({ multiple: true, directory: false });
    if (!sel) return;
    addRoots(Array.isArray(sel) ? sel : [sel]);
  }

  async function pickFolder() {
    const sel = await open({ multiple: true, directory: true });
    if (!sel) return;
    addRoots(Array.isArray(sel) ? sel : [sel]);
  }

  async function pickOutput() {
    const sel = await open({ directory: true, multiple: false });
    if (typeof sel === "string") setOutputDir(sel);
  }

  async function start() {
    if (!outputDir) {
      notifications.show({ color: "yellow", message: "Choose an output folder first." });
      return;
    }
    if (entries.length === 0) {
      notifications.show({ color: "yellow", message: "Add some files or folders first." });
      return;
    }
    setSummary(null);
    // Rows mirror the backend's full task list (compressed + copied) so the
    // progress event indices line up.
    setRows(
      entries.map((e, i) => ({
        index: i,
        file: e.name,
        status: "pending" as const,
        percent: 0,
        origSize: e.size,
        newSize: 0,
        message: null,
      }))
    );
    setRunning(true);
    try {
      const res = await invoke<JobSummary>("run_job", {
        job: {
          inputs: roots,
          outputDir,
          recursive,
          copyUnsupported,
          copyOnly: Array.from(removed),
          image,
          video,
        },
      });
      setSummary(res);
      notifications.show({
        color: res.cancelled ? "yellow" : "teal",
        title: res.cancelled ? "Cancelled" : "Done",
        message: `${res.compressed} compressed, ${res.copied} copied, ${res.errors} errors`,
      });
    } catch (e) {
      notifications.show({ color: "red", title: "Job failed", message: String(e) });
    } finally {
      setRunning(false);
    }
  }

  async function stop() {
    await invoke("cancel_job");
  }

  const saved = summary ? summary.origBytes - summary.newBytes : 0;

  // Virtualized file list — render only visible rows so 1000s of files stay smooth.
  const listParentRef = useRef<HTMLDivElement>(null);
  const showRows = rows.length > 0;
  const listItems: Array<LogRow | FileEntry> = showRows ? rows : visibleEntries;
  const rowVirtualizer = useVirtualizer({
    count: listItems.length,
    getScrollElement: () => listParentRef.current,
    estimateSize: () => 30,
    overscan: 14,
  });

  return (
    <Box style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      <Group justify="space-between" px="md" py="sm" style={{ flexShrink: 0 }}>
        <Group gap="xs">
          <IconPhoto size={22} />
          <Title order={3}>Compress Studio by Domagoj Muža</Title>
        </Group>
        <Text size="sm" c="dimmed">
          images &amp; video · powered by ffmpeg
        </Text>
      </Group>
      <Divider />

      {ffmpegError && (
        <Alert
          color="red"
          icon={<IconAlertTriangle size={18} />}
          title="ffmpeg unavailable — compression won't work"
          radius={0}
          styles={{ root: { flexShrink: 0 } }}
        >
          {ffmpegError}
        </Alert>
      )}

      <Group align="stretch" wrap="nowrap" gap={0} style={{ flex: 1, minHeight: 0 }}>
        {/* ── Left: inputs ──────────────────────────────────────────── */}
        <Stack gap="sm" p="md" style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
          <Dropzone
            onDrop={() => {}}
            activateOnClick={false}
            style={{ borderStyle: "dashed", cursor: "default" }}
          >
            <Stack align="center" gap={6} py="lg">
              <IconUpload size={34} opacity={0.6} />
              <Text size="sm">Drag images, videos or folders here</Text>
              <Group gap="xs" mt={4}>
                <Button size="xs" variant="light" leftSection={<IconFiles size={15} />} onClick={pickFiles}>
                  Add files
                </Button>
                <Button size="xs" variant="light" leftSection={<IconFolderPlus size={15} />} onClick={pickFolder}>
                  Add folder
                </Button>
              </Group>
            </Stack>
          </Dropzone>

          <Group gap="xs">
            <Badge variant="light" leftSection={<IconPhoto size={12} />}>{counts.img} images</Badge>
            <Badge variant="light" leftSection={<IconVideo size={12} />}>{counts.vid} videos</Badge>
            <Badge variant="light" color="gray" leftSection={<IconFile size={12} />}>{counts.other} other</Badge>
            <Badge variant="outline" color="gray">{formatBytes(counts.bytes)}</Badge>
            {entries.length - visibleEntries.length > 0 && (
              <Badge variant="light" color="blue">
                {entries.length - visibleEntries.length} copy-only
              </Badge>
            )}
            {roots.length > 0 && (
              <Tooltip label="Clear all">
                <ActionIcon variant="subtle" color="red" onClick={clearAll} ml="auto">
                  <IconTrash size={16} />
                </ActionIcon>
              </Tooltip>
            )}
          </Group>

          <Paper
            withBorder
            radius="md"
            style={{ flex: 1, minHeight: 0, position: "relative", overflow: "hidden" }}
          >
            {listItems.length === 0 ? (
              <Text size="sm" c="dimmed" ta="center" mt="xl">
                No files yet.
              </Text>
            ) : (
              <div
                ref={listParentRef}
                className="cs-scroll"
                style={{ position: "absolute", inset: 0, overflowY: "auto" }}
              >
                <div
                  style={{
                    height: rowVirtualizer.getTotalSize(),
                    position: "relative",
                    width: "100%",
                  }}
                >
                  {rowVirtualizer.getVirtualItems().map((vi) => {
                    const item = listItems[vi.index];
                    return (
                      <div
                        key={vi.key}
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 0,
                          width: "100%",
                          height: vi.size,
                          transform: `translateY(${vi.start}px)`,
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          padding: "0 8px",
                        }}
                      >
                        {showRows
                          ? renderRow(item as LogRow)
                          : renderEntry(item as FileEntry, removeEntry, setPreviewEntry)}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </Paper>
        </Stack>

        <Divider orientation="vertical" />

        {/* ── Right: settings ───────────────────────────────────────── */}
        <ScrollArea w={360} className="cs-scroll" style={{ flexShrink: 0 }}>
          <Stack gap="lg" p="md">
            <div>
              <Text fw={600} size="sm" mb={6}>Output folder</Text>
              <Group gap="xs" wrap="nowrap">
                <Button
                  variant="default"
                  size="xs"
                  leftSection={<IconFolderOpen size={15} />}
                  onClick={pickOutput}
                >
                  Choose…
                </Button>
                <Text size="xs" c="dimmed" truncate style={{ flex: 1 }}>
                  {outputDir ?? "not set"}
                </Text>
              </Group>
            </div>

            <Switch
              label="Recurse into sub-folders"
              checked={recursive}
              onChange={(e) => setRecursive(e.currentTarget.checked)}
            />
            <Switch
              label="Copy unsupported files as-is"
              checked={copyUnsupported}
              onChange={(e) => setCopyUnsupported(e.currentTarget.checked)}
            />

            <Divider label="Images" labelPosition="left" />
            <div>
              <Group justify="space-between" mb={4}>
                <Text size="sm">Quality</Text>
                <Badge variant="light">{image.quality}</Badge>
              </Group>
              <Slider
                min={1}
                max={100}
                value={image.quality}
                onChange={(v) => setImage((s) => ({ ...s, quality: v }))}
                marks={[
                  { value: 1, label: "small" },
                  { value: 100, label: "best" },
                ]}
              />
            </div>
            <div>
              <Text size="sm" mb={4}>Output format</Text>
              <SegmentedControl
                fullWidth
                size="xs"
                value={image.format}
                onChange={(v) => setImage((s) => ({ ...s, format: v as ImageSettings["format"] }))}
                data={[
                  { label: "Keep", value: "keep" },
                  { label: "JPEG", value: "jpeg" },
                  { label: "PNG", value: "png" },
                  { label: "WebP", value: "webp" },
                ]}
              />
            </div>

            <Divider label="Videos" labelPosition="left" />
            <div>
              <Group justify="space-between" mb={4}>
                <Text size="sm">CRF (quality)</Text>
                <Badge variant="light">{video.crf}</Badge>
              </Group>
              <Slider
                min={0}
                max={51}
                value={video.crf}
                onChange={(v) => setVideo((s) => ({ ...s, crf: v }))}
                marks={[
                  { value: 0, label: "best" },
                  { value: 51, label: "small" },
                ]}
              />
            </div>
            <Select
              label="Encoding preset"
              size="xs"
              value={video.preset}
              onChange={(v) => v && setVideo((s) => ({ ...s, preset: v }))}
              data={PRESETS}
              comboboxProps={{ withinPortal: true }}
            />
            <div>
              <Text size="sm" mb={4}>Output container</Text>
              <SegmentedControl
                fullWidth
                size="xs"
                value={video.format}
                onChange={(v) => setVideo((s) => ({ ...s, format: v as VideoSettings["format"] }))}
                data={[
                  { label: "Keep", value: "keep" },
                  { label: "MP4 (H.264)", value: "mp4" },
                  { label: "WebM (VP9)", value: "webm" },
                ]}
              />
            </div>
            <Switch
              label="Remove audio track"
              checked={video.removeAudio}
              onChange={(e) => setVideo((s) => ({ ...s, removeAudio: e.currentTarget.checked }))}
            />
          </Stack>
        </ScrollArea>
      </Group>

      <Divider />
      {/* ── Bottom action bar ───────────────────────────────────────── */}
      <Stack gap={6} px="md" py="sm" style={{ flexShrink: 0 }}>
        {(running || summary) && (
          <MProgress
            value={summary ? 100 : overall}
            animated={running}
            color={summary?.cancelled ? "yellow" : "teal"}
            size="sm"
          />
        )}
        <Group justify="space-between">
          <Text size="sm" c="dimmed">
            {summary ? (
              <>
                {summary.compressed} compressed · {summary.copied} copied · {summary.skipped} skipped ·{" "}
                {summary.errors} errors · saved{" "}
                <Text span c="teal" fw={600}>{formatBytes(Math.max(0, saved))}</Text>
              </>
            ) : (
              `${visibleEntries.length} to compress` +
              (entries.length - visibleEntries.length > 0
                ? ` · ${entries.length - visibleEntries.length} copy-only`
                : "")
            )}
          </Text>
          <Group gap="xs">
            {summary && outputDir && (
              <Button
                variant="default"
                leftSection={<IconFolderOpen size={16} />}
                onClick={() => openPath(outputDir)}
              >
                Open folder
              </Button>
            )}
            {running ? (
              <Button color="red" leftSection={<IconPlayerStop size={16} />} onClick={stop}>
                Cancel
              </Button>
            ) : (
              <Button
                color="teal"
                leftSection={<IconPlayerPlay size={16} />}
                rightSection={<IconArrowRight size={16} />}
                disabled={!outputDir || entries.length === 0}
                onClick={start}
              >
                Compress
              </Button>
            )}
          </Group>
        </Group>
      </Stack>

      {previewEntry && (
        <PreviewModal
          path={previewEntry.path}
          name={previewEntry.name}
          initial={image}
          onClose={() => setPreviewEntry(null)}
          onApply={(s) => setImage(s)}
        />
      )}
    </Box>
  );
}

function renderRow(r: LogRow) {
  return (
    <>
      <StatusDot status={r.status} />
      <Text size="sm" truncate style={{ flex: 1 }}>
        {r.file}
      </Text>
      {r.status === "processing" && r.percent >= 0 && (
        <Text size="xs" c="dimmed">
          {r.percent.toFixed(0)}%
        </Text>
      )}
      {r.status === "done" && (
        <Text size="xs" c="teal">
          {formatBytes(r.origSize)} → {formatBytes(r.newSize)}
        </Text>
      )}
      {r.status === "copied" && (
        <Text size="xs" c="dimmed">
          copied
        </Text>
      )}
      {r.status === "error" && (
        <Tooltip label={r.message ?? "error"} multiline w={260}>
          <Text size="xs" c="red">
            error
          </Text>
        </Tooltip>
      )}
    </>
  );
}

function renderEntry(
  e: FileEntry,
  onRemove: (path: string) => void,
  onPreview: (e: FileEntry) => void
) {
  return (
    <>
      {kindIcon(e.kind)}
      <Text size="sm" truncate style={{ flex: 1 }}>
        {e.name}
      </Text>
      <Text size="xs" c="dimmed">
        {formatBytes(e.size)}
      </Text>
      {e.kind === "image" && (
        <Tooltip label="Preview compression">
          <ActionIcon variant="subtle" color="teal" size="sm" onClick={() => onPreview(e)}>
            <IconEye size={15} />
          </ActionIcon>
        </Tooltip>
      )}
      <Tooltip label="Don't compress — copy as-is to output">
        <ActionIcon variant="subtle" color="gray" size="sm" onClick={() => onRemove(e.path)}>
          <IconX size={14} />
        </ActionIcon>
      </Tooltip>
    </>
  );
}

function StatusDot({ status }: { status: LogRow["status"] }) {
  if (status === "done") return <IconCheck size={16} color="var(--mantine-color-teal-5)" />;
  if (status === "copied") return <IconFile size={16} color="var(--mantine-color-blue-4)" />;
  if (status === "error") return <IconX size={16} color="var(--mantine-color-red-5)" />;
  if (status === "skipped") return <IconArrowRight size={16} color="var(--mantine-color-gray-5)" />;
  if (status === "processing")
    return <IconPlayerPlay size={16} color="var(--mantine-color-yellow-5)" />;
  return <IconFile size={16} opacity={0.4} />;
}
