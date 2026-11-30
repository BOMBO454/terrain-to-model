import { clamp, fitZone, loadAtlas } from './mesh.mjs';
import { createViewer } from './viewer.mjs';
import { drawRoadLayer, drawRoadNames, loadRoadLayer } from './map-roads.mjs';
import { createWorldMap, findPlaces } from './world-map.mjs';
import { areaExtent, layoutSize, rotateOffset, tileVertices } from './layout.mjs';
import { createBrowserBackend } from './wasm-client.mjs';

const $ = id => document.getElementById(id);
const map = $('map');
const mapWrap = $('map-wrap');
const context = map.getContext('2d');
const configInputs = ['cols', 'rows', 'width', 'height'].map($);
const bedInputs = ['bed-width', 'bed-height'].map($);
const target = $('export-target');
const download = $('download');
const status = $('status');
const viewerMessage = $('viewer-message');
const numbers = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const formats = {
  stl: 'Для большинства слайсеров. Импортируйте в миллиметрах.',
  '3mf': 'Цвета и слои сохраняются в каждой плитке. Филамент слоя можно назначить в слайсере.',
  obj: 'Для Blender и других 3D-просмотрщиков. Координаты в миллиметрах, ось Z вверх.',
};
let atlas;
let zone;
let viewer;
let backend;
let atlasID = 'builtin';
let foundPlaces = [];
let busy = false;
let drag;
let pinch;
let mapView;
let roadLayer;
let roadsVisible = true;
let world;
let draft;
let place;
let stage = 'area';
let loadingModel = false;
let zoneBase;
let atlasImage = './assets/map.webp';
let layoutDrag;
let editedDimension;
let areaPrintScale;
let tilesFitArea = true;
const touches = new Map();
const maxMapZoom = 8;
let previewTimer;
let previewRequest;
let config = { cols: 2, rows: 2, width: 250, height: 250, shape:'square' };

const ratio = () => { const [w,h]=layoutSize(config); return w/h; };
const format = () => document.querySelector('input[name="format"]:checked').value;
const layerNames = ['buildings','roads','paths','trees','water'];
const modelOptions = () => ({...Object.fromEntries(layerNames.map(name=>[name,$(`layer-${name}`).checked])),relief:Number($('terrain-relief').value),road_height:Number($('road-height').value),relief_cap:$('relief-cap').validity.valid?Number($('relief-cap').value):0});

function updateViewerDisplay() {
  const gap=Number($('preview-gap').value);
  $('gap-display').textContent=`${numbers.format(gap)} мм`;
  const selected=/^\d+$/.test(target.value)?Number(target.value):-1;
  viewer?.setDisplay({gap,selected,mono:$('preview-color').value==='mono',shadows:$('preview-shadows').checked});
  drawLayoutMap();
}

function refreshExport() {
  const extension = format();
  $('format-description').textContent = formats[extension];
  const group = target.value === 'all' && config.cols * config.rows > 1;
  const single = target.value === 'assembly' ? 'Скачать макет · OBJ' : `Скачать плитку · ${extension.toUpperCase()}`;
  download.textContent = busy ? 'Готовим файлы…' : group ? 'Скачать плитки · ZIP' : single;
  download.disabled = !atlas || busy || loadingModel;
  target.disabled = !atlas || busy || loadingModel;
}

function refreshTileChoices() {
  const previous = target.value;
  const choices = [new Option('Все плитки', 'all')];
  if (format() === 'obj' && config.cols * config.rows > 1) choices.push(new Option('Макет целиком', 'assembly'));
  for (let r = 0; r < config.rows; r++) {
    for (let c = 0; c < config.cols; c++) choices.push(new Option(`Ряд ${r + 1}, плитка ${c + 1}`, String(r * config.cols + c)));
  }
  target.replaceChildren(...choices);
  target.value = choices.some(option => option.value === previous) ? previous : 'all';
  refreshExport();
  updateViewerDisplay();
}

function refreshBed() {
  const [w, h] = bedInputs.map(input => input.valueAsNumber);
  const fits = config.width <= w + 1e-8 && config.height <= h + 1e-8;
  const fitsRotated = config.height <= w + 1e-8 && config.width <= h + 1e-8;
  const warning = $('bed-warning');
  warning.hidden = fits || !Number.isFinite(w) || !Number.isFinite(h);
  warning.textContent = fitsRotated ? 'Плитка помещается при повороте на 90°.' : 'Плитка больше указанной рабочей зоны.';
}

function refreshAreaAvailability() {
  $('tile-fit-warning').hidden=tilesFitArea;
  $('open-model').disabled=$('stage-model').disabled=!atlas||loadingModel||!tilesFitArea;
}

