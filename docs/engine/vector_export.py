import io
import json
import math
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

from build_model import *
from model_layers import MATERIALS, street_and_tree_sources, terrain_height, tile_layers
from tile_layout import hex_corners, hex_terrain, layout_size, tile_offset


BASE_MM = 3.5
ATTRIBUTION = ('© OpenStreetMap contributors. https://www.openstreetmap.org/copyright\n'
               'Слой водоёмов OpenFreeMap / OpenMapTiles. https://openfreemap.org/ https://openmaptiles.org/\n'
               'Рельеф Copernicus DEM GLO-30 или Mapzen Terrain Tiles. Условия использования в приложении.')
CONTENT_TYPES = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'
RELS = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'


def load_surface(path):
    import gzip
    n = json.loads((path / 'atlas.json').read_text('utf-8'))['samples']
    raw = np.frombuffer(gzip.decompress((path / 'surface.dat').read_bytes()), dtype='<i2').reshape(2, n, n)
    return raw[0] / 20


def read_volumes(path):
    import gzip
    items = json.loads(gzip.decompress((path / 'volumes.json.gz').read_bytes()))
    return [(sh.from_wkb(bytes.fromhex(poly)), peak, roof, shape) for poly, peak, roof, shape in items]


def terrain_arrays(z, width, depth):
    ny, nx = np.subtract(z.shape, 1)
    x, y = np.meshgrid(np.linspace(0, width, nx + 1), np.linspace(0, depth, ny + 1))
    vertices = np.column_stack((x.ravel(), y.ravel(), z.ravel()))
    grid = np.arange((nx + 1) * (ny + 1)).reshape(z.shape)
    a, b, c, d = [v.ravel() for v in (grid[:-1, :-1], grid[:-1, 1:], grid[1:, 1:], grid[1:, :-1])]
    rim = np.concatenate((grid[0, :-1], grid[:-1, -1], grid[-1, :0:-1], grid[:0:-1, 0]))
    following = np.roll(rim, -1)
    lower = np.arange(len(vertices), len(vertices) + len(rim))
    next_lower = np.roll(lower, -1)
    center = np.full_like(lower, len(vertices) + len(rim))
    floor = vertices[rim].copy()
    floor[:, 2] = 0
    vertices = np.vstack((vertices, floor, [width / 2, depth / 2, 0]))
    faces = np.vstack([np.column_stack(t) for t in ((a,b,c),(a,c,d),(lower,next_lower,following),(lower,following,rim),(center,next_lower,lower))])
    return vertices, faces


def arrays(body):
    result = body.to_mesh64()
    return np.asarray(result.vert_properties)[:, :3], np.asarray(result.tri_verts)


def has_printable_faces(body):
    vertices, faces = arrays(body)
    triangles = np.round(vertices,6)[faces]
    cross = np.cross(triangles[:,1]-triangles[:,0],triangles[:,2]-triangles[:,0])
    return np.all(np.any(cross!=0,axis=1))


