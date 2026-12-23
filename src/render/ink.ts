import { getStroke } from 'perfect-freehand';
import type { Stroke } from '../core/model';

export interface Pt { x: number; y: number }
export const HL_ALPHA = 0.35;

export function strokePoints(s: Stroke): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < s.points.length; i += 3) out.push([s.points[i], s.points[i + 1], s.points[i + 2]]);
  return out;
}
const f = (n: number) => Math.round(n * 100) / 100;

/** 펜 획의 외곽선을 SVG 경로로. 화면(Path2D)과 PDF 출력이 같은 경로를 사용하므로 위치가 일치한다. */
export function penPath(s: Stroke, complete = true): string {
  const outline = getStroke(strokePoints(s), {
    size: s.size, thinning: s.pressure ? 0.6 : 0.35, smoothing: 0.65, streamline: 0.52,
    simulatePressure: !s.pressure, last: complete,
  });
  if (outline.length < 2) return '';
  let d = `M${f(outline[0][0])} ${f(outline[0][1])}`;
  for (let i = 0; i < outline.length; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % outline.length];
    d += `Q${f(x0)} ${f(y0)} ${f((x0 + x1) / 2)} ${f((y0 + y1) / 2)}`;
  }
  return d + 'Z';
}

/** 형광펜: 일정 굵기의 중심선 */
export function highlightPath(s: Stroke): string {
  const p = s.points;
  if (!p.length) return '';
  let d = `M${f(p[0])} ${f(p[1])}`;
  for (let i = 3; i < p.length; i += 3) d += `L${f(p[i])} ${f(p[i + 1])}`;
  if (p.length === 3) d += `L${f(p[0] + 0.1)} ${f(p[1])}`;
  return d;
}

const cache = new WeakMap<Stroke, Path2D>();
export function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke, live = false): void {
  let path = live ? undefined : cache.get(s);
  if (!path) {
    path = new Path2D(s.tool === 'pen' ? penPath(s, !live) : highlightPath(s));
    if (!live) cache.set(s, path);
  }
  ctx.save();
  if (s.tool === 'pen') { ctx.fillStyle = s.color; ctx.fill(path); }
  else {
    ctx.globalAlpha = HL_ALPHA; ctx.strokeStyle = s.color; ctx.lineWidth = s.size;
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.stroke(path);
  }
  ctx.restore();
}
/** 형광펜을 먼저 그려 펜 글씨가 흐려지지 않게 한다 */
export function drawStrokes(ctx: CanvasRenderingContext2D, strokes: Stroke[]): void {
  for (const s of strokes) if (s.tool === 'hl') drawStroke(ctx, s);
  for (const s of strokes) if (s.tool === 'pen') drawStroke(ctx, s);
}

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

/** 긴 선분 중간도 지워지도록 일정 간격으로 점을 보간 */
function densify(points: number[], step: number): number[] {
  const out = points.slice(0, 3);
  for (let i = 3; i < points.length; i += 3) {
    const n = Math.max(1, Math.ceil(Math.hypot(points[i] - points[i - 3], points[i + 1] - points[i - 2]) / step));
    for (let k = 1; k <= n; k++) for (let j = 0; j < 3; j++) out.push(points[i - 3 + j] + ((points[i + j] - points[i - 3 + j]) * k) / n);
  }
  return out;
}

