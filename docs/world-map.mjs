import { areaCorners, layoutSize, rotateOffset, tileVertices } from './layout.mjs';

const MAX = 2200;
const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const searches = new Map();
let lastSearch = -Infinity;

export async function findPlaces(value) {
  const query = value.trim();
  const coords = /^([+-]?\d+(?:\.\d+)?)\s*[,; ]\s*([+-]?\d+(?:\.\d+)?)$/.exec(query);
  if (coords) {
    const [lat, lon] = coords.slice(1).map(Number);
    if (Math.abs(lat) > 83.8 || Math.abs(lon) > 180) {
      throw new Error('Введите широту от −83,8 до 83,8 и долготу от −180 до 180 градусов.');
    }
    return [{ name: `${lat}, ${lon}`, lat, lon }];
  }
  if (query.length < 2 || query.length > 120) {
    throw new Error('Введите название города или широту и долготу через запятую.');
  }
  const key = query.toLowerCase();
  if (searches.has(key)) return searches.get(key);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, lastSearch + 1100 - performance.now())));
  lastSearch = performance.now();
  const params = new URLSearchParams({ format: 'jsonv2', q: query, limit: '5', 'accept-language': 'ru,en' });
  try {
    const response = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, {
      signal: AbortSignal.timeout(18_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const results = (await response.json()).map(({ display_name, lat, lon }) => ({
      name: display_name, lat: Number(lat), lon: Number(lon),
    }));
    searches.set(key, results);
    return results;
  } catch (error) {
    throw new Error('Поиск по названию временно недоступен. Можно ввести координаты или выбрать место на карте.', { cause: error });
  }
}

function metresPerDegree(lat) {
  const phi = lat*Math.PI/180;
  const correction = 1 - .00669437999*Math.sin(phi)**2;
  const equatorial = Math.PI/180*6378137;
  return [equatorial*Math.cos(phi)/Math.sqrt(correction), equatorial*(1-.00669437999)/correction**1.5];
}

export function createWorldMap(element, initial, config, onChange, onTiles) {
  const L = window.L;
  if (!L) return null;
  element.hidden = false;
  const map = L.map(element, {zoomControl:false, worldCopyJump:true, minZoom:2, maxZoom:19, maxBoundsViscosity:.65});
  map.setView([initial.lat,initial.lon], 15);
  const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom:19,
    attribution:'© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
  let total=0, settled=0, errors=0;
  tiles.on('loading',()=>{total=0;settled=0;errors=0;onTiles('Загрузка карты…');});
  tiles.on('tileloadstart',()=>{total++;onTiles(`Карта · ${settled} / ${total}`);});
  tiles.on('tileload tileerror',event=>{settled++;if(event.type==='tileerror')errors++;onTiles(`Карта · ${settled} / ${total}`);});
  tiles.on('load',()=>onTiles(errors&&errors===settled?'Подложка карты недоступна':'',!errors||errors<settled));
  tiles.addTo(map);
  map.attributionControl.setPrefix(false);
  const border = L.polygon([],{color:'#0e5752',weight:2,fillColor:'#4b9587',fillOpacity:.15,interactive:false}).addTo(map);
  const tiling = L.layerGroup().addTo(map);
  const stem = L.polyline([], {color:'#0e5752',weight:2,interactive:false}).addTo(map);
  const rotation = L.marker([initial.lat,initial.lon], {
    icon:L.divIcon({className:'area-rotate-handle',html:'<span aria-hidden="true">↻</span>',iconSize:[32,32]}),
    title:'Повернуть участок',
    autoPanOnFocus:false,
  }).addTo(map);
  const pin = rotation.getElement();
  pin.setAttribute('role','slider');
  pin.setAttribute('aria-label','Поворот участка');
  pin.setAttribute('aria-valuemin','-180');
  pin.setAttribute('aria-valuemax','180');
  L.DomEvent.disableClickPropagation(pin);
  let mode = 'pan';
  let draft = { angle:0, ...initial };
  let grid = config;
  let locked = true;
  let gesture;

  function aspect() {
    const [w,h] = layoutSize(grid);
    return w/h;
  }

  function dimensions(width, height) {
    if (!locked) return [clamp(width,10,MAX),clamp(height,10,MAX)];
    const ratio = aspect();
    const max = Math.min(MAX, MAX*ratio);
    const w = clamp(width,Math.min(max,Math.max(55,55*ratio)),max);
    return [w,w/ratio];
  }

  function positionRotation() {
    const top = border.getLatLngs()[0].slice(2);
    const edge = L.latLng((top[0].lat+top[1].lat)/2,(top[0].lng+top[1].lng)/2);
    const middle = map.latLngToContainerPoint([draft.lat,draft.lon]);
    const edgePixel = map.latLngToContainerPoint(edge);
    const direction = edgePixel.subtract(middle);
    const length = Math.hypot(direction.x,direction.y);
    const [dx,dy] = rotateOffset(0,29,draft.angle);
    const offset = length ? direction.multiplyBy(29/length) : L.point(dx,-dy);
    const pinLocation = map.containerPointToLatLng(edgePixel.add(offset));
    stem.setLatLngs([edge,pinLocation]);
    rotation.setLatLng(pinLocation);
    pin.setAttribute('aria-valuenow',String(draft.angle));
    pin.setAttribute('aria-valuetext',`${draft.angle}°`);
  }

  function paint() {
    const [metresX,metresY] = metresPerDegree(draft.lat);
    const place = ([x,y]) => [draft.lat+y/metresY,draft.lon+x/metresX];
    const [w,h] = layoutSize(grid);
    const point = (x,y) => place(rotateOffset((x/w-.5)*draft.w,(y/h-.5)*draft.h,draft.angle));
    const corners = areaCorners(draft).map(place);
    border.setLatLngs(corners);
    tiling.clearLayers();
    const style = { color:'#0e5752', weight:1, dashArray:'4 5', opacity:.8, interactive:false };
    if(grid.shape==='hex') {
      for(let i=0;i<grid.cols*grid.rows;i++) {
        const outline=tileVertices(i,grid).map(([u,v])=>point(u,v));
        L.polygon(outline,{...style,fill:false}).addTo(tiling);
      }
    } else {
      for(let c=1;c<grid.cols;c++) { const x = w*c/grid.cols; L.polyline([point(x,0),point(x,h)],style).addTo(tiling); }
      for(let r=1;r<grid.rows;r++) { const y = h*r/grid.rows; L.polyline([point(0,y),point(w,y)],style).addTo(tiling); }
    }
    if (mode === 'select') for (const corner of corners) {
      L.circleMarker(corner,{radius:5,weight:2,color:'#0e5752',fillColor:'#fff',fillOpacity:1,interactive:false}).addTo(tiling);
    }
    positionRotation();
    onChange({ ...draft });
  }

  function fit() { map.fitBounds(border.getBounds(),{padding:[44,58],maxZoom:18}); }

  function setMode(next) {
    mode=next;
    element.dataset.mode=mode;
    if (mode==='select') map.dragging.disable();
    else map.dragging.enable();
    paint();
  }

  function setDraft(next,focus=false) {
    const { lat,lon,w,h,angle } = { ...draft, ...next };
    const [width,height] = dimensions(w,h);
    draft = {lat:clamp(lat,-83,83),lon:L.Util.wrapNum(lon,[-180,180],true),w:width,h:height,angle};
    paint();
    if(focus) fit();
  }

  function setGrid(config) {
    grid=config;
    setDraft(locked ? { w:Math.sqrt(draft.w*draft.h*aspect()) } : {});
  }

  function setAspectLocked(enabled) {
    locked = enabled;
    setGrid(grid);
  }

  function bearing(point) {
    const [mx,my] = metresPerDegree(draft.lat);
    return Math.atan2((point.lng-draft.lon)*mx,(point.lat-draft.lat)*my)*180/Math.PI;
  }

  function setAngle(angle, step) {
    const rounded = Math.round(angle/step)*step;
    setDraft({angle:L.Util.wrapNum(rounded,[-180,180],true)});
  }

  pin.addEventListener('keydown',event=>{
    const directions = {ArrowLeft:-1,ArrowDown:-1,ArrowRight:1,ArrowUp:1};
    if (event.key!=='Home' && !directions[event.key]) return;
    event.preventDefault();
    event.stopPropagation();
    const step=event.shiftKey?15:1;
    setAngle(event.key==='Home'?0:draft.angle+directions[event.key]*step,1);
  });

  element.addEventListener('pointerdown',event=>{
    if(gesture||event.button!==0||!event.isPrimary||event.target.closest('.leaflet-control'))return;
    const start=map.mouseEventToLatLng(event);
    if(pin.contains(event.target)) {
      event.preventDefault();
      pin.focus({preventScroll:true});
      map.dragging.disable();
      gesture={id:event.pointerId,old:draft,rotationOffset:bearing(start)-draft.angle};
      pin.classList.add('is-rotating');
      element.setPointerCapture(event.pointerId);
      return;
    }
    if(mode!=='select')return;
    const corners=border.getLatLngs()[0];
    const screen=map.latLngToContainerPoint(start);
    const handle=corners.findIndex(c=>map.latLngToContainerPoint(c).distanceTo(screen)<14);
    const [mx,my]=metresPerDegree(draft.lat);
    const [u,v]=rotateOffset((start.lng-draft.lon)*mx,(start.lat-draft.lat)*my,-draft.angle);
    const inside=Math.abs(u)<=draft.w/2&&Math.abs(v)<=draft.h/2;
    gesture={id:event.pointerId,start,old:draft,screen,anchor:handle<0?start:corners[(handle+2)%4],move:handle<0&&inside,moved:false};
    element.setPointerCapture(event.pointerId);
  });
  element.addEventListener('pointermove',event=>{
    if(gesture?.id!==event.pointerId)return;
    const point=map.mouseEventToLatLng(event);
    if(gesture.rotationOffset!==undefined) {
      const radius=map.latLngToContainerPoint([draft.lat,draft.lon]).distanceTo(map.latLngToContainerPoint(point));
      if(radius>=8) setAngle(bearing(point)-gesture.rotationOffset,event.shiftKey?15:1);
      return;
    }
    gesture.moved ||= gesture.screen.distanceTo(map.latLngToContainerPoint(point))>4;
    if(!gesture.moved)return;
    if(gesture.move){
      setDraft({lat:gesture.old.lat+point.lat-gesture.start.lat,lon:gesture.old.lon+point.lng-gesture.start.lng});
    } else {
      const {anchor}=gesture;
      const [mx,my]=metresPerDegree((anchor.lat+point.lat)/2);
      const [u,v]=rotateOffset((point.lng-anchor.lng)*mx,(point.lat-anchor.lat)*my,-draft.angle);
      const ratio=aspect();
      const width=locked?(Math.abs(u)+Math.abs(v)/ratio)/(1+1/(ratio*ratio)):Math.abs(u);
      const [w,h]=dimensions(width,Math.abs(v));
      const [dx,dy]=rotateOffset(Math.sign(u||1)*w/2,Math.sign(v||1)*h/2,draft.angle);
      setDraft({lat:anchor.lat+dy/my,lon:anchor.lng+dx/mx,w,h});
    }
  });
  for(const name of ['pointerup','pointercancel','lostpointercapture']) element.addEventListener(name,event=>{
    if(gesture?.id!==event.pointerId)return;
    if(name==='pointercancel')setDraft(gesture.old);
    if(gesture.rotationOffset!==undefined) {
      pin.classList.remove('is-rotating');
      if(mode==='pan')map.dragging.enable();
    } else if(name==='pointerup'&&!gesture.moved&&!gesture.move) {
      setDraft({lat:gesture.start.lat,lon:gesture.start.lng});
    }
    gesture=null;
  });
  let failed = 0;
  tiles.on('tileload',()=>{failed=0;element.dataset.offline='false';});
  tiles.on('tileerror',()=>{if(++failed>=3) element.dataset.offline='true';});
  setGrid(grid);
  map.on('zoomend',positionRotation);
  new ResizeObserver(()=>{if(!element.hidden)map.invalidateSize({pan:false});}).observe(element);
  return { setDraft,setGrid,setAspectLocked,setMode,fit,zoom:direction=>map.setZoom(map.getZoom()+direction),resize:()=>map.invalidateSize({pan:false}),centerSelection:()=>{
    const center=map.getCenter();setDraft({lat:center.lat,lon:center.lng});
  } };
}
