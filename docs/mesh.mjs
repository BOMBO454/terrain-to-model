export const BASE_MM = 3.5;
export const SOURCES = `© OpenStreetMap contributors. https://www.openstreetmap.org/copyright
Produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.
The organisations in charge of the Copernicus programme by law or by delegation do not incur any liability for any use of the Copernicus WorldDEM-30.`;

export async function loadAtlas(prefix = './assets/', read = fetch) {
  const [meta, raster] = await Promise.all([read(`${prefix}atlas.json`), read(`${prefix}surface.dat`)]);
  if (!meta.ok || !raster.ok || !raster.body) throw new Error('Данные карты недоступны.');
  const info = await meta.json();
  const stream = raster.body.pipeThrough(new DecompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  const cells = info.samples ** 2;
  if (buffer.byteLength !== cells * 4) throw new Error('Данные высот повреждены.');
  return { ...info, ground: new Int16Array(buffer, 0, cells), surface: new Int16Array(buffer, cells * 2, cells) };
}

export const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function fitZone(zone, ratio, span) {
  const maxH = Math.min(span, span / ratio);
  const minH = Math.min(maxH, Math.max(55, 55 / ratio));
  const h = clamp(Math.sqrt(zone.w * zone.h / ratio), minH, maxH);
  const w = h * ratio;
  return { x: clamp(zone.x + zone.w / 2 - w / 2, 0, Math.max(0, span - w)), y: clamp(zone.y + zone.h / 2 - h / 2, 0, Math.max(0, span - h)), w, h };
}

export function sample(atlas, array, x, y) {
  const n = atlas.samples;
  const gx = clamp(x / atlas.step, 0, n - 1);
  const gy = clamp(y / atlas.step, 0, n - 1);
  const ix = Math.min(Math.floor(gx), n - 2);
  const iy = Math.min(Math.floor(gy), n - 2);
  const dx = gx - ix;
  const dy = gy - iy;
  const i = iy * n + ix;
  return ((array[i] * (1 - dx) + array[i + 1] * dx) * (1 - dy) + (array[i + n] * (1 - dx) + array[i + n + 1] * dx) * dy) / 20;
}

export function lowestElevation(atlas, zone) {
  const firstX = Math.ceil(zone.x / atlas.step);
  const firstY = Math.ceil(zone.y / atlas.step);
  const lastX = Math.floor((zone.x + zone.w) / atlas.step);
  const lastY = Math.floor((zone.y + zone.h) / atlas.step);
  let low = Math.min(
    sample(atlas, atlas.surface, zone.x, zone.y),
    sample(atlas, atlas.surface, zone.x + zone.w, zone.y),
    sample(atlas, atlas.surface, zone.x, zone.y + zone.h),
    sample(atlas, atlas.surface, zone.x + zone.w, zone.y + zone.h),
  );
  for (let y = firstY; y <= lastY; y++) {
    for (let x = firstX; x <= lastX; x++) {
      low = Math.min(low, atlas.surface[y * atlas.samples + x] / 20);
    }
    low = Math.min(low, sample(atlas, atlas.surface, zone.x, y * atlas.step), sample(atlas, atlas.surface, zone.x + zone.w, y * atlas.step));
  }
  for (let x = firstX; x <= lastX; x++) {
    low = Math.min(low, sample(atlas, atlas.surface, x * atlas.step, zone.y), sample(atlas, atlas.surface, x * atlas.step, zone.y + zone.h));
  }
  return low;
}

export function tileMesh(atlas, zone, config, column, row, low, preview = false) {
  const { cols, rows, width, height } = config;
  const geographicWidth = zone.w / cols;
  const geographicHeight = zone.h / rows;
  const scale = (cols * width) / zone.w;
  const areaLoad = Math.sqrt(cols * rows / 4);
  const maxSegments = preview ? Math.max(25, Math.round(125 / Math.max(1, areaLoad))) : Math.max(95, Math.round(250 / Math.max(1, areaLoad)));
  const density = preview ? 6.5 : atlas.step;
  const nx = clamp(Math.ceil(geographicWidth / density), 7, maxSegments);
  const ny = clamp(Math.ceil(geographicHeight / density), 7, maxSegments);
  const southRow = rows - 1 - row;
  const topCount = (nx + 1) * (ny + 1);
  const rimSize = 2 * (nx + ny);
  const vertices = new Float32Array((topCount + rimSize + 1) * 3);
  const tint = preview ? new Float32Array(topCount + rimSize + 1) : null;
  const triangles = new Uint32Array((nx * ny * 2 + rimSize * 3) * 3);
  const rim = [];
  let f = 0;
  const add = (a, b, c) => { triangles[f++] = a; triangles[f++] = b; triangles[f++] = c; };

  for (let y = 0; y <= ny; y++) {
    for (let x = 0; x <= nx; x++) {
      const i = y * (nx + 1) + x;
      const gx = zone.x + ((column + x / nx) / cols) * zone.w;
      const gy = zone.y + ((southRow + y / ny) / rows) * zone.h;
      const z = sample(atlas, atlas.surface, gx, gy);
      vertices[i * 3] = x / nx * width;
      vertices[i * 3 + 1] = y / ny * height;
      vertices[i * 3 + 2] = BASE_MM + Math.max(0, z - low) * scale;
      if (tint) tint[i] = clamp((z - sample(atlas, atlas.ground, gx, gy) + .9) / 10, -.17, 1);
      if (x < nx && y < ny) {
        const next = i + nx + 1;
        add(i, i + 1, next + 1);
        add(i, next + 1, next);
      }
    }
  }
  for (let x = 0; x < nx; x++) rim.push(x);
  for (let y = 0; y < ny; y++) rim.push(y * (nx + 1) + nx);
  for (let x = nx; x > 0; x--) rim.push(ny * (nx + 1) + x);
  for (let y = ny; y > 0; y--) rim.push(y * (nx + 1));
  const center = topCount + rim.length;
  vertices.set([width / 2, height / 2, 0], center * 3);
  for (let i = 0; i < rim.length; i++) {
    const j = (i + 1) % rim.length;
    const lower = topCount + i;
    const nextLower = topCount + j;
    vertices.set(vertices.subarray(rim[i] * 3, rim[i] * 3 + 2), lower * 3);
    add(lower, nextLower, rim[j]);
    add(lower, rim[j], rim[i]);
    add(center, nextLower, lower);
  }
  return { vertices, triangles, tint };
}

function stl({ vertices, triangles }) {
  const buffer = new ArrayBuffer(84 + triangles.length / 3 * 50);
  const bytes = new Uint8Array(buffer);
  bytes.set(new TextEncoder().encode('Ulyanovsk | millimeter | OpenStreetMap contributors and Copernicus DEM'));
  const view = new DataView(buffer);
  view.setUint32(80, triangles.length / 3, true);
  for (let t = 0, begin = 84; t < triangles.length; t += 3, begin += 50) {
    const a = triangles[t] * 3, b = triangles[t + 1] * 3, c = triangles[t + 2] * 3;
    const ux = vertices[b] - vertices[a], uy = vertices[b + 1] - vertices[a + 1], uz = vertices[b + 2] - vertices[a + 2];
    const vx = vertices[c] - vertices[a], vy = vertices[c + 1] - vertices[a + 1], vz = vertices[c + 2] - vertices[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    const magnitude = Math.hypot(x, y, z);
    view.setFloat32(begin, x / magnitude, true);
    view.setFloat32(begin + 4, y / magnitude, true);
    view.setFloat32(begin + 8, z / magnitude, true);
    for (let k = 0; k < 3; k++) {
      const index = triangles[t + k] * 3;
      for (let p = 0; p < 3; p++) view.setFloat32(begin + 12 + (k * 3 + p) * 4, vertices[index + p], true);
    }
  }
  return new Blob([bytes], { type: 'model/stl' });
}

function lines(length, line) {
  const chunks = [];
  for (let i = 0; i < length;) {
    const end = Math.min(i + 4096, length);
    let chunk = '';
    for (; i < end; i += 3) chunk += line(i);
    chunks.push(chunk);
  }
  return chunks;
}

const decimal = number => Number(number.toFixed(5));
const objHeader = `# Ulyanovsk / millimeters / Z up\n${SOURCES.split('\n').map(line => `# ${line}`).join('\n')}\n`;

function objParts({ vertices, triangles }, name, x = 0, y = 0, first = 1) {
  const points = lines(vertices.length, i => `v ${decimal(vertices[i]+x)} ${decimal(vertices[i+1]+y)} ${decimal(vertices[i+2])}\n`);
  const faces = lines(triangles.length, i => `f ${triangles[i]+first} ${triangles[i+1]+first} ${triangles[i+2]+first}\n`);
  return [`o ${name}\n`, ...points, ...faces];
}

const TYPES = `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`;
const RELATIONSHIPS = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`;

function threeMf({ vertices, triangles }, name) {
  const start = `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xml:lang="ru-RU" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Title">${name}</metadata><metadata name="Description">${SOURCES}</metadata><resources><object id="1" type="model"><mesh><vertices>`;
  const points = lines(vertices.length, i => `<vertex x="${decimal(vertices[i])}" y="${decimal(vertices[i+1])}" z="${decimal(vertices[i+2])}"/>\n`);
  const faces = lines(triangles.length, i => `<triangle v1="${triangles[i]}" v2="${triangles[i+1]}" v3="${triangles[i+2]}"/>\n`);
  return zip([
    ['[Content_Types].xml', new Blob([TYPES])], ['_rels/.rels', new Blob([RELATIONSHIPS])],
    ['3D/3dmodel.model', new Blob([start, ...points, '</vertices><triangles>', ...faces, '</triangles></mesh></object></resources><build><item objectid="1"/></build></model>'])],
  ], 'model/3mf');
}

const crcTable = new Uint32Array(256);
for (let i = 0; i < crcTable.length; i++) {
  let value = i;
  for (let b = 0; b < 8; b++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  crcTable[i] = value;
}

async function zip(entries, type = 'application/zip', compress = true) {
  const encoder = new TextEncoder();
  const files = [];
  const directory = [];
  let offset = 0;
  let size = 0;
  for (const [path, file] of entries) {
    const name = encoder.encode(path);
    const data = new Uint8Array(await file.arrayBuffer());
    let crc = 0xffffffff;
    for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
    crc ^= 0xffffffff;
    let packed = file;
    let method = 0;
    if (compress && globalThis.CompressionStream) {
      try {
        const compressed = await new Response(file.stream().pipeThrough(new CompressionStream('deflate-raw'))).blob();
        if (compressed.size < file.size) { packed = compressed; method = 8; }
      } catch { /* ZIP can store entries uncompressed. */ }
    }
    const local = new DataView(new ArrayBuffer(30));
    const central = new DataView(new ArrayBuffer(46));
    local.setUint32(0, 0x04034b50, true);
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    for (const [header, shift] of [[local, 0], [central, 2]]) {
      header.setUint16(4 + shift, 20, true);
      header.setUint16(6 + shift, 0x800, true);
      header.setUint16(8 + shift, method, true);
      header.setUint16(12 + shift, 33, true);
      header.setUint32(14 + shift, crc, true);
      header.setUint32(18 + shift, packed.size, true);
      header.setUint32(22 + shift, data.length, true);
      header.setUint16(26 + shift, name.length, true);
    }
    central.setUint32(42, offset, true);
    files.push(local.buffer, name, packed);
    directory.push(central.buffer, name);
    offset += local.byteLength + name.length + packed.size;
    size += central.byteLength + name.length;
  }
  const tail = new DataView(new ArrayBuffer(22));
  tail.setUint32(0, 0x06054b50, true);
  tail.setUint16(8, entries.length, true);
  tail.setUint16(10, entries.length, true);
  tail.setUint32(12, size, true);
  tail.setUint32(16, offset, true);
  return new Blob([...files, ...directory, tail.buffer], { type });
}

export async function buildExport(atlas, zone, config, format, target, report = () => {}) {
  const low = lowestElevation(atlas, zone);
  const tiles = config.cols * config.rows;
  if (target === 'assembly' && format === 'obj') {
    const parts = [objHeader];
    let first = 1;
    for (let index = 0; index < tiles; index++) {
      const row = Math.floor(index / config.cols);
      const column = index % config.cols;
      report(index + 1, tiles);
      const mesh = tileMesh(atlas, zone, config, column, row, low);
      parts.push(...objParts(mesh, `r${row + 1}-c${column + 1}`, column * config.width, (config.rows - 1 - row) * config.height, first));
      first += mesh.vertices.length / 3;
    }
    return { filename: 'ulyanovsk-assembled.obj', blob: new Blob(parts, { type: 'text/plain' }) };
  }
  const requested = target === 'all' ? Array.from({ length: tiles }, (_, index) => index) : [Number(target)];
  const entries = [];
  for (const index of requested) {
    const row = Math.floor(index / config.cols);
    const column = index % config.cols;
    report(entries.length + 1, requested.length);
    const mesh = tileMesh(atlas, zone, config, column, row, low);
    const name = `ulyanovsk-r${row + 1}-c${column + 1}`;
    let file;
    if (format === 'stl') file = stl(mesh);
    else if (format === '3mf') file = await threeMf(mesh, name);
    else if (format === 'obj') file = new Blob([objHeader, ...objParts(mesh, name)], { type: 'text/plain' });
    else throw new Error('Неизвестный формат.');
    entries.push([`${name}.${format}`, file]);
  }
  if (entries.length === 1) return { filename: entries[0][0], blob: entries[0][1] };
  entries.push(['README.txt', new Blob([`Ульяновск в объёме\nПлитки ${config.cols} × ${config.rows} по ${config.width} × ${config.height} мм.\nВ именах файлов r — ряд с севера, c — столбец с запада. Импортируйте в миллиметрах.\n\n${SOURCES}`])]);
  return { filename: `ulyanovsk-${config.cols}x${config.rows}-${format}.zip`, blob: await zip(entries, 'application/zip', format !== '3mf') };
}
