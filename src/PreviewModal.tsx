import { useEffect, useRef, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import {
  Badge,
  Button,
  Group,
  Loader,
  Modal,
  SegmentedControl,
  Slider,
  Stack,
  Text,
} from "@mantine/core";
import { ImageSettings, formatBytes } from "./types";

interface PreviewResult {
  tempPath: string;
  origSize: number;
  newSize: number;
}

export function PreviewModal({
  path,
  name,
  initial,
  onClose,
  onApply,
}: {
  path: string;
  name: string;
  initial: ImageSettings;
  onClose: () => void;
  onApply: (s: ImageSettings) => void;
}) {
  const [quality, setQuality] = useState(initial.quality);
  const [format, setFormat] = useState<ImageSettings["format"]>(initial.format);
  const [res, setRes] = useState<PreviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [pos, setPos] = useState(50);
  const [drag, setDrag] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Re-compress (debounced) whenever the knobs change.
  useEffect(() => {
    let active = true;
    setLoading(true);
    setErr(null);
    const t = setTimeout(() => {
      invoke<PreviewResult>("preview_compress", { path, image: { quality, format } })
        .then((r) => active && setRes(r))
        .catch((e) => active && setErr(String(e)))
        .finally(() => active && setLoading(false));
    }, 250);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [path, quality, format]);

  const origUrl = convertFileSrc(path);
  const compUrl = res ? convertFileSrc(res.tempPath) : null;

  const ratio = res && res.origSize > 0 ? res.newSize / res.origSize : 1;
  const savedPct = Math.round((1 - ratio) * 100);

  const move = (clientX: number) => {
    const r = containerRef.current?.getBoundingClientRect();
    if (!r) return;
    setPos(Math.min(100, Math.max(0, ((clientX - r.left) / r.width) * 100)));
  };

  return (
    <Modal opened onClose={onClose} size="xl" title={`Preview — ${name}`} centered>
      <Stack gap="md">
        {/* split comparison */}
        <div
          ref={containerRef}
          onPointerDown={(e) => {
            setDrag(true);
            move(e.clientX);
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => drag && move(e.clientX)}
          onPointerUp={() => setDrag(false)}
          style={{
            position: "relative",
            overflow: "hidden",
            borderRadius: 8,
            background: "#0a0a0a",
            cursor: "ew-resize",
            userSelect: "none",
            maxHeight: "60vh",
          }}
        >
          {/* base = compressed (right side) */}
          <img
            src={compUrl ?? origUrl}
            draggable={false}
            style={{ display: "block", width: "100%", height: "auto", maxHeight: "60vh", objectFit: "contain" }}
          />
          {/* overlay = original, clipped to the left of the handle */}
          {compUrl && (
            <img
              src={origUrl}
              draggable={false}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: "100%",
                objectFit: "contain",
                clipPath: `inset(0 ${100 - pos}% 0 0)`,
              }}
            />
          )}

          {/* labels */}
          <Badge size="sm" color="gray" style={{ position: "absolute", top: 8, left: 8 }}>
            Original
          </Badge>
          <Badge size="sm" color="teal" style={{ position: "absolute", top: 8, right: 8 }}>
            Compressed
          </Badge>

          {/* divider handle */}
          <div
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${pos}%`,
              width: 2,
              background: "white",
              boxShadow: "0 0 4px rgba(0,0,0,0.6)",
              transform: "translateX(-1px)",
            }}
          >
            <div
              style={{
                position: "absolute",
                top: "50%",
                left: "50%",
                transform: "translate(-50%, -50%)",
                width: 26,
                height: 26,
                borderRadius: "50%",
                background: "white",
                color: "#222",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 14,
                boxShadow: "0 0 6px rgba(0,0,0,0.5)",
              }}
            >
              ⇆
            </div>
          </div>

          {loading && (
            <div
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: "rgba(0,0,0,0.35)",
              }}
            >
              <Loader color="teal" />
            </div>
          )}
        </div>

        {err && (
          <Text size="sm" c="red">
            {err}
          </Text>
        )}

        {/* size readout */}
        <Group justify="center" gap="xs">
          <Text size="sm" c="dimmed">
            {res ? formatBytes(res.origSize) : "—"}
          </Text>
          <Text size="sm">→</Text>
          <Text size="sm" fw={600} c={savedPct >= 0 ? "teal" : "red"}>
            {res ? formatBytes(res.newSize) : "—"}
          </Text>
          {res && (
            <Badge color={savedPct >= 0 ? "teal" : "red"} variant="light">
              {savedPct >= 0 ? `−${savedPct}%` : `+${-savedPct}%`}
            </Badge>
          )}
        </Group>

        {/* controls */}
        <div>
          <Group justify="space-between" mb={4}>
            <Text size="sm">Quality</Text>
            <Badge variant="light">{quality}</Badge>
          </Group>
          <Slider min={1} max={100} value={quality} onChange={setQuality} />
        </div>

        <div>
          <Text size="sm" mb={4}>
            Output format
          </Text>
          <SegmentedControl
            fullWidth
            size="xs"
            value={format}
            onChange={(v) => setFormat(v as ImageSettings["format"])}
            data={[
              { label: "Keep", value: "keep" },
              { label: "JPEG", value: "jpeg" },
              { label: "PNG", value: "png" },
              { label: "WebP", value: "webp" },
            ]}
          />
          {format === "png" && (
            <Text size="xs" c="dimmed" mt={4}>
              PNG is lossless — the quality slider has little effect.
            </Text>
          )}
        </div>

        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Close
          </Button>
          <Button
            color="teal"
            onClick={() => {
              onApply({ quality, format });
              onClose();
            }}
          >
            Use these settings for all images
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
