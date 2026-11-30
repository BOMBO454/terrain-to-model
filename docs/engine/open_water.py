import gzip
import json
import math
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from urllib.parse import urlparse

from shapely import make_valid, union_all
from shapely.geometry import Polygon

from local_atlas import fetch


def read_varint(data, position):
    value = 0
    for shift in range(0,70,7):
        if position >= len(data):
            raise ValueError('Некорректный слой карты.')
        byte = data[position]
        position += 1
        value |= (byte & 127) << shift
        if byte < 128:
            return value, position
    raise ValueError('Некорректное число в слое карты.')


def fields(data):
    pos=0
    while pos<len(data):
        tag,pos=read_varint(data,pos)
        kind=tag&7
        if kind == 0:
            value,pos=read_varint(data,pos)
        elif kind == 2:
            size,pos=read_varint(data,pos)
            end=pos+size
            if end>len(data):
                raise ValueError('Неполный слой карты.')
            value=data[pos:end]
            pos=end
        elif kind in (1,5):
            pos += 8 if kind==1 else 4
            continue
        else:
            raise ValueError('Неизвестный формат слоя карты.')
        yield tag>>3,value


def rings(commands):
    pos,x,y=0,0,0
    ring=[]
    while pos<len(commands):
        token,pos=read_varint(commands,pos)
        kind,count=token&7,token>>3
        if kind==7:
            if len(ring)>=3:
                yield ring
            ring=[]
            continue
        if kind not in (1,2) or count>(len(commands)-pos)//2:
            raise ValueError('Некорректная геометрия водоёма.')
        for _ in range(count):
            dx,pos=read_varint(commands,pos)
            dy,pos=read_varint(commands,pos)
            x+=(dx>>1)^-(dx&1)
            y+=(dy>>1)^-(dy&1)
            ring.append((x,y))


@lru_cache(maxsize=1)
def tile_template():
    metadata=json.loads(fetch('https://tiles.openfreemap.org/planet',timeout=12,limit=220_000))
    candidate=metadata['tiles'][0]
    host=urlparse(candidate).hostname
    if host!='tiles.openfreemap.org' or not candidate.startswith('https://'):
        raise ValueError('Адрес векторного слоя изменился.')
    return candidate


@lru_cache(maxsize=64)
def water_tile(z,x,y):
    uri=tile_template().replace('{z}',str(z)).replace('{x}',str(x)).replace('{y}',str(y))
    return decode_water_tile(fetch(uri,timeout=12,limit=3_000_000))


def decode_water_tile(data):
    if data.startswith(b'\x1f\x8b'):
        data=gzip.decompress(data)
    for n,layer in fields(data):
        if n!=3:
            continue
        attrs=list(fields(layer))
        name=next((v for k,v in attrs if k==1),b'')
        if name!=b'water':
            continue
        extent=next((v for k,v in attrs if k==5),4096)
        result=[]
        for _,feature in (item for item in attrs if item[0]==2):
            item=dict(fields(feature))
            if item.get(3)!=3 or 4 not in item:
                continue
            shell=None
            holes=[]
            for ring in rings(item[4]):
                signed=sum(a*d-b*c for (a,b),(c,d) in zip(ring,ring[1:]+ring[:1]))
                if signed>0:
                    if shell: result.append((shell,holes))
                    shell,holes=ring,[]
                elif signed<0 and shell:
                    holes.append(ring)
            if shell:result.append((shell,holes))
        return extent,result
    return 4096,[]


def water_tiles(west, south, east, north):
    z=14
    count=2**z
    def project_tile(lon,lat):
        return (lon+180)/360*count,(1-math.asinh(math.tan(math.radians(lat)))/math.pi)*count/2
    xmin,ymin=project_tile(west,north)
    xmax,ymax=project_tile(east,south)
    return [(z,x,y) for x in range(math.floor(xmin),min(count-1,math.floor(xmax))+1)
            for y in range(math.floor(ymin),math.floor(ymax)+1)]


def extra_water(west, south, east, north, project, boundary, tiles=None):
    if tiles is None:
        tile_template()
        with ThreadPoolExecutor(max_workers=4) as executor:
            indices = water_tiles(west, south, east, north)
            tiles = dict(zip(indices, executor.map(lambda tile: water_tile(*tile), indices)))
    result=[]
    for (z,x,y),(extent,cells) in tiles.items():
        count=2**z

        def point(u,v):
            lon=(x+u/extent)/count*360-180
            lat=math.degrees(math.atan(math.sinh(math.pi*(1-2*(y+v/extent)/count))))
            return project(lon,lat)

        for outer,inner in cells:
            polygon=Polygon([point(*p) for p in outer],[[point(*p) for p in ring] for ring in inner])
            if polygon.intersects(boundary):
                result.append(make_valid(polygon).intersection(boundary))
    return union_all(result)