def build_tile(sample, quads, index, config, zone, altitude, options, streets, trees, scale, preview=False):
    cols, rows, width, depth = (config[key] for key in ('cols', 'rows', 'width', 'height'))
    ratio = layout_size(config)[0] / zone['w']
    dx,dy = tile_offset(index,config)
    x = zone['x'] + dx/ratio
    end_x = x + width/ratio
    y = zone['y'] + dy/ratio
    end_y = y + depth/ratio
    max_segments = max(28, int((76 if preview else 205) / max(1, math.sqrt(rows * cols / 4))))
    nx = min(max_segments, max(8, math.ceil(width/ratio/2.5)))
    ny = min(max_segments, max(8, math.ceil(depth/scale[1]/2.5)))
    feature_scale = math.sqrt(scale[0]*scale[1])
    vertical = feature_scale * options['relief']
    def surface_height(u,v):
        relief = (sample(u,v)-altitude)*vertical
        return BASE_MM + np.clip(relief,0,options['relief_cap'] or math.inf)

    def real_height(points):
        return surface_height(x+points[:,0]/ratio,y+points[:,1]/ratio)

    if config.get('shape')=='hex':
        corners = hex_corners(width, depth)
        bounds = Polygon(corners/ratio + [x,y])
        terrain,get_height = hex_terrain(width,depth,max(5,math.ceil(max(nx,ny)*.53)),real_height)
        outer = mf.CrossSection([corners],mf.FillRule.Positive).extrude(20000)
    else:
        u,v = np.meshgrid(np.linspace(x,end_x,nx+1),np.linspace(y,end_y,ny+1))
        z = surface_height(u,v)
        terrain = terrain_arrays(z,width,depth)
        bounds = box(x,y,end_x,end_y)
        get_height = lambda points: terrain_height(points,z,width,depth)
        outer = mf.Manifold.cube((width,depth,max(20000,z.max()+100)))
    bodies = []
    for footprint, peak, roof, shape in quads:
        if not footprint.intersects(bounds):
            continue
        full_sample = np.asarray(sh.segmentize(footprint, 6).exterior.coords)
        high_ground = BASE_MM + (sample(*full_sample.T).max() - altitude) * vertical
        center = footprint.representative_point()
        reference = sample(center.x,center.y)
        common_top = BASE_MM + (reference-altitude)*vertical + (peak-reference)*feature_scale
        for piece in polygons(footprint.intersection(bounds)):
            if piece.area * ratio ** 2 < 1e-6:
                continue
            local = affinity.scale(affinity.translate(piece, -x, -y), ratio, ratio, origin=(0, 0))
            local = sh.simplify(local, 0, preserve_topology=True)
            sampling = np.asarray(sh.segmentize(piece, 6).exterior.coords)
            z_ground = surface_height(*sampling.T)
            floor = max(.2, float(z_ground.min()) - .8)
            top = max(high_ground + .10, common_top)
            full_top = top
            roof_body = None
            if shape in ('hipped', 'gabled', 'pyramidal') and roof * feature_scale > 0.07:
                whole = affinity.scale(affinity.translate(footprint, -x, -y), ratio, ratio, origin=(0, 0))
                # Use a shared elevation datum where a roof crosses a tile boundary.
                eave = common_top - roof * feature_scale
                if eave > high_ground + .12:
                    roof_body = hipped_roof(orient(whole), eave, common_top, shape)
                    if roof_body is not None:
                        roof_body = roof_body ^ outer
                        top = eave
            cross = mf.CrossSection(contours(local), mf.FillRule.Positive)
            if cross.is_empty():
                continue
            structure = cross.extrude(top - floor).translate((0, 0, floor))
            if roof_body is not None and not roof_body.is_empty():
                joined = (structure + roof_body).set_tolerance(.00002)
                if joined.status() == mf.Error.NoError and has_printable_faces(joined):
                    structure = joined
                else:
                    structure = cross.extrude(full_top-floor).translate((0,0,floor))
            if structure.status() == mf.Error.NoError and structure.volume() > 1e-8:
                bodies.append(structure)
    layers = tile_layers(bounds,width,depth,ratio,get_height,streets,trees,options,feature_scale)
    return terrain, bodies, layers


def cleanup_float_mesh(vertices, faces):
    rounded = vertices.astype('f4')
    unique, indices = np.unique(rounded, axis=0, return_inverse=True)
    triangles = indices[faces]
    triangles = triangles[np.all(triangles != triangles[:, [1,2,0]], axis=1)]
    ordered = np.argsort(triangles, axis=1)
    sorted_tri = np.take_along_axis(triangles, ordered, axis=1)
    _, first, group = np.unique(sorted_tri, axis=0, return_index=True, return_inverse=True)
    handedness = np.sum(ordered > np.roll(ordered, 1, axis=1), axis=1)
    surviving = np.bincount(group, weights=np.where(handedness == 1, 1, -1))
    triangles = sorted_tri[first[surviving != 0]].copy()
    flipped = surviving[surviving != 0] < 0
    triangles[flipped] = triangles[flipped][:, [0,2,1]]
    edge = np.vstack((triangles[:, [0,1]], triangles[:, [1,2]], triangles[:, [2,0]]))
    _, groups, count = np.unique(np.sort(edge, axis=1), axis=0, return_inverse=True, return_counts=True)
    net = np.bincount(groups, weights=np.where(edge[:, 0] < edge[:, 1], 1, -1))
    if not np.all(count == 2) or np.any(net):
        return None
    xyz = unique[triangles]
    area = np.cross(xyz[:, 1] - xyz[:, 0], xyz[:, 2] - xyz[:, 0])
    return (unique, triangles) if np.all(np.any(area != 0, axis=1)) else None


