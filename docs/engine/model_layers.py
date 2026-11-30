import gzip
import json
import math

import numpy as np
from shapely import affinity, constrained_delaunay_triangles, contains_xy, get_coordinates, get_exterior_ring, get_parts, segmentize, set_precision, union_all
from shapely.geometry import LineString, Point, box

import build_model as geo


SCALE = .4
SPAN = 2250
MATERIALS = {'terrain': ('Terrain', '#EBEAE3', 0), 'buildings': ('Buildings', '#DCAD75', 1),
             'roads': ('Roads', '#6F8195', 2), 'paths': ('Paths', '#A1AAB5', 3), 'trees': ('Trees', '#598668', 4),
             'water': ('Water', '#62AFC2', 5)}


def mapped_water(directory, water, boundary, scale, samples):
    complete = union_all(water['areas']).intersection(boundary)
    shores = union_all(water['shore']).intersection(boundary)
    inferred = []
    if not shores.is_empty and shores.length > 20*scale:
        raw = np.frombuffer(gzip.decompress((directory/'surface.dat').read_bytes()),dtype='<i2').reshape(2,samples,samples)[0]
        metres_per_pixel = (boundary.bounds[2]/scale)/(samples-1)
        pitch = metres_per_pixel*scale
        extent = boundary.bounds[2]
        def elevation(x,y):
            return geo.bilinear(raw,x/pitch,y/pitch)/20
        border_points = get_coordinates(segmentize(shores,5*scale))
        shore_level = np.quantile(elevation(*border_points.T),.20)
        edges = union_all([shores,boundary.boundary])
        parts = get_parts(geo.sh.polygonize(get_parts(edges)))
        mark = np.linspace(0,extent,113)
        px,py = np.meshgrid(mark,mark)
        for piece in parts:
            if piece.area < 300*scale*scale or piece.area > .995*boundary.area:
                continue
            inside = contains_xy(piece,px,py)
            if not inside.any():
                continue
            values=elevation(px[inside],py[inside])
            low,median,high = np.quantile(values,[.10,.5,.9])
            if median < shore_level+2 and high-low<4.5:
                inferred.append(piece)
        if not inferred:
            # A partial reservoir outline can end inside the tile. Fill low flat cells only near a mapped shore.
            step=extent/140
            nodes=(np.arange(140)+.5)*step
            xx,yy=np.meshgrid(nodes,nodes)
            values=elevation(xx,yy)
            dy,dx=np.gradient(values)
            low=(values<=shore_level+1.45)&(np.hypot(dx,dy)<.85)
            polygons=[]
            for row,mask in enumerate(low):
                runs=np.flatnonzero(np.diff(np.r_[False,mask,False]))
                for a,b in zip(runs[::2],runs[1::2]):
                    polygons.append(box(a*step,row*step,b*step,(row+1)*step))
            nearby=shores.buffer(25*scale)
            for piece in geo.polygons(union_all(polygons)):
                if piece.area>1800*scale*scale and piece.intersects(nearby):
                    inferred.append(piece.simplify(step*.7))
    channels=[line.buffer(min(30,width)*scale/2,quad_segs=2) for line,width in water['channels']]
    return union_all([complete,*inferred,*channels]).intersection(boundary)