function fitTilesToArea() {
  const [cols,rows]=layoutSize({...config,width:1,height:1});
  const w=draft.w/cols,h=draft.h/rows;
  const min=Math.max(40/w,40/h),max=Math.min(400/w,400/h);
  tilesFitArea=min <= max + 1e-12;
  refreshAreaAvailability();
  if(!tilesFitArea)return false;
  areaPrintScale=clamp(areaPrintScale,min,max);
  config={...config,width:clamp(w*areaPrintScale,40,400),height:clamp(h*areaPrintScale,40,400)};
  for (const key of ['width','height']) $(key).value=Number(config[key].toFixed(2));
  return true;
}

function updateDraft(next) {
  const previous=draft;
  draft=next;
  if(previous && stage==='area' && !loadingModel && !$('area-aspect').checked &&
      (next.w!==previous.w || next.h!==previous.h)) {
    const newAspect=next.w/next.h, oldAspect=previous.w/previous.h;
    if(Math.abs(newAspect/oldAspect-1)<1e-9) {
      if(tilesFitArea) areaPrintScale=layoutSize(config)[0]/next.w;
    } else if(fitTilesToArea()) refreshBed();
  }
  $('draft-coordinates').textContent=`${next.lat.toFixed(5)}, ${next.lon.toFixed(5)}`;
  refreshMeasurements();
}

function refreshMeasurements() {
  const current = stage === 'area' && draft ? draft : zone;
  const [w,h]=layoutSize(config);
  if (current) {
    const km = [current.w / 1000, current.h / 1000].map(n => numbers.format(n));
    $('area-measure').textContent = `${km[0]} × ${km[1]} км`;
    const scale=Math.round(current.w*1000/w);
    $('scale-measure').textContent = tilesFitArea?`1:${numbers.format(scale)}`:'—';
    if(stage==='area'&&draft) {
      const fields={'area-width':(current.w/1000).toFixed(3),'area-depth':(current.h/1000).toFixed(3),'area-scale':scale,'area-angle':current.angle};
      for(const [id,value] of Object.entries(fields)) if(editedDimension!==id) $(id).value=value;
    }
  }
  $('model-measure').textContent = tilesFitArea?`${numbers.format(w)} × ${numbers.format(h)} мм`:'—';
}

function drawLayoutMap() {
  const canvas=$('layout-map');
  if(!zone||!atlas||!canvas.clientWidth)return;
  const dpr=Math.min(devicePixelRatio||1,2);
  const size=canvas.clientWidth;
  const pixels=Math.round(size*dpr);
  if(canvas.width!==pixels||canvas.height!==pixels){canvas.width=pixels;canvas.height=pixels;}
  const ctx=canvas.getContext('2d');
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,size,size);
  const [layoutWidth,layoutDepth]=layoutSize(config);
  const cx=zone.x+zone.w/2, cy=zone.y+zone.h/2;
  const selection=/^\d+$/.test(target.value)?Number(target.value):-1;
  for(let index=0;index<config.cols*config.rows;index++) {
    const points=tileVertices(index,config).map(([u,v])=>{
      const [x,y]=rotateOffset((u/layoutWidth-.5)*zone.w,(v/layoutDepth-.5)*zone.h,zone.angle);
      return [(cx+x)/atlas.span*size,(1-(cy+y)/atlas.span)*size];
    });
    ctx.beginPath();
    points.forEach(([x,y],i)=>i?ctx.lineTo(x,y):ctx.moveTo(x,y));ctx.closePath();
    ctx.fillStyle=selection===index?'#f2ad488c':'#1a70602c';ctx.fill();
    ctx.strokeStyle=selection===index?'#a95b02':'#104e49';ctx.lineWidth=selection===index?2:1.4;ctx.stroke();
  }
}

function placeZone(area,span) {
  const [w,h]=areaExtent(area);
  const dx=(w-area.w)/2,dy=(h-area.h)/2;
  return {...area,x:clamp(area.x,dx,span-area.w-dx),y:clamp(area.y,dy,span-area.h-dy)};
}

function setLayoutPosition(x,y,rebuild=true) {
  if(!zone)return;
  zone=placeZone({...zone,x,y},atlas.span);
  drawLayoutMap();
  const dx=Math.round(zone.x-zoneBase.x),dy=Math.round(zone.y-zoneBase.y);
  $('layout-offset').textContent=dx||dy?`Сдвиг от рамки: ${dx>=0?'+':''}${dx} м восток · ${dy>=0?'+':''}${dy} м север.`:'Перетащите рамку или сдвиньте её кнопками.';
  if(rebuild)queuePreview();
}

function mapFrame() {
  const span = atlas.span / mapView.zoom;
  return { span, west: mapView.x - span / 2, north: mapView.y + span / 2 };
}

function setMapView(zoom, x, y) {
  const halfSpan = atlas.span / zoom / 2;
  mapView = {
    zoom,
    x: clamp(x, halfSpan, atlas.span - halfSpan),
    y: clamp(y, halfSpan, atlas.span - halfSpan),
  };
  $('map-zoom-in').disabled = zoom === maxMapZoom;
  $('map-zoom-out').disabled = zoom === 1;
  $('map-fit').disabled = zoom === 1;
  drawMap();
}

function resetMapView() {
  setMapView(1, atlas.span / 2, atlas.span / 2);
}

