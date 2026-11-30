import collections
import json
import math
import os
import re
import struct
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, os.environ.get('CITY_TILES_PYTHON_DEPS', str(Path(__file__).with_name('meshdeps'))))

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
import shapely as sh
from shapely import affinity
from shapely.geometry import GeometryCollection, LineString, MultiPolygon, Polygon, box
from shapely.geometry.polygon import orient
if sys.platform == 'emscripten':
    import wasm_manifold as mf
else:
    import manifold3d as mf


ROOT = Path(__file__).resolve().parent
STAGE = ROOT / 'model'
STAGE.mkdir(exist_ok=True)
CENTER_LAT, CENTER_LON = 54.31635, 48.39955
MM_PER_M = 0.4
MODEL_SIZE = 500
TILE_SIZE = 250
STEPS = 250
BASE = 4.2
GRID = np.linspace(0, MODEL_SIZE, 2 * STEPS + 1)
XX, YY = np.meshgrid(GRID, GRID)
LAT_RAD = math.radians(CENTER_LAT)
WGS84_E2 = 0.00669437999014
EARTH_FACTOR = 1 - WGS84_E2 * math.sin(LAT_RAD) ** 2
M_PER_LON = math.radians(1) * 6378137 * math.cos(LAT_RAD) / math.sqrt(EARTH_FACTOR)
M_PER_LAT = math.radians(1) * 6378137 * (1 - WGS84_E2) / EARTH_FACTOR ** 1.5
MAP_BOX = box(0, 0, MODEL_SIZE, MODEL_SIZE)
TILES = [('01-NW', 0, 250), ('02-NE', 250, 250), ('03-SW', 0, 0), ('04-SE', 250, 0)]
WATER_COLOR = (128, 161, 166)


def project(lon, lat):
    return (lon - CENTER_LON) * M_PER_LON * MM_PER_M + 250, (lat - CENTER_LAT) * M_PER_LAT * MM_PER_M + 250


def unproject(x, y):
    return CENTER_LON + (x - 250) / (M_PER_LON * MM_PER_M), CENTER_LAT + (y - 250) / (M_PER_LAT * MM_PER_M)


def polygons(geometry):
    if isinstance(geometry, Polygon):
        if not geometry.is_empty:
            yield geometry
    elif isinstance(geometry, (MultiPolygon, GeometryCollection)):
        for piece in geometry.geoms:
            yield from polygons(piece)


def tags(element):
    return {t.attrib['k']: t.attrib['v'] for t in element.findall('tag')}


