/** Telling a scribble (rub this out) from quick handwriting. All in screen pixels. */
export type Dot = { x: number; y: number };

/** Longest a scribble may take. */
const MAX_MS = 2500;
/** Letters are smaller than this on screen, or drawn slower than this. */
const MIN_SPAN = 36;
const MIN_SPEED = 0.55; // px per ms
/** Swings back and forth, each covering this share of the scribble's size. */
const MIN_SWINGS = 6;
const SWING_SHARE = 0.4;
/** How near the pen must pass to count as touching something. */
const REACH = 5;

function boundsOf(points: Dot[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

/** Split a stroke where it turns back along one axis, ignoring small wobbles. */
function swingsAlong(points: Dot[], axis: "x" | "y", threshold: number): Dot[][] {
  const turns = [0];
  let direction = 0;
  let extreme = 0;
  points.forEach((point, index) => {
    const delta = point[axis] - points[extreme][axis];
    if (direction === 0) {
      if (Math.abs(delta) >= threshold) {
        direction = Math.sign(delta);
        extreme = index;
      }
    } else if (delta * direction >= 0) {
      extreme = index;
    } else if (Math.abs(delta) >= threshold) {
      turns.push(extreme);
      direction = -direction;
      extreme = index;
    }
  });
  if (direction === 0) return [];
  turns.push(points.length - 1);
  return turns.slice(1).map((end, index) => points.slice(turns[index], end + 1));
}

/** The swings of a scribble, or null when the stroke is just writing. */
export function scribbleSwings(points: Dot[], durationMs: number): Dot[][] | null {
  if (points.length < 10 || durationMs <= 0 || durationMs > MAX_MS) return null;
  const { minX, minY, maxX, maxY } = boundsOf(points);
  const span = Math.max(maxX - minX, maxY - minY);
  if (span < MIN_SPAN) return null;
  let length = 0;
  for (let index = 1; index < points.length; index += 1) {
    length += Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y);
  }
  if (length / durationMs < MIN_SPEED) return null;
  const across = swingsAlong(points, "x", span * SWING_SHARE);
  const down = swingsAlong(points, "y", span * SWING_SHARE);
  const swings = across.length >= down.length ? across : down;
  return swings.length >= MIN_SWINGS ? swings : null;
}

function segmentDistance(p: Dot, a: Dot, b: Dot) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const size = dx * dx + dy * dy;
  const t = size === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / size));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}

function cross(a: Dot, b: Dot, c: Dot) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function touches(swing: Dot[], line: Dot[]) {
  for (let i = 1; i < swing.length; i += 1) {
    const [a, b] = [swing[i - 1], swing[i]];
    if (line.length === 1 && segmentDistance(line[0], a, b) <= REACH) return true;
    for (let j = 1; j < line.length; j += 1) {
      const [c, d] = [line[j - 1], line[j]];
      if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return true;
      if (segmentDistance(c, a, b) <= REACH || segmentDistance(d, a, b) <= REACH) return true;
      if (segmentDistance(a, c, d) <= REACH || segmentDistance(b, c, d) <= REACH) return true;
    }
  }
  return false;
}

/**
 * Which strokes a scribble rubs out: those it covers and goes over at least
 * twice. Merely touching older writing never counts. Small marks wholly under
 * it (the dot of an i) go with the rest.
 */
export function strokesUnderScribble(swings: Dot[][], strokes: { id: string; lines: Dot[][] }[]): Set<string> {
  const { minX, minY, maxX, maxY } = boundsOf(swings.flat());
  const doomed = new Set<string>();
  const minor: string[] = [];
  for (const { id, lines } of strokes) {
    const all = lines.flat();
    if (all.length === 0) continue;
    const inside =
      all.filter(
        ({ x, y }) => x >= minX - REACH && x <= maxX + REACH && y >= minY - REACH && y <= maxY + REACH,
      ).length / all.length;
    if (inside < 0.5) continue;
    const passes = swings.filter((swing) => lines.some((line) => touches(swing, line))).length;
    if (passes >= 2) doomed.add(id);
    else if (passes === 1 && inside >= 0.9) minor.push(id);
  }
  if (doomed.size > 0) minor.forEach((id) => doomed.add(id));
  return doomed;
}