function drawMap() {
  if (!atlas || !zone || !mapView) return;
  const width = map.clientWidth;
  const height = map.clientHeight;
  if (!width || !height) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (map.width !== Math.round(width * dpr)) map.width = Math.round(width * dpr);
  if (map.height !== Math.round(height * dpr)) map.height = Math.round(height * dpr);
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  const frame = mapFrame();
  const { span, west, north } = frame;
  const mx = value => (value - west) / span * width;
  const my = value => (north - value) / span * height;
  mapWrap.style.backgroundSize = `${width * mapView.zoom}px ${height * mapView.zoom}px`;
  mapWrap.style.backgroundPosition = `${mx(0)}px ${my(atlas.span)}px`;
  if (roadLayer && roadsVisible) drawRoadLayer(context, roadLayer, frame, width, height, mapView.zoom);
  const x = mx(zone.x), y = my(zone.y + zone.h), w = zone.w / span * width, h = zone.h / span * height;
  context.beginPath();
  context.rect(0, 0, width, height);
  context.rect(x, y, w, h);
  context.fillStyle = 'rgba(32,55,49,.23)';
  context.fill('evenodd');
  context.fillStyle = 'rgba(246,255,235,.13)';
  context.fillRect(x, y, w, h);
  context.lineWidth = 3;
  context.strokeStyle = '#faffec';
  context.strokeRect(x, y, w, h);
  context.lineWidth = 1.6;
  context.strokeStyle = '#167066';
  context.strokeRect(x, y, w, h);
  context.setLineDash([5, 4]);
  context.beginPath();
  for (let c = 1; c < config.cols; c++) {
    const u = x + w * c / config.cols;
    context.moveTo(u, y); context.lineTo(u, y + h);
  }
  for (let r = 1; r < config.rows; r++) {
    const v = y + h * r / config.rows;
    context.moveTo(x, v); context.lineTo(x + w, v);
  }
  context.stroke();
  context.setLineDash([]);
  if (roadLayer && roadsVisible) drawRoadNames(context, roadLayer, mx, my, width, height, mapView.zoom, atlas.features);
  if (w / config.cols > 34 && h / config.rows > 31) {
    context.font = '600 11px Segoe UI, sans-serif';
    context.textBaseline = 'middle';
    for (let r = 0; r < config.rows; r++) {
      for (let c = 0; c < config.cols; c++) {
        const u = x + w * c / config.cols + 8, v = y + h * r / config.rows + 8;
        context.fillStyle = '#f9fdf3ed';
        context.beginPath(); context.roundRect(u, v, 25, 17, 4); context.fill();
        context.fillStyle = '#195a51';
        context.fillText(`${r + 1}–${c + 1}`, u + 4, v + 8.5);
      }
    }
  }
  context.font = '600 11px Segoe UI, sans-serif';
  context.textBaseline = 'middle';
  for (const [name, [gx, gy]] of Object.entries(atlas.features)) {
    const u = mx(gx), v = my(gy);
    if (u < 0 || u > width || v < 8 || v > height - 8) continue;
    const length = context.measureText(name).width;
    const textX = name === 'Волга' ? Math.min(width - length - 10, u) : clamp(u - length / 2, 6, width - length - 7);
    context.fillStyle = '#fbfcf8ed';
    context.beginPath(); context.roundRect(textX - 4, v - 8, length + 8, 16, 4); context.fill();
    context.fillStyle = name === 'Волга' ? '#315d68' : '#263f38';
    context.fillText(name, textX, v);
  }
  for (const u of [x, x + w]) {
    for (const v of [y, y + h]) {
      context.fillStyle = '#fcfff3';
      context.strokeStyle = '#167066';
      context.fillRect(u - 4, v - 4, 8, 8);
      context.strokeRect(u - 4, v - 4, 8, 8);
    }
  }
}

function queuePreview() {
  clearTimeout(previewTimer);
  previewRequest?.abort();
  if (!viewer || !atlas || stage !== 'model') return;
  previewTimer = setTimeout(async () => {
    const current = { config, zone, atlas:atlasID, options:modelOptions() };
    previewRequest = new AbortController();
    const { signal } = previewRequest;
    try {
      const packet = await backend('preview', current, {
        signal,
        progress({ message }) {
          viewerMessage.textContent = message;
          viewerMessage.hidden = false;
        },
      });
      if (signal.aborted) return;
      const height = viewer.showPacket(packet.buffer, current.config);
      viewerMessage.hidden = true;
      const [w,h]=layoutSize(current.config);
      $('model-measure').textContent = `${numbers.format(w)} × ${numbers.format(h)} × ${numbers.format(Math.round(height * 10) / 10)} мм`;
    } catch (error) {
      if (signal.aborted) return;
      viewerMessage.textContent = error.message;
      viewerMessage.hidden = false;
    }
  }, 175);
}

function display({ preview = true } = {}) {
  drawMap();
  refreshMeasurements();
  if (preview) queuePreview();
}

