const roadStyles = {
  path: { minZoom: 2.2, width: .85, maxWidth: 1.9, fill: '#f4eee1', casing: '#8a8c77' },
  service: { minZoom: 1.5, width: 1.05, maxWidth: 2.8, fill: '#f5f3e8', casing: '#969a8d' },
  local: { minZoom: 1, width: 1.55, maxWidth: 4.8, fill: '#fdfaf0', casing: '#93998c' },
  collector: { minZoom: 1, width: 2.35, maxWidth: 7, fill: '#fbe6b8', casing: '#ab966c' },
  major: { minZoom: 1, width: 3, maxWidth: 9, fill: '#f6c977', casing: '#9f7b47' },
};

export async function loadRoadLayer(prefix, read = fetch) {
  try {
    const response = await read(`${prefix}roads.json`);
    if (!response.ok) return null;
    const { groups, labels } = await response.json();
    const paths = Object.entries(roadStyles).map(([kind, style]) => {
      const path = new Path2D();
      for (const line of groups[kind]) {
        path.moveTo(line[0], line[1]);
        for (let i = 2; i < line.length; i += 2) path.lineTo(line[i], line[i + 1]);
      }
      return { ...style, path };
    });
    return { paths, labels };
  } catch {
    return null;
  }
}

export function drawRoadLayer(context, { paths }, { span, west, north }, width, height, zoom) {
  const sx = width / span;
  const sy = height / span;
  context.save();
  context.transform(sx, 0, 0, -sy, -west * sx, north * sy);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  const visible = paths.filter(style => zoom >= style.minZoom);
  for (const style of visible) {
    const lineWidth = Math.min(style.maxWidth, style.width * Math.sqrt(zoom));
    context.lineWidth = (lineWidth + .85) / sx;
    context.strokeStyle = style.casing;
    context.stroke(style.path);
  }
  for (const style of visible) {
    context.lineWidth = Math.min(style.maxWidth, style.width * Math.sqrt(zoom)) / sx;
    context.strokeStyle = style.fill;
    context.stroke(style.path);
  }
  context.restore();
}

export function drawRoadNames(context, { labels }, mx, my, width, height, zoom, features) {
  if (zoom < 1.5) return;
  const occupied = [];
  const used = new Set();
  context.save();
  context.font = '600 11px Segoe UI, sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.lineJoin = 'round';
  context.lineWidth = 3;
  context.strokeStyle = '#fbfaf2';
  context.fillStyle = '#4e513d';
  for (const [name, [gx, gy]] of Object.entries(features)) {
    const x = mx(gx), y = my(gy);
    const radius = context.measureText(name).width / 2 + 10;
    occupied.push([x - radius, y - 13, x + radius, y + 13]);
  }
  for (const [kind, name, gx, gy] of labels) {
    if (used.has(name) || kind === 'local' && zoom < 2.25 || kind === 'path' && zoom < 3.5) continue;
    const x = mx(gx), y = my(gy);
    if (x < 10 || x > width - 10 || y < 54 || y > height - 46) continue;
    const radius = context.measureText(name).width / 2 + 7;
    if (x - radius < 4 || x + radius > width - 4) continue;
    const frame = [x - radius, y - 9, x + radius, y + 9];
    if (occupied.some(rect => frame[0] < rect[2] && frame[2] > rect[0] && frame[1] < rect[3] && frame[3] > rect[1])) continue;
    context.strokeText(name, x, y);
    context.fillText(name, x, y);
    occupied.push(frame);
    used.add(name);
    if (used.size === 18) break;
  }
  context.restore();
}