def open_map(path=None, project_coordinates=None, road_features=None, plants=None, water=None):
    root = ET.parse(path or ROOT / 'ulyanovsk.osm').getroot()
    project_coordinates = project_coordinates or project
    nodes = {e.attrib['id']: project_coordinates(float(e.attrib['lon']), float(e.attrib['lat'])) for e in root.iter('node')}
    ways = {}
    for e in root.iter('way'):
        refs = [n.attrib['ref'] for n in e.findall('nd')]
        if all(ref in nodes for ref in refs):
            ways[e.attrib['id']] = (refs, tags(e))
    building_outlines = []
    building_parts = []
    streets = []
    pedestrian_areas = []
    green_areas = []
    relation_members = collections.defaultdict(set)
    if plants is not None:
        for node in root.iter('node'):
            info = tags(node)
            if info.get('natural') == 'tree' and info.get('denotation') != 'dead':
                plants['trees'].append((*nodes[node.attrib['id']], info))

    def coordinates(refs):
        return [nodes[n] for n in refs]

    def is_water(info):
        return info.get('natural')=='water' or info.get('waterway')=='riverbank' or info.get('landuse') in ('reservoir','basin')

    def read_feature(feature_id, geometry, info):
        if not geometry.intersects(MAP_BOX):
            return
        if info.get('building:part') not in (None, 'no'):
            building_parts.append((feature_id, geometry, info))
        elif info.get('building') not in (None, 'no'):
            building_outlines.append((feature_id, geometry, info))
        if info.get('area') == 'yes' and info.get('highway') in ('pedestrian', 'footway'):
            pedestrian_areas.append(geometry)
        if info.get('place') == 'square':
            pedestrian_areas.append(geometry)
        if info.get('leisure') in ('park', 'garden') or info.get('landuse') in ('grass', 'forest'):
            green_areas.append(geometry)
        if plants is not None:
            if info.get('natural') == 'wood' or info.get('landuse') == 'forest':
                plants['wood'].append(geometry)
            elif info.get('leisure') in ('park', 'garden'):
                plants['park'].append(geometry)
        if water is not None and is_water(info):
            water['areas'].append(geometry)

    for relation in root.iter('relation'):
        info = tags(relation)
        if info.get('type') != 'multipolygon' or not {'building', 'building:part', 'leisure', 'place', 'highway', 'landuse', 'natural','waterway'}.intersection(info):
            continue
        lines = collections.defaultdict(list)
        members = []
        for member in relation.findall('member'):
            way_id = member.attrib['ref']
            if member.attrib.get('type') != 'way' or way_id not in ways:
                continue
            ring = coordinates(ways[way_id][0])
            if len(ring) >= 2:
                lines[member.attrib.get('role') or 'outer'].append(LineString(ring))
                members.append(way_id)
        if not lines['outer']:
            continue
        outer = sh.polygonize(lines['outer'])
        inner = sh.polygonize(lines['inner']) if lines['inner'] else GeometryCollection()
        geometry = sh.union_all(outer.geoms).difference(sh.union_all(inner.geoms))
        if water is not None and is_water(info):
            border = sh.union_all(lines['outer'])
            if not geometry.is_empty:
                border = border.difference(geometry.boundary)
            if not border.is_empty:
                water['shore'].append(border)
        if geometry.is_empty:
            continue
        read_feature('r' + relation.attrib['id'], geometry, info)
        for key in ('building', 'building:part', 'leisure', 'place', 'highway', 'landuse', 'natural','waterway'):
            if key in info:
                relation_members[key].update(members)

    road_widths_m = {
        'trunk': 14, 'primary': 12, 'secondary': 10, 'tertiary': 8,
        'residential': 5.5, 'unclassified': 5.5, 'living_street': 4.7,
        'service': 3.2, 'pedestrian': 6, 'footway': 3.2, 'path': 3,
        'cycleway': 3.5, 'steps': 3, 'secondary_link': 6, 'tertiary_link': 5,
    }
    display_only_roads = {'motorway', 'motorway_link', 'trunk_link', 'primary_link', 'track', 'bridleway', 'busway'}
    for way_id, (refs, all_info) in ways.items():
        if len(refs) < 2 or not all_info:
            continue
        info = {key: value for key, value in all_info.items() if way_id not in relation_members[key]}
        is_ring = len(refs) >= 4 and refs[0] == refs[-1]
        area_tags = {'building', 'building:part', 'leisure', 'place', 'landuse', 'natural','waterway'}
        if is_ring and (area_tags.intersection(info) or info.get('area') == 'yes'):
            read_feature(way_id, sh.make_valid(Polygon(coordinates(refs))), info)
        if plants is not None and info.get('natural') == 'tree_row':
            plants['row'].append((LineString(coordinates(refs)), info))
        if water is not None:
            if info.get('natural')=='coastline':
                water['shore'].append(LineString(coordinates(refs)))
            widths = {'river':10,'stream':2.5,'canal':6,'ditch':1.6}
            channel = info.get('waterway')
            if channel in widths and info.get('tunnel') in (None,'no'):
                water['channels'].append((LineString(coordinates(refs)),parse_number(info.get('width')) or widths[channel]))
        highway = info.get('highway')
        if info.get('area') == 'yes' or info.get('tunnel') not in (None, 'no'):
            continue
        if highway not in road_widths_m and (road_features is None or highway not in display_only_roads):
            continue
        if highway == 'service' and info.get('service') in ('parking_aisle', 'driveway', 'drive-through'):
            continue
        if highway in ('footway', 'path', 'steps') and (info.get('footway') in ('sidewalk', 'crossing') or info.get('indoor') == 'yes'):
            continue
        line = LineString(coordinates(refs))
        if line.length < 3 or not line.intersects(MAP_BOX):
            continue
        if road_features is not None:
            fallback = {'motorway': 16, 'motorway_link': 6, 'trunk_link': 6, 'primary_link': 5, 'track': 3, 'bridleway': 2, 'busway': 4}
            map_width = parse_number(info.get('width')) or road_widths_m.get(highway) or fallback[highway]
            if info.get('oneway') == 'yes' and info.get('width') is None and highway in ('motorway','trunk','primary','secondary'):
                map_width *= .66
            road_features.append((line, highway, info.get('name:ru') or info.get('name') or '', min(40, map_width)))
        if highway not in road_widths_m:
            continue
        width = parse_number(info.get('width')) or road_widths_m[highway]
        if info.get('oneway') == 'yes' and info.get('width') is None and highway in ('trunk', 'primary', 'secondary'):
            width *= 0.68
        streets.append((line, max(1.15, min(22, width) * MM_PER_M)))

    green = sh.union_all(green_areas).intersection(MAP_BOX)
    return building_outlines, building_parts, streets, pedestrian_areas, green