def join_solid(terrain, buildings):
    union = mf.Manifold.batch_boolean([mesh(*terrain), *buildings], mf.OpType.Add)
    if union.status() != mf.Error.NoError or union.is_empty():
        return None
    shells = [s for s in union.decompose() if s.volume() > 1e-6]
    if len(shells) != 1:
        return None
    return cleanup_float_mesh(*arrays(shells[0]))


def pack_zip(entries):
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=5) as archive:
        for name, data in entries:
            archive.writestr(name, data)
    return stream.getvalue()


def encode_3mf(components, name):
    model_xml = io.StringIO()
    model_xml.write(f'<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Title">{name}</metadata><metadata name="Description">{escape(ATTRIBUTION)}</metadata><resources>')
    model_xml.write('<basematerials id="1">')
    model_xml.writelines(f'<base name="{label}" displaycolor="{color}"/>' for label,color,_ in MATERIALS.values())
    model_xml.write('</basematerials>')
    for j, (layer, vertices, faces) in enumerate(components, 2):
        label, _, material = MATERIALS[layer]
        model_xml.write(f'<object id="{j}" type="model" name="{label}" pid="1" pindex="{material}"><mesh><vertices>')
        model_xml.writelines(f'<vertex x="{x:.6f}" y="{y:.6f}" z="{z:.6f}"/>\n' for x,y,z in vertices)
        model_xml.write('</vertices><triangles>')
        model_xml.writelines(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>\n' for a,b,c in faces)
        model_xml.write('</triangles></mesh></object>')
    parent = len(components) + 2
    model_xml.write(f'<object id="{parent}" type="model"><components>')
    model_xml.writelines(f'<component objectid="{j}"/>' for j in range(2, parent))
    model_xml.write(f'</components></object></resources><build><item objectid="{parent}"/></build></model>')
    return pack_zip([('[Content_Types].xml', CONTENT_TYPES), ('_rels/.rels', RELS), ('3D/3dmodel.model', model_xml.getvalue())])


def encode_obj(items):
    text = io.StringIO()
    text.write('# Ulyanovsk city tiles | Z up | millimeters\n')
    text.writelines(f'# {line}\n' for line in ATTRIBUTION.splitlines())
    base_vertex = 1
    for name, components, x, y in items:
        text.write(f'o {name}\n')
        for n, (layer, vertices, faces) in enumerate(components):
            text.write(f'g {name}-{layer}-{n}\n')
            text.writelines(f'v {vx+x:.6f} {vy+y:.6f} {z:.6f}\n' for vx,vy,z in vertices)
            text.writelines(f'f {a+base_vertex} {b+base_vertex} {c+base_vertex}\n' for a,b,c in faces)
            base_vertex += len(vertices)
    return text.getvalue().encode('utf-8')


def encode_stl(components):
    dtype = [('normal','<f4',3), ('vertices','<f4',(3,3)), ('attribute','<u2')]
    stream = io.BytesIO(b'City Tiles | millimeters | OpenStreetMap and open elevation data'.ljust(80) + struct.pack('<I', sum(len(f) for _, f in components)))
    stream.seek(84)
    for vertices, faces in components:
        corners = vertices[faces].astype('f4')
        normals = np.cross(corners[:,1]-corners[:,0], corners[:,2]-corners[:,0])
        lengths = np.linalg.norm(normals, axis=1)
        records = np.zeros(len(corners), dtype=dtype)
        records['vertices'] = corners
        records['normal'] = normals / np.maximum(lengths[:,None], 1e-20)
        stream.write(records.tobytes())
    return stream.getvalue()


def area_polygon(zone):
    x,y,w,h = (zone[key] for key in ('x','y','w','h'))
    rectangle = box(x,y,x+w,y+h)
    return affinity.rotate(rectangle,-zone['angle'],origin='center') if zone['angle'] else rectangle


def validated_request(request, span=2250):
    config, zone, format, target = (request[key] for key in ('config', 'zone', 'format', 'target'))
    if format not in ('stl','3mf','obj'):
        raise ValueError('Неизвестный формат.')
    for key, low, high in [('cols',1,6), ('rows',1,6), ('width',40,400), ('height',40,400)]:
        value = config[key]
        allowed = (int,) if key in ('cols','rows') else (int,float)
        if type(value) not in allowed or not low <= value <= high:
            raise ValueError('Некорректные параметры плиток.')
    if config.get('shape','square') not in ('square','hex'):
        raise ValueError('Неизвестная форма плитки.')
    zone = {key: float(zone[key]) for key in ('x','y','w','h')} | {'angle':float(zone.get('angle',0))}
    if not all(map(math.isfinite,zone.values())) or min(zone['w'],zone['h']) <= 1 or abs(zone['angle']) > 180:
        raise ValueError('Некорректные размеры или угол поворота участка.')
    west,south,east,north = area_polygon(zone).bounds
    if not (-.0001 <= west <= east <= span+.0001 and -.0001 <= south <= north <= span+.0001):
        raise ValueError('Поворот или положение участка выходит за границы загруженной карты.')
    total = config['rows'] * config['cols']
    assembly = format == 'obj' and target == 'assembly'
    indexes = range(total) if target == 'all' or assembly else [int(target)]
    if any(not 0 <= i < total for i in indexes):
        raise ValueError('Плитка отсутствует в сетке.')
    return config, zone, format, assembly, indexes


def model_options(request):
    supplied = request.get('options', {})
    options = {key: bool(supplied.get(key, True)) for key in ('buildings','roads','paths','trees','water')}
    for key,default,low,high in (('relief',.75,0,1.75),('road_height',.42,.24,1.2),('road_width',1,.75,1.65)):
        value = float(supplied.get(key,default))
        if not low <= value <= high:
            raise ValueError('Параметр модели выходит за допустимый диапазон.')
        options[key] = value
    cap = float(supplied.get('relief_cap',0))
    if not 0 <= cap <= 250 or 0 < cap < 1:
        raise ValueError('Предел перепада должен быть от 1 до 250 мм.')
    options['relief_cap'] = cap
    return options


def tile_inputs(path, zone, config, options, step):
    x, y, w, h = (zone[key] for key in ('x','y','w','h'))
    source, volumes = load_surface(path), read_volumes(path)
    region = area_polygon(zone)
    volumes = [v for v in volumes if v[0].intersects(region)] if options['buildings'] else []
    width, depth = layout_size(config)
    rx, ry = width/w, depth/h
    streets, trees = street_and_tree_sources(path,region,min(rx,ry),options,[v[0] for v in volumes])

    def ground(u,v):
        return bilinear(source,u/step,v/step)

    if zone['angle'] == 0 and math.isclose(rx,ry,rel_tol=1e-12):
        i, j = max(0,math.floor(x/step)), max(0,math.floor(y/step))
        a, b = math.ceil((x+w)/step), math.ceil((y+h)/step)
        samples = source[j:b+1,i:a+1]
        altitude, top = samples.min(), samples.max()
        sample = ground
    else:
        # Work in tile-aligned coordinates with one XY scale after transforming the atlas.
        c,s = math.cos(math.radians(zone['angle'])), math.sin(math.radians(zone['angle']))
        cx,cy = x+w/2,y+h/2
        stretch = ry/rx
        aligned_depth = h*stretch
        matrix = [c,-s,s*stretch,c*stretch,w/2-c*cx+s*cy,aligned_depth/2-(s*cx+c*cy)*stretch]
        volumes = [(affinity.affine_transform(poly,matrix),*details) for poly,*details in volumes]
        streets = {key:affinity.affine_transform(poly,matrix) for key,poly in streets.items()}
        a,b,d,e,tx,ty = matrix
        trees = [[a*u+b*v+tx,d*u+e*v+ty,*details] for u,v,*details in trees]

        def sample(u,v):
            east,north = u-w/2,(v-aligned_depth/2)/stretch
            return ground(cx+c*east+s*north,cy-s*east+c*north)

        # Use the selected rotated footprint for the relief range.
        u = np.linspace(0,w,math.ceil(w/step)+1)
        v = np.linspace(0,aligned_depth,math.ceil(h/step)+1)
        altitude, top = math.inf, -math.inf
        for start in range(0,len(v),64):
            chunk = sample(u,v[start:start+64,None])
            altitude, top = min(altitude,chunk.min()), max(top,chunk.max())
        zone = {'x':0,'y':0,'w':w,'h':aligned_depth}
    depth = (top-altitude)*math.sqrt(rx*ry)
    if options['relief_cap'] and depth > 0:
        options['relief'] = min(options['relief'],options['relief_cap']/depth)
    return sample, volumes, altitude, streets, trees, zone, (rx,ry)


def run_preview(path, request):
    meta = json.loads((path/'atlas.json').read_text('utf-8'))
    config, zone, _, _, indexes = validated_request({**request,'format':'obj','target':'all'},meta['span'])
    options = model_options(request)
    sample, volumes, altitude, streets, trees, zone, scale = tile_inputs(path, zone, config, options,meta['step'])
    xyz, colors, tile_ids, indices = [], [], [], []
    vertex_offset = 0
    for index in indexes:
        lx,ly = tile_offset(index,config)
        terrain, shapes, layers = build_tile(sample,volumes,index,config,zone,altitude,options,streets,trees,scale,preview=True)
        for layer, vertices, faces in [('terrain',*terrain), *(('buildings',*arrays(shape)) for shape in shapes), *layers]:
            xyz.append((vertices + [lx,ly,0]).astype('<f4'))
            colors.append(np.full(len(vertices), MATERIALS[layer][2], dtype='<f4'))
            tile_ids.append(np.full(len(vertices),index,dtype='<f4'))
            indices.append((faces + vertex_offset).astype('<u4'))
            vertex_offset += len(vertices)
    joined = np.concatenate(indices)
    header = struct.pack('<II', vertex_offset, joined.size)
    return b''.join((header,np.concatenate(xyz).tobytes(),np.concatenate(colors).tobytes(),np.concatenate(tile_ids).tobytes(),joined.tobytes()))


def run_export(path, request):
    meta = json.loads((path/'atlas.json').read_text('utf-8'))
    config, zone, format, assembly, indexes = validated_request(request,meta['span'])
    options = model_options(request)
    sample, volumes, altitude, streets, trees, zone, scale = tile_inputs(path, zone, config, options,meta['step'])
    files, items, multi = [], [], False
    for index in indexes:
        row, c = divmod(index, config['cols'])
        name = f'city-r{row+1}-c{c+1}'
        terrain, buildings, layers = build_tile(sample,volumes,index,config,zone,altitude,options,streets,trees,scale)
        components = [('terrain',*terrain), *(('buildings',*arrays(body)) for body in buildings), *layers]
        if format == 'stl':
            solids = [mesh(v,f) for _,v,f in layers]
            single = join_solid(terrain, [*buildings,*solids]) if all(s.status()==mf.Error.NoError for s in solids) else None
            multi |= single is None
            data = encode_stl([single] if single is not None else [(v,f) for _,v,f in components])
        else:
            if assembly:
                items.append((name, components, *tile_offset(index,config)))
                continue
            data = encode_obj([(name, components, 0, 0)]) if format == 'obj' else encode_3mf(components, name)
        files.append((f'{name}.{format}', data))
    if assembly:
        return 'city-assembled.obj', encode_obj(items), False
    if len(files) == 1:
        return *files[0], multi
    note = 'В отдельных STL слои представлены замкнутыми объёмами с пересечениями. Для раздельного управления слоями используйте 3MF.\n' if multi else ''
    files.append(('README.txt', f'Ряды r идут сверху вниз, столбцы c слева направо в выбранной ориентации. Размеры в миллиметрах.\n{note}\n{ATTRIBUTION}'))
    return f'city-{config["cols"]}x{config["rows"]}-{format}.zip', pack_zip(files), multi
