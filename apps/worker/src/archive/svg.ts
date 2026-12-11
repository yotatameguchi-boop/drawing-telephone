import { LIMITS, type Segment } from "@dt/protocol";

/**
 * Renders a drawing to SVG. Input is schema-validated (hex colors, integer
 * coordinates), so no user text reaches the markup.
 */
export function renderSvg(segments: readonly Segment[]): string {
  const paths = segments.map((s) => {
    const p = s.points;
    let d = `M${p[0]} ${p[1]}`;
    if (p.length === 2) d += "l0.01 0";
    for (let i = 2; i < p.length; i += 2) d += `L${p[i]} ${p[i + 1]}`;
    return `<path d="${d}" stroke="${s.color.toLowerCase()}" stroke-width="${s.width}"/>`;
  });
  const { canvasWidth: w, canvasHeight: h } = LIMITS;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">` +
    `<rect width="${w}" height="${h}" fill="#ffffff"/>` +
    `<g fill="none" stroke-linecap="round" stroke-linejoin="round">${paths.join("")}</g></svg>`
  );
}