def parse_number(value):
    if value is None:
        return None
    match = re.fullmatch(r'\s*(\d+(?:[.,]\d+)?)\s*(m|ft|\')?\s*', value)
    if not match:
        return None
    multiplier = 0.3048 if match[2] in ('ft', "'") else 1
    return float(match[1].replace(',', '.')) * multiplier


def bilinear(array, x, y):
    x = np.clip(x, 0, array.shape[1] - 1.000001)
    y = np.clip(y, 0, array.shape[0] - 1.000001)
    ix, iy = np.floor(x).astype(int), np.floor(y).astype(int)
    dx, dy = x - ix, y - iy
    return ((1 - dx) * array[iy, ix] + dx * array[iy, ix + 1]) * (1 - dy) + ((1 - dx) * array[iy + 1, ix] + dx * array[iy + 1, ix + 1]) * dy


def terrain():
    image = Image.open(ROOT / 'copernicus.tif')
    sx, sy, _ = image.tag_v2[33550]
    _, _, _, west, north, _ = image.tag_v2[33922]
    dem = np.asarray(image)
    longs, lats = unproject(XX, YY)
    ix = (longs - west) / sx
    iy = (north - lats) / sy
    left, top = int(ix.min()) - 5, int(iy.min()) - 5
    right, bottom = int(ix.max()) + 7, int(iy.max()) + 7
    crop = dem[top:bottom, left:right].copy()
    padded = np.pad(crop, 1, mode='edge')
    neighbors = np.lib.stride_tricks.sliding_window_view(padded, (3, 3))
    # The public DEM is a surface model. Suppress isolated roof and canopy peaks.
    median = np.median(neighbors, axis=(-2, -1))
    crop = np.minimum(crop, median + 2.0) * 0.5 + median * 0.5
    height = bilinear(crop, ix - left, iy - top)
    return BASE + (height - height.min()) * MM_PER_M, (float(height.min()), float(height.max()))


def paint_polygons(draw, geometries, resolution, color):
    for geometry in geometries:
        for polygon in polygons(geometry):
            draw.polygon([(x * resolution, y * resolution) for x, y in polygon.exterior.coords], fill=color)
            for ring in polygon.interiors:
                draw.polygon([(x * resolution, y * resolution) for x, y in ring.coords], fill=0)


def street_relief(streets, plazas, outlines):
    scale = 4
    size = MODEL_SIZE * scale + 1
    roads = Image.new('L', (size, size))
    draw = ImageDraw.Draw(roads)
    paint_polygons(draw, [sh.union_all(plazas)], scale, 138)
    for line, width in streets:
        paint_polygons(draw, [line.buffer(width / 2, quad_segs=3)], scale, 255)
    occupied = Image.new('L', (size, size))
    paint_polygons(ImageDraw.Draw(occupied), [sh.union_all([g.buffer(0.25) for _, g, _ in outlines])], scale, 255)
    filtered = roads.filter(ImageFilter.GaussianBlur(1.5))
    return np.asarray(filtered, dtype=float)[::scale, ::scale] / 255 * (1 - np.asarray(occupied, dtype=float)[::scale, ::scale] / 255)


