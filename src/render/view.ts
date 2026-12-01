/** 화면(CSS px) = 페이지 좌표 * scale + (tx, ty) */
export interface View { scale: number; tx: number; ty: number }

export const toPage = (v: View, x: number, y: number) => ({ x: (x - v.tx) / v.scale, y: (y - v.ty) / v.scale });
export const toScreen = (v: View, x: number, y: number) => ({ x: x * v.scale + v.tx, y: y * v.scale + v.ty });

export function fitView(pageW: number, pageH: number, boxW: number, boxH: number, margin = 8): View {
  const scale = Math.max(0.05, Math.min((boxW - margin * 2) / pageW, (boxH - margin * 2) / pageH));
  return { scale, tx: (boxW - pageW * scale) / 2, ty: (boxH - pageH * scale) / 2 };
}
/** (cx,cy) 아래의 페이지 지점을 고정한 채 확대 */
export function zoomAt(v: View, factor: number, cx: number, cy: number, min: number, max: number): View {
  const scale = Math.min(max, Math.max(min, v.scale * factor));
  const k = scale / v.scale;
  return { scale, tx: cx - (cx - v.tx) * k, ty: cy - (cy - v.ty) * k };
}
/** 페이지가 화면 밖으로 사라지지 않게 제한. 화면보다 작으면 가운데 정렬 */
export function clampView(v: View, pageW: number, pageH: number, boxW: number, boxH: number, margin = 40): View {
  const axis = (t: number, size: number, box: number) =>
    size <= box ? (box - size) / 2 : Math.min(margin, Math.max(box - size - margin, t));
  return { scale: v.scale, tx: axis(v.tx, pageW * v.scale, boxW), ty: axis(v.ty, pageH * v.scale, boxH) };
}
/** 화면 크기 변경(회전 등) 시 보던 중심 지점을 유지 */
export function recenter(v: View, oldW: number, oldH: number, newW: number, newH: number, factor: number): View {
  const c = toPage(v, oldW / 2, oldH / 2);
  const scale = v.scale * factor;
  return { scale, tx: newW / 2 - c.x * scale, ty: newH / 2 - c.y * scale };
}