function acceptConfig(key) {
  if(loadingModel)return;
  const automatic=draft&&stage==='area'&&!$('area-aspect').checked;
  const oldRatio = ratio();
  if(key==='shape') {
    config={...config,shape:$('tile-shape').value};
    if(config.shape==='hex'&&!automatic) {
      config.height=Math.max(40,Math.round(config.width*Math.sqrt(3)/2));
      $('height').value=config.height;
    }
  } else {
    const input=$(key);
    if(!input.validity.valid||!Number.isFinite(input.valueAsNumber))return;
    config={...config,[key]:input.valueAsNumber};
  }
  if(automatic) {
    const [w,h]=layoutSize(config);
    if(key==='width')areaPrintScale=w/draft.w;
    if(key==='height')areaPrintScale=h/draft.h;
    fitTilesToArea();
  }
  if (world) world.setGrid(config);
  if (stage === 'model' && zone && Math.abs(oldRatio - ratio()) > 1e-8) zone = fitZone(zone, ratio(), atlas.span);
  refreshTileChoices();
  refreshBed();
  display();
}

function viewportPoint(event) {
  const bounds = map.getBoundingClientRect();
  return {
    x: (event.clientX - bounds.left) / bounds.width,
    y: (event.clientY - bounds.top) / bounds.height,
  };
}

function mapPoint(point) {
  const { span, west, north } = mapFrame();
  return {
    x: clamp(west + point.x * span, 0, atlas.span),
    y: clamp(north - point.y * span, 0, atlas.span),
  };
}

function keepMapAnchor(zoom, anchor, point) {
  zoom = clamp(zoom, 1, maxMapZoom);
  const span = atlas.span / zoom;
  setMapView(zoom, anchor.x + (.5 - point.x) * span, anchor.y + (point.y - .5) * span);
}

function zoomMap(multiplier, point = { x: .5, y: .5 }) {
  if (!mapView || drag || pinch) return;
  keepMapAnchor(mapView.zoom * multiplier, mapPoint(point), point);
}

function pinchPoints() {
  const [first, second] = touches.values();
  return {
    center: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
    distance: Math.hypot(first.x - second.x, first.y - second.y),
  };
}

function resizeFrom(anchor, point, xSign, ySign) {
  const r = ratio();
  const dx = (point.x - anchor.x) * xSign;
  const dy = (point.y - anchor.y) * ySign;
  const xSpace = xSign > 0 ? atlas.span - anchor.x : anchor.x;
  const ySpace = ySign > 0 ? atlas.span - anchor.y : anchor.y;
  const maxH = Math.min(xSpace / r, ySpace);
  if (maxH < 1e-8) return zone;
  const minH = Math.min(maxH, Math.max(55, 55 / r));
  const h = clamp((r * dx + dy) / (r * r + 1), minH, maxH);
  const w = h * r;
  return { x: Math.min(anchor.x, anchor.x + w * xSign), y: Math.min(anchor.y, anchor.y + h * ySign), w, h };
}

map.addEventListener('pointerdown', event => {
  if (!zone || !mapView || event.button !== 0) return;
  const position = viewportPoint(event);
  if (event.pointerType === 'touch') {
    if (touches.size === 2) return;
    touches.set(event.pointerId, position);
    if (touches.size === 2) {
      const { center, distance } = pinchPoints();
      pinch = { zoom: mapView.zoom, anchor: mapPoint(center), distance: Math.max(distance, .01) };
      if (drag && drag.type !== 'pan') {
        zone = drag.previous;
        display({ preview: false });
      }
      drag = null;
      map.setPointerCapture(event.pointerId);
      return;
    }
  } else if (!event.isPrimary || touches.size) return;
  map.setPointerCapture(event.pointerId);
  const point = mapPoint(position);
  if (map.dataset.mode === 'pan') {
    drag = { type: 'pan', id: event.pointerId, zoom: mapView.zoom, anchor: point };
    return;
  }
  const near = 12 / map.clientWidth * mapFrame().span;
  const corners = [-1, 1].flatMap(sx => [-1, 1].map(sy => ({
    sx, sy,
    x: zone.x + (sx > 0 ? zone.w : 0),
    y: zone.y + (sy > 0 ? zone.h : 0),
  })));
  const corner = corners.find(c => Math.hypot(c.x - point.x, c.y - point.y) < near);
  const inside = point.x >= zone.x && point.y >= zone.y && point.x <= zone.x + zone.w && point.y <= zone.y + zone.h;
  drag = { type: corner ? 'resize' : inside ? 'move' : 'draw', start: point, previous: zone, id: event.pointerId, moved: false };
  if (corner) {
    drag.anchor = { x: corner.x - zone.w * corner.sx, y: corner.y - zone.h * corner.sy };
    drag.sx = corner.sx;
    drag.sy = corner.sy;
  }
});