/** mode stroke: 닿은 획 전체 삭제, partial: 닿은 부분만 잘라냄. 변화가 없으면 원래 배열을 반환 */
export function erase(strokes: Stroke[], a: Pt, b: Pt, radius: number, mode: 'stroke' | 'partial', newId: () => string): Stroke[] {
  let changed = false;
  const out: Stroke[] = [];
  for (const s of strokes) {
    const r = radius + s.size / 2;
    const pts = densify(s.points, Math.max(0.5, radius / 2));
    const touches = (i: number) => distToSegment(pts[i], pts[i + 1], a.x, a.y, b.x, b.y) <= r;
    let hit = false;
    for (let i = 0; i < pts.length && !hit; i += 3) hit = touches(i);
    if (!hit) { out.push(s); continue; }
    changed = true;
    if (mode === 'stroke') continue;
    let run: number[] = [];
    const flush = () => { if (run.length >= 6) out.push({ ...s, id: newId(), points: run }); run = []; };
    for (let i = 0; i < pts.length; i += 3) {
      if (touches(i)) flush();
      else run.push(pts[i], pts[i + 1], pts[i + 2]);
    }
    flush();
  }
  return changed ? out : strokes;
}

export function pointInPolygon(x: number, y: number, poly: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** 점의 절반 이상이 올가미 안에 있는 획 */
export function lassoSelect(strokes: Stroke[], poly: Pt[]): Stroke[] {
  if (poly.length < 3) return [];
  return strokes.filter((s) => {
    let n = 0;
    for (let i = 0; i < s.points.length; i += 3) if (pointInPolygon(s.points[i], s.points[i + 1], poly)) n++;
    return n * 2 >= s.points.length / 3;
  });
}

export function strokesBounds(strokes: Stroke[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes) for (let i = 0; i < s.points.length; i += 3) {
    x0 = Math.min(x0, s.points[i] - s.size / 2); y0 = Math.min(y0, s.points[i + 1] - s.size / 2);
    x1 = Math.max(x1, s.points[i] + s.size / 2); y1 = Math.max(y1, s.points[i + 1] + s.size / 2);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 길게 멈췄을 때 직선으로 바꿔도 되는지: 충분히 길고, 시작~끝 직선에서 크게 벗어나지 않은 획 */
export function isNearlyStraight(points: number[], minLength: number): boolean {
  const n = points.length;
  if (n < 6) return false;
  const [ax, ay, bx, by] = [points[0], points[1], points[n - 3], points[n - 2]];
  const chord = Math.hypot(bx - ax, by - ay);
  if (chord < minLength) return false;
  for (let i = 0; i < n; i += 3) if (distToSegment(points[i], points[i + 1], ax, ay, bx, by) > chord * 0.08) return false;
  return true;
}

/** 시작점에서 끝점까지의 직선 획. 수평·수직에서 4도 이내면 맞춘다. */
export function linePoints(ax: number, ay: number, bx: number, by: number): number[] {
  const angle = (Math.atan2(Math.abs(by - ay), Math.abs(bx - ax)) * 180) / Math.PI;
  if (angle < 4) by = ay;
  else if (angle > 86) bx = ax;
  const out: number[] = [];
  for (let i = 0; i <= 24; i++) out.push(ax + ((bx - ax) * i) / 24, ay + ((by - ay) * i) / 24, 0.5);
  return out;
}

function rdp(pts: Pt[], eps: number): Pt[] {
  if (pts.length <= 2) return pts;
  let maxD = 0, idx = 0;
  const a = pts[0], b = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = distToSegment(pts[i].x, pts[i].y, a.x, a.y, b.x, b.y);
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (maxD <= eps) return [a, b];
  return [...rdp(pts.slice(0, idx + 1), eps).slice(0, -1), ...rdp(pts.slice(idx), eps)];
}

function polylinePoints(verts: Pt[], closed = true): number[] {
  const out: number[] = [];
  const count = closed ? verts.length : verts.length - 1;
  for (let i = 0; i < count; i++) {
    const a = verts[i], b = verts[(i + 1) % verts.length];
    const steps = 16;
    for (let k = i === 0 ? 0 : 1; k <= steps; k++) {
      out.push(a.x + ((b.x - a.x) * k) / steps, a.y + ((b.y - a.y) * k) / steps, 0.5);
    }
  }
  return out;
}

/** 끝에서 잠시 멈췄을 때 직선·원/타원·사각형·삼각형으로 자동 보정한다. 해당 없으면 null. */
export function detectShapePoints(points: number[], minLength: number): number[] | null {
  const n = points.length;
  if (n < 6) return null;
  // 1. 직선
  if (isNearlyStraight(points, minLength)) {
    return linePoints(points[0], points[1], points[n - 3], points[n - 2]);
  }
  const pts: Pt[] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let pathLen = 0;
  for (let i = 0; i < n; i += 3) {
    const x = points[i], y = points[i + 1];
    if (pts.length) pathLen += Math.hypot(x - pts[pts.length - 1].x, y - pts[pts.length - 1].y);
    pts.push({ x, y });
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const w = maxX - minX, h = maxY - minY;
  const diag = Math.hypot(w, h);
  if (diag < minLength * 1.1 || pathLen < diag * 1.9) return null;
  const closeDist = Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y);
  if (closeDist > Math.max(minLength * 0.65, diag * 0.3)) return null;

  // 2. 원 / 타원 판정 (정사각형 꼭짓점은 r ≈ 1.414이므로 errMax > 0.35로 자동 배제됨)
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const rx = w / 2, ry = h / 2;
  if (rx > 8 && ry > 8) {
    let errSum = 0, errMax = 0;
    for (const p of pts) {
      const err = Math.abs(Math.hypot((p.x - cx) / rx, (p.y - cy) / ry) - 1);
      errSum += err;
      if (err > errMax) errMax = err;
    }
    if (errSum / pts.length < 0.13 && errMax < 0.32) {
      const isCircle = Math.abs(rx - ry) / Math.max(rx, ry) < 0.16;
      const rX = isCircle ? (rx + ry) / 2 : rx;
      const rY = isCircle ? (rx + ry) / 2 : ry;
      const out: number[] = [];
      const segs = 48;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        out.push(cx + Math.cos(a) * rX, cy + Math.sin(a) * rY, 0.5);
      }
      return out;
    }
  }

  // 3. 삼각형 / 사각형 판정 (RDP 단순화)
  const simp = rdp(pts, diag * 0.065);
  const verts: Pt[] = [];
  for (const v of simp) {
    if (!verts.length || Math.hypot(v.x - verts[verts.length - 1].x, v.y - verts[verts.length - 1].y) > diag * 0.14) verts.push(v);
  }
  if (verts.length > 2 && Math.hypot(verts[0].x - verts[verts.length - 1].x, verts[0].y - verts[verts.length - 1].y) < diag * 0.22) {
    verts.pop();
  }
  if (verts.length === 3 || verts.length === 4) {
    let maxEdgeErr = 0;
    for (const p of pts) {
      let best = Infinity;
      for (let i = 0; i < verts.length; i++) {
        const a = verts[i], b = verts[(i + 1) % verts.length];
        best = Math.min(best, distToSegment(p.x, p.y, a.x, a.y, b.x, b.y));
      }
      if (best > maxEdgeErr) maxEdgeErr = best;
    }
    if (maxEdgeErr <= diag * 0.1) {
      if (verts.length === 4) {
        // 변이 대부분 수평/수직에 가까우면 반듯한 직사각형으로 스냅
        const aligned = verts.every((v, i) => {
          const u = verts[(i + 1) % 4];
          const ang = (Math.atan2(Math.abs(u.y - v.y), Math.abs(u.x - v.x)) * 180) / Math.PI;
          return ang < 14 || ang > 76;
        });
        if (aligned) {
          return polylinePoints([
            { x: minX, y: minY }, { x: maxX, y: minY },
            { x: maxX, y: maxY }, { x: minX, y: maxY },
          ]);
        }
      }
      return polylinePoints(verts);
    }
  }
  return null;
}

export function translateStroke(s: Stroke, dx: number, dy: number): Stroke {
  return { ...s, points: s.points.map((v, i) => (i % 3 === 0 ? v + dx : i % 3 === 1 ? v + dy : v)) };
}
