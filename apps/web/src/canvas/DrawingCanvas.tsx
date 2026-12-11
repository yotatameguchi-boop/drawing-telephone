import { useEffect, useRef, useState } from "react";
import { LIMITS, type Segment } from "@dt/protocol";
import { CANVAS_H, CANVAS_W, drawAll, drawSegment, prepare } from "./render";

const FLUSH_MS = 80;
const COLORS = ["#222222", "#e03131", "#f08c00", "#2f9e44", "#1971c2", "#9c36b5", "#ffffff"];
const WIDTHS = [3, 8, 20];

interface ActiveStroke {
  strokeId: string;
  color: string;
  width: number;
  /** Points not yet sent, flat x,y. */
  unsent: number[];
  /** Last point already sent, repeated at the start of the next segment. */
  lastSent: [number, number] | null;
}

interface Props {
  /** Committed (server-echoed) plus pending own segments. */
  segments: readonly Segment[];
  disabled: boolean;
  onBatch(segments: Segment[]): void;
  onClear(): void;
}

let strokeCounter = 0;

export function DrawingCanvas({ segments, disabled, onBatch, onClear }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const active = useRef<ActiveStroke | null>(null);
  const [color, setColor] = useState(COLORS[0]!);
  const [width, setWidth] = useState(WIDTHS[1]!);
  const onBatchRef = useRef(onBatch);
  useEffect(() => {
    onBatchRef.current = onBatch;
  }, [onBatch]);

  // Full redraw whenever the committed/pending set changes.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = prepare(canvas);
    drawAll(ctx, segments);
    const a = active.current;
    if (a) {
      const pts = a.lastSent ? [...a.lastSent, ...a.unsent] : a.unsent;
      if (pts.length >= 2) {
        drawSegment(ctx, { strokeId: a.strokeId, color: a.color, width: a.width, points: pts });
      }
    }
  }, [segments]);

  /** Takes unsent points and turns them into protocol-sized segments. */
  const takeSegments = (a: ActiveStroke): Segment[] => {
    const out: Segment[] = [];
    const max = LIMITS.maxPointsPerSegment * 2;
    while (a.unsent.length > 0) {
      const head = a.lastSent ? [...a.lastSent] : [];
      const take = a.unsent.splice(0, max - head.length);
      const points = [...head, ...take];
      out.push({ strokeId: a.strokeId, color: a.color, width: a.width, points });
      a.lastSent = [points[points.length - 2]!, points[points.length - 1]!];
    }
    return out;
  };

  // Batch pending points on a fixed interval instead of per pointer event.
  useEffect(() => {
    const timer = setInterval(() => {
      const a = active.current;
      if (a && a.unsent.length > 0) onBatchRef.current(takeSegments(a));
    }, FLUSH_MS);
    return () => clearInterval(timer);
  }, []);

  const toLogical = (e: React.PointerEvent | PointerEvent): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const x = Math.round(((e.clientX - rect.left) / rect.width) * CANVAS_W);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * CANVAS_H);
    return [Math.min(CANVAS_W, Math.max(0, x)), Math.min(CANVAS_H, Math.max(0, y))];
  };

  const addPoint = (x: number, y: number) => {
    const a = active.current;
    if (!a) return;
    const n = a.unsent.length;
    const prev: [number, number] | null =
      n >= 2 ? [a.unsent[n - 2]!, a.unsent[n - 1]!] : a.lastSent;
    if (prev && prev[0] === x && prev[1] === y) return;
    a.unsent.push(x, y);
    const ctx = canvasRef.current!.getContext("2d")!;
    drawSegment(ctx, {
      strokeId: a.strokeId,
      color: a.color,
      width: a.width,
      points: prev ? [prev[0], prev[1], x, y] : [x, y],
    });
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (disabled || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    active.current = {
      strokeId: `${Date.now().toString(36)}${(strokeCounter++).toString(36)}`,
      color,
      width,
      unsent: [],
      lastSent: null,
    };
    addPoint(...toLogical(e));
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!active.current) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
    for (const ev of events) addPoint(...toLogical(ev));
  };

  const endStroke = () => {
    const a = active.current;
    if (!a) return;
    if (a.unsent.length > 0) onBatchRef.current(takeSegments(a));
    active.current = null;
  };

  return (
    <div className="draw">
      <canvas
        ref={canvasRef}
        className={`canvas ${disabled ? "" : "canvas-active"}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endStroke}
        onPointerCancel={endStroke}
        onLostPointerCapture={endStroke}
      />
      <div className="toolbar" aria-label="ペン">
        {COLORS.map((c) => (
          <button
            key={c}
            type="button"
            className={`swatch ${c === color ? "selected" : ""}`}
            style={{ background: c }}
            aria-label={c === "#ffffff" ? "消しゴム" : `色 ${c}`}
            onClick={() => setColor(c)}
            disabled={disabled}
          />
        ))}
        {WIDTHS.map((w) => (
          <button
            key={w}
            type="button"
            className={`width ${w === width ? "selected" : ""}`}
            onClick={() => setWidth(w)}
            disabled={disabled}
            aria-label={`太さ ${w}`}
          >
            <span style={{ width: w, height: w }} />
          </button>
        ))}
        <button type="button" onClick={onClear} disabled={disabled}>
          全部消す
        </button>
      </div>
    </div>
  );
}