def prepare_model_layers(directory, raw, *, online=False, water_tiles=None):
    output = directory / 'model-layers-v3.json.gz'
    if output.exists():
        return output
    meta = json.loads((directory / 'atlas.json').read_text('utf-8'))
    west, south = meta['southwest']
    east, north = meta['northeast']
    extent = SPAN * SCALE
    scale = extent / meta['span']
    boundary = box(0, 0, extent, extent)

    def project(lon, lat):
        return (lon-west)*extent/(east-west), (lat-south)*extent/(north-south)

    roads, plants = [], {name: [] for name in ('trees', 'row', 'wood', 'park')}
    waterways = {key:[] for key in ('areas','shore','channels')}
    buildings, parts, _, plazas, _ = geo.open_map(raw,project,road_features=roads,plants=plants,water=waterways)
    aquatic = mapped_water(directory,waterways,boundary,scale,meta['samples'])
    if online or water_tiles:
        try:
            from open_water import extra_water
            aquatic=union_all([aquatic,extra_water(west,south,east,north,project,boundary,water_tiles)])
        except (OSError, ValueError, KeyError, IndexError) as error:
            print(f'Слой водоёмов: использованы локальные данные OSM ({error!s})',flush=True)
    path_types = {'footway','pedestrian','cycleway','steps','path','bridleway','track'}
    corridors = []
    for line, highway, _, width in roads:
        points = [[round(x/scale, 2), round(y/scale, 2)] for x,y in line.simplify(.10).coords]
        corridors.append(['paths' if highway in path_types else 'roads', width, points])
    plaza_geometry = union_all(plazas).intersection(boundary)
    plaza_wkb = affinity.scale(plaza_geometry, 1/scale, 1/scale, origin=(0,0)).wkb_hex
    obstacles = union_all([aquatic,*(g.buffer(.7) for _,g,_ in buildings+parts),
                           *(line.buffer(width*scale/2 + .65, quad_segs=2) for line,_,_,width in roads)])
    trees, bins = [], {}
    rng = np.random.default_rng(15973)

    def add(x, y, info, inferred):
        if not (0 < x < extent and 0 < y < extent) or contains_xy(obstacles,x,y):
            return
        height = geo.parse_number(info.get('height')) or geo.parse_number(info.get('est_height')) or rng.uniform(6.8, 11.8)
        diameter = geo.parse_number(info.get('diameter_crown')) or height * .61
        diameter = min(15, max(2.5, diameter))
        i, j = int(x/4), int(y/4)
        for a in range(i-1,i+2):
            for b in range(j-1,j+2):
                if any(math.hypot(x-u,y-v) < (diameter+k)*scale*.45 for u,v,k in bins.get((a,b),())):
                    return
        bins.setdefault((i,j), []).append((x,y,diameter))
        trees.append([round(x/scale,2),round(y/scale,2),round(min(34,max(3,height)),2),round(diameter,2),inferred])

    for x,y,info in plants['trees']:
        add(x,y,info,False)
    for row,info in plants['row']:
        for distance in np.linspace(0,row.length,max(2,int(row.length/(8*scale))+1)):
            point = row.interpolate(distance)
            add(point.x,point.y,info,True)
    woods = union_all(plants['wood']).intersection(boundary)
    parks = union_all(plants['park']).intersection(boundary).difference(woods)
    for shape, spacing, limit in [(woods, 13, 780), (parks, 19, 290)]:
        if shape.is_empty:
            continue
        stride = spacing*scale
        x,y = np.meshgrid(np.arange(stride/2,extent,stride),np.arange(stride/2,extent,stride))
        x = x.ravel() + rng.uniform(-.36,.36,x.size)*stride
        y = y.ravel() + rng.uniform(-.36,.36,y.size)*stride
        keep = contains_xy(shape,x,y)
        for index in rng.permutation(np.flatnonzero(keep))[:limit]:
            add(x[index],y[index],{},True)
    archive = {'corridors':corridors,'plazas':plaza_wkb,'trees':trees,
               'water':affinity.scale(aquatic,1/scale,1/scale,origin=(0,0)).wkb_hex}
    temporary = output.with_suffix('.tmp')
    temporary.write_bytes(gzip.compress(json.dumps(archive,separators=(',',':')).encode(),compresslevel=5,mtime=0))
    temporary.replace(output)
    return output


def street_and_tree_sources(path, zone, ratio, options, footprints):
    file = path / 'model-layers-v3.json.gz'
    if not file.exists() or not any(options[k] for k in ('roads','paths','trees','water')):
        return {}, []
    data = json.loads(gzip.decompress(file.read_bytes()))
    region = box(zone['x'],zone['y'],zone['x']+zone['w'],zone['y']+zone['h'])
    expanded = region.buffer(max(32, .65/ratio))
    street_shapes = {key: [] for key in ('roads','paths')}
    for kind,width,points in data['corridors']:
        if not options[kind]:
            continue
        line = LineString(points)
        if line.intersects(expanded):
            width = max(width*options['road_width'], (.48 if kind == 'paths' else .70)/ratio)
            street_shapes[kind].append(line.buffer(width/2,quad_segs=3))
    if options['paths']:
        street_shapes['paths'].append(geo.sh.from_wkb(bytes.fromhex(data['plazas'])).intersection(region))
    cutouts = union_all(footprints)
    roads = union_all(street_shapes['roads']).intersection(region).difference(cutouts)
    paths = union_all(street_shapes['paths']).intersection(region).difference(union_all([roads, cutouts]))
    trees = [tree for tree in data['trees'] if zone['x'] <= tree[0] <= zone['x']+zone['w'] and zone['y'] <= tree[1] <= zone['y']+zone['h']] if options['trees'] else []
    layers = {'roads':roads,'paths':paths}
    if options['water']:
        water = geo.sh.from_wkb(bytes.fromhex(data['water'])).intersection(region)
        layers['water'] = water.difference(union_all([roads,paths,cutouts]))
    return layers, trees