def height_of(info, parent=None):
    explicit = parse_number(info.get('height'))
    levels = parse_number(info.get('building:levels'))
    roof = parse_number(info.get('roof:height'))
    if roof is None:
        roof_levels = parse_number(info.get('roof:levels'))
        roof = 2.6 * roof_levels if roof_levels else 0
    shaped_roof = info.get('roof:shape') in ('hipped', 'gabled', 'pyramidal')
    if shaped_roof and not roof:
        roof = 2.4
    if explicit:
        return explicit, min(roof, explicit * 0.35), 'height'
    if levels:
        return levels * 3.15 + roof, roof, 'levels'
    if parent:
        return parent[0], roof, 'estimate'
    default = {
        'apartments': 15, 'commercial': 9, 'office': 11, 'retail': 5.5, 'school': 10,
        'university': 13, 'civic': 11, 'church': 11, 'cathedral': 16, 'museum': 13,
        'house': 5.8, 'detached': 5.8, 'garage': 3, 'garages': 3, 'shed': 2.8,
        'roof': 3.4, 'kiosk': 3.2, 'service': 3.4, 'industrial': 6.5, 'warehouse': 6,
    }
    return default.get(info.get('building'), 6.8) + roof, roof, 'estimate'


def organize_buildings(outlines, parts, ground, *, preserve_contours=False):
    part_index = sh.STRtree([geometry for _, geometry, _ in parts])
    parent_of = {}
    largest = sorted(outlines, key=lambda item: item[1].area)
    result = []
    for feature, geom, info in largest:
        matches = []
        for index in part_index.query(geom, predicate='intersects'):
            _, poly, _ = parts[index]
            if index not in parent_of and geom.intersection(poly).area > poly.area * 0.58:
                matches.append(index)
        overall = height_of(info)
        anchor = geom.representative_point()
        ground_z = float(bilinear(ground, anchor.x, anchor.y))
        for index in matches:
            parent_of[index] = (overall, ground_z)
        if matches:
            covered = sh.union_all([parts[index][1] for index in matches]).intersection(geom)
            ratio = covered.area / geom.area
            if ratio > 0.97:
                continue
            if ratio > 0.25:
                geom = geom.difference(covered.buffer(-0.04))
        result.append((feature, geom, info, overall, ground_z, True))
    for index, (feature, geom, info) in enumerate(parts):
        parent = parent_of.get(index)
        anchor = geom.representative_point()
        z = parent[1] if parent else float(bilinear(ground, anchor.x, anchor.y))
        result.append((feature, geom, info, height_of(info, parent[0] if parent else None), z, False))

    models = []
    for feature, geom, info, (height, roof, method), z, is_outline in result:
        fixed = sh.make_valid(geom)
        if not preserve_contours:
            fixed = fixed.buffer(-0.065, join_style='mitre').simplify(0.09, preserve_topology=True)
        for g in polygons(fixed):
            if g.area < (0.015 if preserve_contours else 1.05) or not preserve_contours and g.area / max(g.length, 0.01) < 0.19:
                continue
            sample = np.asarray(sh.segmentize(g, 1.2).exterior.coords)
            terrain_z = bilinear(ground, sample[:, 0], sample[:, 1])
            # Extend elevated parts to the terrain for printing with a flat base.
            floor = 0.8
            peak = max(z + min(height, 145) * MM_PER_M, float(terrain_z.max()) + 1.1)
            roof_h = min(roof * MM_PER_M, peak - floor - 0.85)
            shape = info.get('roof:shape') if roof_h > 0.45 else None
            models.append((feature, orient(g if preserve_contours else g.simplify(0.05)), floor, peak, roof_h, shape, method, info.get('name')))
    return models


def mesh(vertices, triangles):
    return mf.Manifold(mf.Mesh64(np.ascontiguousarray(vertices, dtype=np.float64), np.ascontiguousarray(triangles, dtype=np.uint64)))


