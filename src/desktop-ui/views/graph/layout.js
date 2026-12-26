export const NODE = { w: 220, h: 88, gx: 26, gy: 64, pad: 20 };

export function layout(nodes) {
  const byId = new Map(nodes.map((a) => [a.id, a]));
  const depth = new Map();
  const dep = (id, seen = new Set()) => {
    if (depth.has(id)) return depth.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    const a = byId.get(id);
    const d = a && byId.has(a.parentId) ? dep(a.parentId, seen) + 1 : 0;
    seen.delete(id);
    depth.set(id, d); return d;
  };
  nodes.forEach((a) => dep(a.id));
  const layers = [];
  nodes.forEach((a) => { const d = depth.get(a.id); (layers[d] = layers[d] || []).push(a); });
  const rows = layers.filter(Boolean);
  const maxN = Math.max(1, ...rows.map((r) => r.length));
  const width = NODE.pad * 2 + maxN * (NODE.w + NODE.gx) - NODE.gx;
  const height = NODE.pad * 2 + Math.max(1, rows.length) * (NODE.h + NODE.gy) - NODE.gy;
  const pos = new Map();
  rows.forEach((r, d) => r.forEach((a, i) => {
    const rowW = r.length * (NODE.w + NODE.gx) - NODE.gx;
    pos.set(a.id, { x: (width - rowW) / 2 + i * (NODE.w + NODE.gx), y: NODE.pad + d * (NODE.h + NODE.gy), row: d, col: i });
  }));
  return { pos, width, height };
}
export function edgePath(a, b, kind) {
  const { w, h } = NODE;
  if (a.row === b.row) {
    if (Math.abs(a.col - b.col) === 1) { const y = a.y + h / 2 + (kind === 'result' ? 16 : 0), left = a.x < b.x; return `M${left ? a.x + w : a.x} ${y}L${left ? b.x : b.x + w} ${y}`; }
    const x1 = a.x + w / 2, x2 = b.x + w / 2; // skip over neighbours: arc above the row
    return `M${x1} ${a.y}C${x1} ${a.y - 50} ${x2} ${a.y - 50} ${x2} ${a.y}`;
  }
  const down = a.y < b.y, centerA = a.x + w / 2, centerB = b.x + w / 2;
  const x1 = centerA + (kind === 'result' ? 20 : Math.max(-w / 4, Math.min(w / 4, (centerB - centerA) / 3)));
  const x2 = centerB + (kind === 'result' ? 20 : 0);
  const y1 = a.y + (down ? h : 0), y2 = b.y + (down ? 0 : h), my = (y1 + y2) / 2;
  return `M${x1} ${y1}C${x1} ${my} ${x2} ${my} ${x2} ${y2}`;
}