def terrain_height(points, grid, width, depth):
    ny, nx = np.subtract(grid.shape, 1)
    x = np.clip(points[:,0]*nx/width,0,nx)
    y = np.clip(points[:,1]*ny/depth,0,ny)
    i, j = np.minimum(x.astype(int),nx-1), np.minimum(y.astype(int),ny-1)
    u,v = x-i,y-j
    a,b,c,d = grid[j,i],grid[j,i+1],grid[j+1,i+1],grid[j+1,i]
    return np.where(v <= u, a*(1-u)+b*(u-v)+c*v, a*(1-v)+c*u+d*(v-u))


def draped_street(piece, get_height, rise):
    triangles = get_parts(constrained_delaunay_triangles(segmentize(piece, 1.25)))
    if not len(triangles):
        return None
    raw = get_coordinates(get_exterior_ring(triangles)).reshape(-1,4,2)[:,:3]
    points, indexes = np.unique(raw.reshape(-1,2),axis=0,return_inverse=True)
    faces = indexes.reshape(-1,3)
    direction = (raw[:,1,0]-raw[:,0,0])*(raw[:,2,1]-raw[:,0,1]) - (raw[:,1,1]-raw[:,0,1])*(raw[:,2,0]-raw[:,0,0])
    faces[direction < 0] = faces[direction < 0][:,[0,2,1]]
    faces = faces[direction != 0]
    if not len(faces):
        return None
    levels = get_height(points)
    top = np.column_stack((points,levels+rise))
    bottom = np.column_stack((points,np.maximum(.05,levels-max(.76, rise))))
    count = len(points)
    edges = np.concatenate((faces[:,[0,1]],faces[:,[1,2]],faces[:,[2,0]]))
    _, inverse, multiplicity = np.unique(np.sort(edges,axis=1),axis=0,return_inverse=True,return_counts=True)
    a,b = edges[multiplicity[inverse] == 1].T
    faces = np.vstack((faces, faces[:,[0,2,1]]+count, np.column_stack((a+count,b+count,b)),np.column_stack((a+count,b,a))))
    return np.vstack((top,bottom)), faces


def tree_volume(x, y, height, radius, get_height):
    sides = 8
    angles = np.arange(sides) * 2*np.pi/sides
    outline = np.column_stack((np.cos(angles), np.sin(angles)))
    center = np.array([x, y])
    terrain = get_height(np.vstack((center, center + radius*outline)))
    base = max(.05, terrain.min() - .55)
    ground = terrain.max()
    # Each higher ring is inset, and the broad base sits inside the terrain.
    rings = [(base, radius), (ground + .5*height, .8*radius), (ground + height, .45*radius)]
    vertices = np.vstack([np.column_stack((center + r*outline, np.full(sides, z))) for z,r in rings])
    bottom, top = len(vertices), len(vertices)+1
    vertices = np.vstack((vertices, [x,y,base], [x,y,ground+height]))
    faces = []
    last = (len(rings)-1)*sides
    for i in range(sides):
        j = (i+1)%sides
        faces.extend(((bottom,j,i),(last+i,last+j,top)))
        for layer in range(len(rings)-1):
            row = layer*sides
            a,b = row+i,row+j
            faces.extend(((a,b,b+sides),(a,b+sides,a+sides)))
    return vertices,np.asarray(faces)


def tile_layers(bounds, width, depth, ratio, get_height, streets, trees, options):
    x, y, _, _ = bounds.bounds
    is_hex = bounds.geom_type == 'Polygon' and len(bounds.exterior.coords)>5
    result = []
    for kind, geometry in streets.items():
        if geometry.is_empty or not geometry.intersects(bounds):
            continue
        piece = affinity.scale(affinity.translate(geometry.intersection(bounds),-x,-y),ratio,ratio,origin=(0,0))
        rise = .16 if kind=='water' else options['road_height']*(.7 if kind=='paths' else 1)
        for polygon in geo.polygons(set_precision(piece,.00005)):
            if polygon.area < .012:
                continue
            draped = draped_street(polygon,get_height,rise)
            if draped:
                result.append((kind,*draped))
    for gx, gy, height, diameter, _ in trees:
        u, v = (gx-x)*ratio, (gy-y)*ratio
        radius = max(.8,diameter*ratio/2)
        if not (radius <= u <= width-radius and radius <= v <= depth-radius):
            continue
        if is_hex:
            point = Point(gx,gy)
            if not bounds.covers(point) or point.distance(bounds.boundary)<radius/ratio:
                continue
        rise = min(max(1.2, height*ratio), 2*radius)
        result.append(('trees',*tree_volume(u,v,rise,radius,get_height)))
    return result