def terrain_solid(height, origin_x, origin_y):
    pitch = MODEL_SIZE / (2 * STEPS)
    start_x, start_y = round(origin_x / pitch), round(origin_y / pitch)
    n = STEPS + 1
    local_x, local_y = np.meshgrid(np.arange(n) * pitch, np.arange(n) * pitch)
    sample = height[start_y:start_y + n, start_x:start_x + n]
    vertices = np.column_stack((local_x.ravel(), local_y.ravel(), sample.ravel()))
    grid = np.arange(n * n).reshape(n, n)
    a, b, c, d = [a.ravel() for a in (grid[:-1, :-1], grid[:-1, 1:], grid[1:, 1:], grid[1:, :-1])]
    surface = np.vstack((np.column_stack((a, b, c)), np.column_stack((a, c, d))))
    rim = np.concatenate((grid[0, :-1], grid[:-1, -1], grid[-1, :0:-1], grid[:0:-1, 0]))
    rim_next = np.roll(rim, -1)
    lower = np.arange(n * n, n * n + len(rim))
    lower_next = np.roll(lower, -1)
    bottom_center = n * n + len(rim)
    bottom_vertices = vertices[rim].copy()
    bottom_vertices[:, 2] = 0
    vertices = np.vstack((vertices, bottom_vertices, [TILE_SIZE / 2, TILE_SIZE / 2, 0]))
    triangles = np.vstack((surface, np.column_stack((lower, lower_next, rim_next)), np.column_stack((lower, rim_next, rim)), np.column_stack((np.full_like(lower, bottom_center), lower_next, lower))))
    result = mesh(vertices, triangles)
    assert result.status() == mf.Error.NoError
    return result


def contours(polygon):
    poly = orient(polygon)
    return [np.asarray(ring.coords)[:-1] for ring in (poly.exterior, *poly.interiors)]


def hipped_roof(polygon, wall_top, roof_top, shape):
    ring = np.asarray(polygon.exterior.coords)[:-1]
    if polygon.interiors or len(ring) != 4 or not polygon.equals(polygon.convex_hull):
        return None
    lengths = np.linalg.norm(np.roll(ring, -1, axis=0) - ring, axis=1)
    if lengths.min() < 1.5:
        return None
    center = ring.mean(axis=0)
    longest = int(np.argmax(lengths))
    ring = np.roll(ring, -longest, axis=0)
    a, b, c, d = ring
    midpoint_a, midpoint_b = (a + d) * 0.5, (b + c) * 0.5
    fraction = 0 if shape == 'gabled' else 0.30
    if shape == 'pyramidal' or lengths.min() / lengths.max() > 0.85 and shape == 'hipped':
        vertices = np.vstack((np.column_stack((ring, np.full(4, wall_top - 0.10))), [*center, roof_top]))
        faces = [[0, 1, 4], [1, 2, 4], [2, 3, 4], [3, 0, 4], [0, 2, 1], [0, 3, 2]]
    else:
        # A very small inset at either gable creates a consistent closed roof solid.
        fraction = max(0.015, fraction)
        ridge_a = midpoint_a * (1 - fraction) + center * fraction
        ridge_b = midpoint_b * (1 - fraction) + center * fraction
        vertices = np.vstack((np.column_stack((ring, np.full(4, wall_top - 0.10))), [*ridge_a, roof_top], [*ridge_b, roof_top]))
        faces = [[0, 1, 5], [0, 5, 4], [1, 2, 5], [2, 3, 4], [2, 4, 5], [3, 0, 4], [0, 2, 1], [0, 3, 2]]
    result = mesh(vertices, faces)
    return result if result.status() == mf.Error.NoError else None


def write_stl(filename, vertices, triangles):
    corners = vertices[triangles].astype(np.float32)
    normals = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    lengths = np.linalg.norm(normals, axis=1)
    normals /= np.where(lengths > 0, lengths, 1)[:, None]
    packet = np.zeros(len(corners), dtype=[('normal', '<f4', 3), ('vertices', '<f4', (3, 3)), ('attribute', '<u2')])
    packet['normal'], packet['vertices'] = normals, corners
    with filename.open('wb') as file:
        file.write(b'Ulyanovsk city model | millimeters | OpenStreetMap and Copernicus DEM'.ljust(80))
        file.write(struct.pack('<I', len(packet)))
        packet.tofile(file)


