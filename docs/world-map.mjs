import { layoutSize, tileVertices } from './layout.mjs';

const MAX = 2200;
const degreeY = 111200;
const degreeX = lat => 111320 * Math.max(.1, Math.cos(lat*Math.PI/180));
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

export function createWorldMap(element, initial, aspect, onChange, onTiles) {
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
  const border = L.rectangle([[0,0],[0,0]],{color:'#0e5752',weight:2,fillColor:'#4b9587',fillOpacity:.15,interactive:false}).addTo(map);
  const tiling = L.layerGroup().addTo(map);
  let mode = 'pan';
  let ratio = aspect;
  let draft = { ...initial };
  let grid={cols:2,rows:2,width:aspect,height:1,shape:'square'};
  let gesture;

  function limit(width) {
    const max = Math.min(MAX, MAX*ratio);
    return clamp(width,Math.min(max, Math.max(55,55*ratio)),max);
  }

  function bounds(value = draft) {
    const dx = value.w/2/degreeX(value.lat);
    const dy = value.h/2/degreeY;
    return L.latLngBounds([value.lat-dy,value.lon-dx],[value.lat+dy,value.lon+dx]);
  }

  function paint() {
    const rectangle = bounds();
    const west = rectangle.getWest(), east = rectangle.getEast(), south = rectangle.getSouth(), north = rectangle.getNorth();
    border.setBounds(rectangle);
    tiling.clearLayers();
    const style = { color:'#0e5752', weight:1, dashArray:'4 5', opacity:.8, interactive:false };
    if(grid.shape==='hex') {
      const [w,h]=layoutSize(grid);
      for(let i=0;i<grid.cols*grid.rows;i++) {
        const outline=tileVertices(i,grid).map(([u,v])=>[south+v/h*(north-south),west+u/w*(east-west)]);
        L.polygon(outline,{...style,fill:false}).addTo(tiling);
      }
    } else {
      for(let c=1;c<grid.cols;c++) { const x = west+(east-west)*c/grid.cols; L.polyline([[south,x],[north,x]],style).addTo(tiling); }
      for(let r=1;r<grid.rows;r++) { const y = south+(north-south)*r/grid.rows; L.polyline([[y,west],[y,east]],style).addTo(tiling); }
    }
    if (mode === 'select') for (const y of [south,north]) for(const x of [west,east]) {
      L.circleMarker([y,x],{radius:5,weight:2,color:'#0e5752',fillColor:'#fff',fillOpacity:1,interactive:false}).addTo(tiling);
    }
    onChange({ ...draft });
  }

  function fit() { map.fitBounds(bounds(),{padding:[44,58],maxZoom:18}); }

  function setMode(next) {
    mode=next;
    element.dataset.mode=mode;
    if (mode==='select') map.dragging.disable();
    else map.dragging.enable();
    paint();
  }

  function setDraft(lat,lon,width,focus=false) {
    const w = limit(width);
    draft = {lat:clamp(lat,-83,83),lon:L.Util.wrapNum(lon,[-180,180],true),w,h:w/ratio};
    paint();
    if(focus) fit();
  }

  function setGrid(config) {
    grid=config;
    const [w,h]=layoutSize(config);
    ratio=w/h;
    setDraft(draft.lat,draft.lon,Math.sqrt(draft.w*draft.h*ratio));
  }

  element.addEventListener('pointerdown',event=>{
    if(mode!=='select'||event.button!==0||!event.isPrimary||event.target.closest('.leaflet-control'))return;
    const start=map.mouseEventToLatLng(event);
    const rect=bounds();
    const corners=[rect.getNorthWest(),rect.getNorthEast(),rect.getSouthWest(),rect.getSouthEast()];
    const screen=map.latLngToContainerPoint(start);
    const handle=corners.findIndex(c=>map.latLngToContainerPoint(c).distanceTo(screen)<14);
    gesture={id:event.pointerId,start,old:draft,screen,anchor:handle<0?start:corners[3-handle],move:handle<0&&rect.contains(start),moved:false};
    element.setPointerCapture(event.pointerId);
  });
  element.addEventListener('pointermove',event=>{
    if(gesture?.id!==event.pointerId)return;
    const point=map.mouseEventToLatLng(event);
    gesture.moved ||= gesture.screen.distanceTo(map.latLngToContainerPoint(point))>4;
    if(!gesture.moved)return;
    if(gesture.move){
      setDraft(gesture.old.lat+point.lat-gesture.start.lat,gesture.old.lon+point.lng-gesture.start.lng,gesture.old.w);
    } else {
      const {anchor}=gesture;
      const lat=(anchor.lat+point.lat)/2;
      const mx=(point.lng-anchor.lng)*degreeX(lat), my=(point.lat-anchor.lat)*degreeY;
      const w=limit((Math.abs(mx)+Math.abs(my)/ratio)/(1+1/(ratio*ratio)));
      setDraft(anchor.lat+Math.sign(my||1)*w/ratio/2/degreeY,anchor.lng+Math.sign(mx||1)*w/2/degreeX(lat),w);
    }
  });
  for(const name of ['pointerup','pointercancel','lostpointercapture']) element.addEventListener(name,event=>{
    if(gesture?.id!==event.pointerId)return;
    if(name==='pointercancel')setDraft(gesture.old.lat,gesture.old.lon,gesture.old.w);
    else if(!gesture.moved&&!gesture.move)setDraft(gesture.start.lat,gesture.start.lng,gesture.old.w);
    gesture=null;
  });
  let failed = 0;
  tiles.on('tileload',()=>{failed=0;element.dataset.offline='false';});
  tiles.on('tileerror',()=>{if(++failed>=3) element.dataset.offline='true';});
  setGrid(grid);
  new ResizeObserver(()=>{if(!element.hidden)map.invalidateSize({pan:false});}).observe(element);
  return { setDraft,setGrid,setMode,fit,zoom:direction=>map.setZoom(map.getZoom()+direction),resize:()=>map.invalidateSize({pan:false}),centerSelection:()=>{
    const center=map.getCenter();setDraft(center.lat,center.lng,draft.w);
  } };
}
