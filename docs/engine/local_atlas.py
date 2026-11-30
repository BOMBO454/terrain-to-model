import gzip
import hashlib
import io
import json
import math
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

import build_model as geo
import build_print as relief


SPAN = 2250
SCALE = 0.4
DIM = int(SPAN * SCALE)
STEP = 1.5
CONTACT = 'CityTiles desktop/2.0'
OVERPASS = ('https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass-api.de/api/interpreter')
GRID = np.arange(DIM + 1)

geo.MODEL_SIZE = DIM
geo.MAP_BOX = geo.box(0, 0, DIM, DIM)
relief.PRINT_STEPS = int(SPAN / STEP / 2)
relief.PITCH = STEP * SCALE


def fetch(url, timeout=24, limit=35_000_000):
    req = urllib.request.Request(url, headers={'User-Agent': CONTACT, 'Accept-Language': 'ru,en;q=0.7'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            payload = response.read(limit + 1)
    except OSError as original:
        try:
            curl = subprocess.run(['curl.exe', '--fail', '--silent', '--show-error', '--max-time', str(timeout), '--max-filesize', str(limit), '-A', CONTACT, '-H', 'Accept-Language: ru,en;q=0.7', url], capture_output=True, check=True, timeout=timeout+3, creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
            payload = curl.stdout
        except (OSError, subprocess.SubprocessError):
            raise original
    if len(payload) > limit:
        raise ValueError('Слишком большой ответ источника.')
    return payload


def search_city(query):
    query = query.strip()
    match = re.fullmatch(r'([+-]?\d+(?:\.\d+)?)\s*[,; ]\s*([+-]?\d+(?:\.\d+)?)', query)
    if match:
        lat, lon = map(float, match.groups())
        validate_center(lat, lon)
        return [{'name': f'{lat}, {lon}', 'lat': lat, 'lon': lon}]
    if not 2 <= len(query) <= 120:
        raise ValueError('Введите название города или широту и долготу через запятую.')
    args = urllib.parse.urlencode({'format': 'jsonv2', 'q': query, 'limit': 5, 'accept-language': 'ru,en'})
    raw = json.loads(fetch(f'https://nominatim.openstreetmap.org/search?{args}', timeout=18, limit=100_000))
    return [{'name': x['display_name'], 'lat': float(x['lat']), 'lon': float(x['lon'])} for x in raw]


def validate_center(lat, lon):
    if not (-83.8 <= lat <= 83.8 and -180 <= lon <= 180):
        raise ValueError('Введите широту от −83,8 до 83,8 и долготу от −180 до 180 градусов.')


def projection(lat, lon, span=SPAN):
    phi = math.radians(lat)
    correction = 1 - 0.00669437999 * math.sin(phi) ** 2
    u = math.radians(1) * 6378137 * math.cos(phi) / math.sqrt(correction)
    v = math.radians(1) * 6378137 * (1 - 0.00669437999) / correction ** 1.5
    horizontal = DIM / span
    lon = min(180 - span / 2 / u, max(-180 + span / 2 / u, lon))

    def project(lng, lt):
        return ((lng - lon) * u + span / 2) * horizontal, ((lt - lat) * v + span / 2) * horizontal

    def inverse(x, y):
        return lon + (x / horizontal - span / 2) / u, lat + (y / horizontal - span / 2) / v

    return project, inverse


def meridian(lon, lat, z):
    n = 2 ** z
    return (lon + 180) / 360 * n, (1 - np.arcsinh(np.tan(np.radians(lat))) / np.pi) * n / 2


def terrain_tiles(inverse, z=12):
    lon, lat = inverse(np.array([0, DIM]), np.array([0, DIM]))
    tx, ty = meridian(lon, lat, z)
    left, top = math.floor(tx.min()), math.floor(ty.min())
    right = min(2**z-1, math.floor(tx.max() + .004))
    bottom = min(2**z-1, math.floor(ty.max() + .004))
    return left, top, right, bottom


def elevation_grid(inverse, cache, download=fetch):
    z = 12
    xx, yy = np.meshgrid(GRID, GRID)
    lon, lat = inverse(xx, yy)
    tx, ty = meridian(lon, lat, z)
    left, top, right, bottom = terrain_tiles(inverse, z)
    mosaic = np.empty(((bottom-top+1)*256, (right-left+1)*256), dtype=float)
    cache.mkdir(parents=True, exist_ok=True)
    for x in range(left, right + 1):
        for y in range(top, bottom + 1):
            target = cache / f'{z}-{x}-{y}.png'
            if not target.exists():
                target.write_bytes(download(f'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png', timeout=18, limit=2_000_000))
            with Image.open(target) as image:
                rgb = np.asarray(image.convert('RGB'), dtype=float)
            elevations = rgb[:,:,0] * 256 + rgb[:,:,1] + rgb[:,:,2] / 256 - 32768
            mosaic[(y-top)*256:(y-top+1)*256, (x-left)*256:(x-left+1)*256] = elevations
    return geo.bilinear(mosaic, (tx-left)*256-.5, (ty-top)*256-.5)


def osm_addresses(inverse):
    west, south = inverse(0, 0)
    east, north = inverse(DIM, DIM)
    bounds = f'{max(-89.9,south-.0008):.7f},{max(-180,west-.0015):.7f},{min(89.9,north+.0008):.7f},{min(180,east+.0015):.7f}'
    text = f'[out:xml][timeout:23];(wr["building"]({bounds});wr["building:part"]({bounds});wr["highway"]({bounds});wr["leisure"~"park|garden"]({bounds});wr["landuse"~"grass|forest|reservoir|basin"]({bounds});wr["place"="square"]({bounds});nwr["natural"~"^(tree|tree_row|wood|water|coastline)$"]({bounds});wr["waterway"~"^(riverbank|river|stream|canal|ditch)$"]({bounds}););(._;>;);out body;'
    ss, ww, nn, ee = bounds.split(',')
    addresses = [f'https://api.openstreetmap.org/api/0.6/map?bbox={ww},{ss},{ee},{nn}']
    addresses.extend(endpoint + '?' + urllib.parse.urlencode({'data': text}) for endpoint in OVERPASS)
    return addresses


def valid_osm(raw):
    try:
        doc = geo.ET.fromstring(raw)
    except geo.ET.ParseError:
        return False
    return doc.tag == 'osm' and doc.find('remark') is None


def fetch_osm(inverse, target, download=fetch):
    if target.exists():
        return
    for url in osm_addresses(inverse):
        try:
            raw = download(url, timeout=27)
            if not valid_osm(raw):
                continue
            target.write_bytes(raw)
            return
        except (OSError, ValueError, geo.ET.ParseError):
            continue
    raise OSError('Сервисы картографии не ответили. Повторите загрузку позже.')


def write_volumes(directory, shapes, datum, span=SPAN):
    data = [[sh.wkb_hex, round((peak - geo.BASE) / SCALE + datum, 3), round(roof / SCALE, 3), shape]
            for _, polygon, _, peak, roof, shape, _, _ in shapes
            for sh in geo.polygons(geo.affinity.scale(polygon,span/DIM,span/DIM,origin=(0,0)).intersection(geo.box(0,0,span,span))) if sh.area > .001]
    (directory / 'volumes.json.gz').write_bytes(gzip.compress(json.dumps(data, separators=(',',':')).encode(), compresslevel=6, mtime=0))


def init_builtin(directory, raw_path):
    archived = directory / 'volumes.json.gz'
    if archived.exists():
        return
    saved_projection = geo.project
    def project(lon, lat):
        x, y = saved_projection(lon, lat)
        return x + 200, y + 200
    outlines, parts, *_ = geo.open_map(raw_path, project)
    n = round(SPAN/STEP)+1
    source = np.frombuffer(gzip.decompress((directory/'surface.dat').read_bytes()), dtype='<i2').reshape(2,n,n)[0] / 20
    xx, yy = np.meshgrid(GRID, GRID)
    ground = geo.bilinear(source, xx/(STEP*SCALE), yy/(STEP*SCALE))
    datum = ground.min()
    shapes = geo.organize_buildings(outlines, parts, geo.BASE+(ground-datum)*SCALE, preserve_contours=True)
    write_volumes(directory, shapes, datum)


def prepare_roads(directory, raw_path):
    destination = directory / 'roads.json'
    if destination.exists():
        return destination
    meta = json.loads((directory / 'atlas.json').read_text('utf-8'))
    west, south = meta['southwest']
    east, north = meta['northeast']
    horizontal = DIM / meta['span']

    def project(lon, lat):
        return (lon - west) * DIM / (east - west), (lat - south) * DIM / (north - south)

    roads = []
    geo.open_map(raw_path, project, road_features=roads)
    styles = {
        'major': {'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link'},
        'collector': {'secondary', 'secondary_link', 'tertiary', 'tertiary_link'},
        'local': {'residential', 'unclassified', 'living_street', 'pedestrian', 'busway'},
        'service': {'service', 'track'},
        'path': {'footway', 'path', 'cycleway', 'steps', 'bridleway'},
    }
    groups = {name: [] for name in styles}
    classification = {highway: name for name, types in styles.items() for highway in types}
    named = {}

    def segments(geometry):
        if geometry.geom_type == 'LineString' and not geometry.is_empty:
            yield geometry
        elif geometry.geom_type in ('MultiLineString', 'GeometryCollection'):
            for part in geometry.geoms:
                yield from segments(part)

    for line, highway, name, _ in roads:
        style = classification[highway]
        for part in segments(line.intersection(geo.MAP_BOX).simplify(.17)):
            groups[style].append([round(value / horizontal, 1) for point in part.coords for value in point[:2]])
            if name and style in ('major', 'collector', 'local', 'path'):
                named.setdefault((style, name), []).append(part)

    labels = []
    for (style, name), parts in named.items():
        merged = geo.sh.line_merge(geo.sh.union_all(parts))
        for line in segments(merged):
            length = line.length / horizontal
            if length < 55:
                continue
            for fraction in ((.5, .23, .77) if length > 400 else (.5,)):
                point = line.interpolate(fraction, normalized=True)
                labels.append([style, name, round(point.x / horizontal, 1), round(point.y / horizontal, 1), round(length)])
    rank = {style: index for index, style in enumerate(styles)}
    labels.sort(key=lambda label: (rank[label[0]], -label[4]))
    temp = destination.with_suffix('.tmp')
    temp.write_text(json.dumps({'groups': groups, 'labels': labels}, ensure_ascii=False, separators=(',', ':')), 'utf-8')
    temp.replace(destination)
    return destination


def build_city(cache, name, lat, lon, refresh=False, span=SPAN, report=lambda *_: None, download=fetch):
    validate_center(lat, lon)
    key = hashlib.sha256(f'{lat:.6f},{lon:.6f},{span},{time.time_ns() if refresh else "cached"}'.encode()).hexdigest()[:16]
    prior = hashlib.sha256(f'{lat:.6f},{lon:.6f}'.encode()).hexdigest()[:16]
    if not refresh and span == SPAN and (cache/prior/'atlas.json').exists():
        return prior
    directory = cache / key
    directory.mkdir(parents=True, exist_ok=True)
    if (directory/'atlas.json').exists():
        return key
    project, inverse = projection(lat, lon, span)
    osm = directory / 'map.osm'
    report(18,'Загружаем здания, улицы и деревья из OpenStreetMap.',True)
    fetch_osm(inverse, osm, download)
    report(53,'Загружаем высоты рельефа.',True)
    elevation = elevation_grid(inverse, cache/'terrain', download)
    report(70,'Обрабатываем контуры и рельеф.',False)
    datum = elevation.min()
    ground = geo.BASE + (elevation-datum) * SCALE
    outlines, parts, streets, plazas, green = geo.open_map(osm, project)
    road = geo.street_relief(streets, plazas, outlines+parts)
    shapes = geo.organize_buildings(outlines, parts, ground, preserve_contours=True)
    cut = ground - .72 * road
    city, building_mask = relief.model_surface(shapes, cut)
    grid = np.arange(city.shape[0]) * SCALE * STEP
    xx, yy = np.meshgrid(grid, grid)
    actual = geo.bilinear(ground, xx, yy)
    raw = np.rint(((np.stack((actual, city)) - geo.BASE) / SCALE + datum)*20).astype('<i2').tobytes()
    # Elevation is stored relative to datum outside the int16 absolute range.
    if elevation.max() > 1500 or elevation.min() < -1400:
        raw = np.rint((np.stack((actual,city))-geo.BASE) / SCALE*20).astype('<i2').tobytes()
        volume_datum = 0
    else:
        volume_datum = datum
    (directory/'surface.dat').write_bytes(gzip.compress(raw, compresslevel=5, mtime=0))
    write_volumes(directory, shapes, volume_datum, span)
    base = 243 - (elevation.max()-elevation)/max(np.ptp(elevation),.1)*12
    dy, dx = np.gradient(elevation)
    base += np.clip(dx*2.3-dy*2.1,-14,10)
    rgb = np.stack((base-6,base-4,base-14),axis=2)
    grass = Image.new('L', (DIM+1,DIM+1))
    geo.paint_polygons(ImageDraw.Draw(grass), [green], 1, 255)
    rgb -= (np.asarray(grass)[:,:,None]>0)*[31,14,29]
    rgb += road[:,:,None]*[17,18,23]
    mask = np.asarray(Image.fromarray(building_mask*255).resize((DIM+1,DIM+1), Image.Resampling.BOX),dtype=float) / 255
    rgb = rgb*(1-mask[:,:,None]*.82) + mask[:,:,None]*.82*[111,111,98]
    Image.fromarray(np.clip(rgb[::-1],0,255).astype('uint8')).save(directory/'map.webp', quality=87, method=4)
    features = {}
    for _, g, tags in sorted(outlines, key=lambda item:item[1].area, reverse=True):
        title = tags.get('name')
        c = g.centroid
        if title and len(title)<31 and 100<c.x<DIM-100 and 90<c.y<DIM-90 and g.area > 120:
            features[title] = [c.x*span/DIM,c.y*span/DIM]
        if len(features)==4:
            break
    margin = (span-1250)/2
    meta = {'name':name,'samples':city.shape[0],'step':span/(city.shape[0]-1),'span':span,'southwest':inverse(0,0),'northeast':inverse(DIM,DIM),
            'defaultZone':{'x':margin,'y':margin,'w':1250,'h':1250},'features':features}
    report(88,'Сохраняем карту и данные модели.',False)
    (directory/'atlas.json').write_text(json.dumps(meta, ensure_ascii=False), 'utf-8')
    return key