def make_tile(name, origin_x, origin_y, city_height, buildings):
    started = time.monotonic()
    zone = box(origin_x, origin_y, origin_x + TILE_SIZE, origin_y + TILE_SIZE)
    base = terrain_solid(city_height, origin_x, origin_y)
    pieces = [base]
    relevant = set()
    roof_count = 0
    prism = mf.Manifold.cube((TILE_SIZE, TILE_SIZE, 200))
    for feature, footprint, floor, peak, roof_h, shape, method, label in buildings:
        if not footprint.intersects(zone):
            continue
        for clipped in polygons(footprint.intersection(zone)):
            if clipped.area < 0.004:
                continue
            portion = affinity.translate(clipped, -origin_x, -origin_y)
            deck = peak
            roof = None
            if shape in ('hipped', 'gabled', 'pyramidal'):
                complete = affinity.translate(footprint, -origin_x, -origin_y)
                roof = hipped_roof(complete, peak - roof_h, peak, shape)
                if roof is not None:
                    deck = peak - roof_h
                    roof = roof ^ prism
            cross_section = mf.CrossSection(contours(portion), mf.FillRule.Positive)
            if cross_section.is_empty():
                continue
            main = cross_section.extrude(deck - floor).translate((0, 0, floor))
            if roof is not None and not roof.is_empty():
                main = main + roof
                roof_count += 1
            if main.status() != mf.Error.NoError:
                raise ValueError((feature, main.status()))
            pieces.append(main)
            relevant.add((feature, method))

    merged = mf.Manifold.batch_boolean(pieces, mf.OpType.Add)
    if merged.status() != mf.Error.NoError or merged.is_empty():
        raise ValueError((name, merged.status()))
    shells = [shell for shell in merged.decompose() if abs(shell.volume()) > 1e-5]
    if len(shells) != 1:
        raise ValueError(f'{name}: expected one solid, got shell volumes {[s.volume() for s in shells]}')
    merged = shells[0].set_tolerance(0.015)
    merged = max(merged.decompose(), key=lambda shell: shell.volume())
    result = merged.to_mesh64()
    vertices = np.asarray(result.vert_properties)[:, :3]
    faces = np.asarray(result.tri_verts)
    filename = STAGE / f'Ulyanovsk-{name}.stl'
    write_stl(filename, vertices, faces)
    np.savez_compressed(ROOT / f'{name}.npz', vertices=vertices, faces=faces)
    stats = {
        'tile': name, 'features': len(relevant), 'pitched_roofs': roof_count, 'triangles': len(faces),
        'max_z_mm': round(float(np.max(vertices[:, 2])), 2),
        'volume_mm3': round(merged.volume()), 'genus': merged.genus(),
    }
    print(f'{stats} in {time.monotonic() - started:.1f} s', flush=True)
    return stats, relevant


def main():
    outlines, parts, streets, plazas, green = open_map()
    ground, elevation_range = terrain()
    roads = street_relief(streets, plazas, outlines + parts)
    city_height = ground - 0.72 * roads
    buildings = organize_buildings(outlines, parts, ground)
    names = [(feature, name, round(g.centroid.x, 1), round(g.centroid.y, 1)) for feature, g, _, _, _, _, _, name in buildings if name]
    print(f'{len(outlines)} outlines, {len(parts)} parts, {len(streets)} street segments, elevation {elevation_range}', flush=True)
    print([entry for entry in names if any(name in entry[1] for name in ('Гончаров', 'мемориал', 'университет', 'Венец'))], flush=True)
    land = Image.new('L', (MODEL_SIZE + 1, MODEL_SIZE + 1))
    paint_polygons(ImageDraw.Draw(land), [green], 1, 255)
    np.savez_compressed(ROOT / 'surfaces.npz', ground=ground, roads=roads, city=city_height, green=np.asarray(land))
    tile_stats = []
    all_features = set()
    for name, x, y in TILES:
        stats, relevant = make_tile(name, x, y, city_height, buildings)
        tile_stats.append(stats)
        all_features.update(relevant)
    info = {
        'counts': collections.Counter(method for _, method in all_features), 'terrain_range': elevation_range,
        'bounds': [*unproject(0, 0), *unproject(MODEL_SIZE, MODEL_SIZE)],
        'tiles': tile_stats, 'names': names,
    }
    (ROOT / 'stats.json').write_text(json.dumps(info, ensure_ascii=False, indent=2), 'utf-8')


if __name__ == '__main__':
    main()