map.addEventListener('pointermove', event => {
  if (!drag && !touches.has(event.pointerId)) return;
  const position = viewportPoint(event);
  if (touches.has(event.pointerId)) {
    touches.set(event.pointerId, position);
    if (pinch) {
      const { center, distance } = pinchPoints();
      keepMapAnchor(pinch.zoom * distance / pinch.distance, pinch.anchor, center);
      return;
    }
  }
  if (!drag || drag.id !== event.pointerId) return;
  if (drag.type === 'pan') {
    keepMapAnchor(drag.zoom, drag.anchor, position);
    return;
  }
  const point = mapPoint(position);
  const dx = point.x - drag.start.x, dy = point.y - drag.start.y;
  drag.moved ||= Math.hypot(dx, dy) > mapFrame().span * .006;
  if (!drag.moved) return;
  const old = drag.previous;
  if (drag.type === 'move') zone = { ...old, x: clamp(old.x + dx, 0, Math.max(0, atlas.span - old.w)), y: clamp(old.y + dy, 0, Math.max(0, atlas.span - old.h)) };
  if (drag.type === 'resize') zone = resizeFrom(drag.anchor, point, drag.sx, drag.sy);
  if (drag.type === 'draw') zone = resizeFrom(drag.start, point, Math.sign(dx) || 1, Math.sign(dy) || 1);
  display({ preview: false });
});

function finishDrag(event) {
  if (touches.delete(event.pointerId)) pinch = null;
  if (!drag || drag.id !== event.pointerId) return;
  if (drag.type === 'pan') {
    drag = null;
    return;
  }
  if (event.type === 'pointercancel') zone = drag.previous;
  else if (!drag.moved && drag.type === 'draw') {
    const p = drag.start;
    zone = fitZone({ ...zone, x: p.x - zone.w / 2, y: p.y - zone.h / 2 }, ratio(), atlas.span);
  }
  drag = null;
  display();
}
for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) map.addEventListener(name, finishDrag);

map.addEventListener('wheel', event => {
  if (!mapView || !event.deltaY) return;
  event.preventDefault();
  const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? map.clientHeight : 1;
  const amount = clamp(event.deltaY * units, -300, 300);
  zoomMap(Math.exp(-amount * .002), viewportPoint(event));
}, { passive: false });

map.addEventListener('keydown', event => {
  if (!zone || !mapView || drag || pinch) return;
  if (['+', '=', '-', 'Home'].includes(event.key)) {
    event.preventDefault();
    if (event.key === 'Home') resetMapView();
    else zoomMap(event.key === '-' ? 1 / 1.5 : 1.5);
    return;
  }
  const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowDown: [0, -1], ArrowUp: [0, 1] }[event.key];
  if (!delta) return;
  event.preventDefault();
  if (map.dataset.mode === 'pan') {
    const step = mapFrame().span / 8;
    setMapView(mapView.zoom, mapView.x + delta[0] * step, mapView.y + delta[1] * step);
    return;
  }
  if (event.shiftKey) {
    const width = zone.w * (delta[0] + delta[1] > 0 ? 1.08 : .92);
    const height = width / ratio();
    zone = fitZone({ x: zone.x + (zone.w - width) / 2, y: zone.y + (zone.h - height) / 2, w: width, h: height }, ratio(), atlas.span);
  } else {
    zone = { ...zone, x: clamp(zone.x + delta[0] * 25, 0, Math.max(0, atlas.span - zone.w)), y: clamp(zone.y + delta[1] * 25, 0, Math.max(0, atlas.span - zone.h)) };
  }
  display();
});

