import { LIMITS, type Segment } from "@dt/protocol";

export const CANVAS_W = LIMITS.canvasWidth;
export const CANVAS_H = LIMITS.canvasHeight;

export function prepare(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = CANVAS_W * dpr;
  const h = CANVAS_H * dpr;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  return ctx;
}

export function drawSegment(ctx: CanvasRenderingContext2D, seg: Segment): void {
  const p = seg.points;
  ctx.strokeStyle = seg.color;
  ctx.lineWidth = seg.width;
  ctx.beginPath();
  ctx.moveTo(p[0]!, p[1]!);
  if (p.length === 2) ctx.lineTo(p[0]! + 0.01, p[1]!);
  for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i]!, p[i + 1]!);
  ctx.stroke();
}

export function drawAll(ctx: CanvasRenderingContext2D, segments: readonly Segment[]): void {
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  for (const s of segments) drawSegment(ctx, s);
}
