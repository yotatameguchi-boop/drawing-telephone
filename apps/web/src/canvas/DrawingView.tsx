import { useEffect, useRef } from "react";
import type { Segment } from "@dt/protocol";
import { drawAll, prepare } from "./render";

/** Read-only rendering of a drawing. */
export function DrawingView({ segments, label }: { segments: readonly Segment[]; label?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (ref.current) drawAll(prepare(ref.current), segments);
  }, [segments]);
  return <canvas ref={ref} className="canvas" role="img" aria-label={label ?? "絵"} />;
}