function handleExport(result) {
  if (result.current) {
    status.textContent = `Плитка ${result.current} из ${result.total}…`;
    return;
  }
  busy = false;
  refreshExport();
  if (result.error) { status.textContent = result.error; return; }
  const url = URL.createObjectURL(result.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = result.filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  const mb = numbers.format(result.blob.size / 1e6);
  status.textContent = `Файл готов · ${mb} МБ${result.overlaps ? '. В STL есть отдельные пересекающиеся объёмы. Можно скачать 3MF.' : ''}`;
}

download.addEventListener('click', async () => {
  if (!atlas || !zone || busy || loadingModel) return;
  const job = { zone, config, format: format(), target: target.value, options:modelOptions() };
  busy = true;
  status.textContent = 'Подготовка модели…';
  refreshExport();
  try {
    const { filename, bytes, overlaps } = await backend('export', { ...job, atlas: atlasID }, {
      progress: ({ message }) => { status.textContent = message; },
    });
    handleExport({ filename, blob: new Blob([bytes], { type: 'application/octet-stream' }), overlaps });
  } catch (error) { handleExport({ error: error.message }); }
});

for (const input of configInputs) {
  const count=input.id==='cols'||input.id==='rows';
  if(count)input.addEventListener('input',()=>acceptConfig(input.id));
  input.addEventListener('change', () => {
    const raw = input.valueAsNumber;
    input.value = Number.isFinite(raw) ? clamp(count?Math.round(raw):raw, Number(input.min), Number(input.max)) : config[input.id];
    acceptConfig(input.id);
  });
}
for (const input of bedInputs) input.addEventListener('input', refreshBed);
for (const input of document.querySelectorAll('input[name="format"]')) input.addEventListener('change', refreshTileChoices);
target.addEventListener('change',()=>{refreshExport();updateViewerDisplay();});
for(const id of ['preview-color','preview-shadows','preview-gap']) $(id).addEventListener('input',updateViewerDisplay);
$('tile-shape').addEventListener('change',()=>{
  acceptConfig('shape');
});
function commitDimensions() {
  if(!world||!draft||!editedDimension)return;
  const id=editedDimension;
  editedDimension=null;
  const value=$(id).valueAsNumber;
  if(id==='area-angle') {
    world.setDraft({angle:Number.isFinite(value)?clamp(Math.round(value),-180,180):draft.angle});
    return;
  }
  if(!(value>0)) {refreshMeasurements();return;}
  const locked=$('area-aspect').checked;
  if (id==='area-depth') world.setDraft(locked?{w:1000*value*ratio()}:{h:1000*value},true);
  else if (id==='area-width') world.setDraft({w:1000*value},true);
  else {
    const width=value*layoutSize(config)[0]/1000;
    const height=locked?width/ratio():width*draft.h/draft.w;
    const factor=locked?1:clamp(1,Math.max(10/width,10/height),Math.min(2200/width,2200/height));
    world.setDraft({w:width*factor,h:height*factor},true);
  }
}
$('area-aspect').addEventListener('change',event=>{
  const locked=event.currentTarget.checked;
  if(locked) {
    tilesFitArea=true;
    refreshAreaAvailability();
    world?.setGrid(config);
  } else if(draft) {
    areaPrintScale=layoutSize(config)[0]/draft.w;
    fitTilesToArea();
  }
  world?.setAspectLocked(locked);
  $('area-scale-note').hidden=locked;
  refreshBed();
});
for(const id of ['area-width','area-depth','area-scale','area-angle']) {
  $(id).addEventListener('input',()=>{editedDimension=id;});
  $(id).addEventListener('change',commitDimensions);
  $(id).addEventListener('blur',commitDimensions);
  $(id).addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();commitDimensions();}});
}
const layoutCanvas=$('layout-map');
new ResizeObserver(drawLayoutMap).observe(layoutCanvas);
layoutCanvas.addEventListener('pointerdown',event=>{
  if(!zoneBase||event.button!==0||!event.isPrimary)return;
  layoutDrag={id:event.pointerId,cx:event.clientX,cy:event.clientY,x:zone.x,y:zone.y};
  layoutCanvas.setPointerCapture(event.pointerId);
});
layoutCanvas.addEventListener('pointermove',event=>{
  if(layoutDrag?.id!==event.pointerId)return;
  const metres=atlas.span/layoutCanvas.clientWidth;
  setLayoutPosition(layoutDrag.x+(event.clientX-layoutDrag.cx)*metres,layoutDrag.y-(event.clientY-layoutDrag.cy)*metres,false);
});
for(const name of ['pointerup','pointercancel','lostpointercapture']) layoutCanvas.addEventListener(name,event=>{
  if(layoutDrag?.id!==event.pointerId)return;
  layoutDrag=null;
  queuePreview();
});
for(const button of document.querySelectorAll('[data-shift]')) button.addEventListener('click',()=>{
  const [dx,dy]=button.dataset.shift.split(',').map(Number);
  setLayoutPosition(zone.x+dx,zone.y+dy);
});
$('layout-reset').addEventListener('click',()=>setLayoutPosition(zoneBase.x,zoneBase.y));
function commitLayoutAngle() {
  if (!zone || loadingModel) return;
  const input = $('layout-angle');
  const angle = Number.isFinite(input.valueAsNumber) ? clamp(Math.round(input.valueAsNumber),-180,180) : (zone.angle??0);
  input.value = angle;
  if(angle!==(zone.angle??0)) openModel(false,{...locationOf(zone),angle});
}
$('layout-angle').addEventListener('change',commitLayoutAngle);
$('layout-angle').addEventListener('keydown',event=>{
  if(event.key==='Enter'){event.preventDefault();commitLayoutAngle();}
});
new ResizeObserver(drawMap).observe(map);
for (const [id, mode] of [['map-pan','pan'], ['map-select','select']]) {
  $(id).addEventListener('click', () => {
    map.dataset.mode = mode;
    $('map-pan').setAttribute('aria-pressed', String(mode === 'pan'));
    $('map-select').setAttribute('aria-pressed', String(mode === 'select'));
    world?.setMode(mode);
    $('map-help').textContent = mode === 'pan'
      ? 'Перемещайтесь по карте. Потяните за круглую ручку, чтобы повернуть рамку.'
      : 'Перетащите рамку или её угол. Круглая ручка поворачивает участок, Shift задаёт шаг 15°.';
  });
}
$('map-zoom-in').addEventListener('click', () => world ? world.zoom(1) : zoomMap(1.5));
$('map-zoom-out').addEventListener('click', () => world ? world.zoom(-1) : zoomMap(1 / 1.5));
$('map-fit').addEventListener('click', () => world ? world.fit() : resetMapView());
$('select-map-center').addEventListener('click',()=>world?.centerSelection());
$('map-roads').addEventListener('click', () => {
  roadsVisible = !roadsVisible;
  $('map-roads').setAttribute('aria-pressed', String(roadsVisible));
  drawMap();
});
$('reset-zone').addEventListener('click', () => {
  if (!atlas) return;
  if (world) { world.setDraft({lat:place.lat,lon:place.lon},true); return; }
  zone = fitZone(atlas.defaultZone, ratio(), atlas.span);
  display();
});
$('reset-view').addEventListener('click', () => viewer?.reset());
$('pan-view').addEventListener('click', event => {
  const button = event.currentTarget;
  const enabled = button.getAttribute('aria-pressed') !== 'true';
  viewer?.setPanMode(enabled);
  button.setAttribute('aria-pressed', String(enabled));
});
$('zoom-in').addEventListener('click', () => viewer?.zoomBy(1.2));
$('zoom-out').addEventListener('click', () => viewer?.zoomBy(1 / 1.2));

function cityMessage(text) {
  $('city-status').hidden = !text;
  $('city-status').textContent = text;
}

function centerOf(info) {
  return { lat:(info.southwest[1]+info.northeast[1])/2, lon:(info.southwest[0]+info.northeast[0])/2 };
}

function selectPlace(next) {
  place = next;
  $('city-name').textContent = next.name;
  $('city-name').title = next.name;
  $('builtin-city').hidden = next.name === 'Ульяновск';
  if (world) world.setDraft({lat:next.lat,lon:next.lon},true);
}

function setStage(next) {
  const changed = stage !== next;
  stage=next;
  $('editor').dataset.stage=next;
  $('stage-area').toggleAttribute('aria-current',next==='area');
  $('stage-model').toggleAttribute('aria-current',next==='model');
  (next==='area'?$('stage-area'):$('stage-model')).setAttribute('aria-current','step');
  document.querySelector('.layer-settings').hidden=next!=='model';
  $('layout-settings').hidden=next!=='model';
  if(changed) $('stage-area').parentElement.scrollIntoView({block:'start'});
  if(next==='area') {
    clearTimeout(previewTimer);
    previewRequest?.abort();
    requestAnimationFrame(()=>world?.resize());
  }
  else {
    if(viewer) {viewerMessage.textContent='Строим слои модели…';viewerMessage.hidden=false;}
    queuePreview();
  }
}

function draftInAtlas(info,selected) {
  const [west,south]=info.southwest,[east,north]=info.northeast;
  return {x:(selected.lon-west)/(east-west)*info.span-selected.w/2,y:(selected.lat-south)/(north-south)*info.span-selected.h/2,w:selected.w,h:selected.h,angle:selected.angle??0};
}

function locationOf(zone) {
  const [west,south]=atlas.southwest,[east,north]=atlas.northeast;
  return {lat:south+(north-south)*(zone.y+zone.h/2)/atlas.span,lon:west+(east-west)*(zone.x+zone.w/2)/atlas.span,w:zone.w,h:zone.h,angle:zone.angle??0};
}

async function loadArea(params,bar,status) {
  const result = await backend('area', params, {
    progress({ value, message, connecting }) {
      status.textContent = message;
      if (connecting) bar.removeAttribute('value'); else bar.value = value;
    },
  });
  bar.value = 100;
  return result;
}

async function openModel(refresh = false, requested) {
  if (!atlas || loadingModel) return;
  commitDimensions();
  if (!tilesFitArea) return;
  loadingModel = true;
  refreshAreaAvailability();
  refreshExport();
  const settings=['cols','rows','width','height','tile-shape','area-width','area-depth','area-scale','area-angle','area-aspect'];
  for (const id of [...settings,'refresh-osm']) $(id).disabled=true;
  const inModel=stage==='model';
  const progress = inModel ? $('model-source-status') : $('load-model-status');
  const bar=inModel?$('refresh-progress'):$('area-progress');
  const selected=requested??(inModel&&zone?locationOf(zone):world&&draft?{...draft}:null);
  $('layout-angle').disabled=true;
  progress.hidden = false;
  bar.hidden=false;bar.value=5;
  progress.textContent = refresh ? 'Обновляем OpenStreetMap…' : 'Загружаем данные выбранного участка…';
  try {
    let warning = '';
    if (selected || refresh) {
      const {lat,lon}=selected||centerOf(atlas);
      const candidate=selected?draftInAtlas(atlas,selected):zone;
      const [w,h]=areaExtent(candidate);
      const west=candidate.x+(candidate.w-w)/2,south=candidate.y+(candidate.h-h)/2;
      const safe=Math.min(west,south,atlas.span-west-w,atlas.span-south-h)>=(requested?0:145);
      if(refresh||!safe) {
        const name = place?.name || 'Выбранный участок';
        const span=Math.max(2250,Math.ceil((Math.max(w,h)+320)/50)*50);
        const {id,files,warning:areaWarning}=await loadArea({lat,lon,name,refresh,span},bar,progress);
        const read = async name => new Response(files[name], { status: files[name] ? 200 : 404 });
        const [next,roads]=await Promise.all([loadAtlas('',read),loadRoadLayer('',read)]);
        if (atlasImage.startsWith('blob:')) URL.revokeObjectURL(atlasImage);
        atlasImage = URL.createObjectURL(new Blob([files['map.webp']], { type: 'image/webp' }));
        atlas=next;atlasID=id;roadLayer=roads;
        warning=areaWarning;
      }
    }
    if(selected) zone=placeZone(draftInAtlas(atlas,selected),atlas.span);
    zoneBase={...zone};
    $('layout-angle').value=zone.angle??0;
    layoutCanvas.style.backgroundImage=`url('${atlasImage}')`;
    $('layout-offset').textContent='Перетащите рамку или сдвиньте её кнопками.';
    setStage('model');
    refreshMeasurements();
    $('model-source-status').textContent=warning || (refresh?'Данные OpenStreetMap обновлены.':'');
    $('model-source-status').hidden=!$('model-source-status').textContent;
    if (!inModel) progress.textContent='';
  } catch(error) {
    progress.textContent=error.message;
    $('layout-angle').value=zone.angle??0;
  }
  finally {
    loadingModel=false;
    refreshAreaAvailability();
    refreshExport();
    bar.hidden=true;
    $('layout-angle').disabled=false;
    for (const id of [...settings,'refresh-osm']) $(id).disabled=false;
  }
}

$('stage-area').addEventListener('click',()=>{
  if(world&&stage==='model') world.setDraft(locationOf(zone));
  setStage('area');refreshMeasurements();
});
$('stage-model').addEventListener('click',()=>openModel());
$('open-model').addEventListener('click',()=>openModel());
$('refresh-osm').addEventListener('click',()=>openModel(true));
for(const id of [...layerNames.map(name=>`layer-${name}`),'terrain-relief','road-height','relief-cap']) $(id).addEventListener('change',queuePreview);
$('relief-cap').addEventListener('input',()=>{if($('relief-cap').validity.valid) queuePreview();});

function loadCity(place) {
  selectPlace(place);
  $('city-choice').hidden=true;
  cityMessage('');
}

$('city-search').addEventListener('submit', async event => {
  event.preventDefault();
  $('find-city').disabled = true;
  $('city-choice').hidden = true;
  cityMessage('Ищем место…');
  try {
    const results = await findPlaces($('city-query').value);
    foundPlaces = results;
    if (!results.length) return cityMessage('Место не найдено. Уточните область или введите координаты.');
    if (results.length === 1) { loadCity(results[0]); return; }
    $('city-results').replaceChildren(...results.map((place, index) => new Option(place.name, String(index))));
    $('city-choice').hidden = false;
    cityMessage('');
  } catch (error) { cityMessage(error.message); }
  finally { $('find-city').disabled = false; }
});
$('load-city').addEventListener('click', () => loadCity(foundPlaces[Number($('city-results').value)]));
$('builtin-city').addEventListener('click', () => {
  loadCity({lat:54.31635,lon:48.39955,name:'Ульяновск'});
});

async function start() {
  try { viewer = createViewer($('model')); } catch (error) { console.error(error); }
  if (!viewer) {
    viewerMessage.textContent = 'Для предпросмотра нужен WebGL 2. Экспорт доступен.';
    $('pan-view').disabled = true;
  }
  try {
    backend = createBrowserBackend();
    [atlas, roadLayer] = await Promise.all([loadAtlas(), loadRoadLayer('./assets/')]);
    $('map-roads').disabled = !roadLayer;
    zone = fitZone(atlas.defaultZone, ratio(), atlas.span);
    resetMapView();
    place = {...centerOf(atlas),name:'Ульяновск'};
    world=createWorldMap($('world-map'),{...place,w:zone.w,h:zone.h},config,updateDraft,
      text=>{$('tile-progress').textContent=text;$('tile-progress').hidden=!text;});
    if(world){
      $('real-dimensions').hidden=false;
      $('map-roads').hidden=true;
      $('select-map-center').hidden=false;
      $('map-fit').textContent='К рамке';
      for(const id of ['map-fit','map-zoom-in','map-zoom-out']) $(id).disabled=false;
      $('map-help').textContent='Нарисуйте рамку в режиме «Участок». Потяните за круглую ручку, чтобы её повернуть.';
    }
    $('city-panel').hidden=false;
    refreshAreaAvailability();
    refreshTileChoices();
    refreshBed();
    display();
    status.textContent = '';
  } catch (error) {
    status.textContent = `${error.message} Попробуйте обновить страницу.`;
    viewerMessage.textContent = 'Не удалось загрузить данные участка.';
  }
}

start();
