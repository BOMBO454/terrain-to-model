"""Load public source data over browser fetch and run the shared generator."""

import asyncio
import json
import re
import shutil
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree as ET

from js import AbortSignal
from pyodide.http import pyfetch

from local_atlas import (
    DIM, build_city, osm_addresses, prepare_roads, projection, terrain_tiles,
    valid_osm, validate_center,
)
from model_layers import prepare_model_layers
from open_water import decode_water_tile, water_tiles
from vector_export import run_export, run_preview

ROOT = Path('/city')
CACHE = ROOT / 'areas'
areas = {}


async def download(url, *, timeout=24, limit=35_000_000):
    response = await pyfetch(url, signal=AbortSignal.timeout(timeout * 1000))
    response.raise_for_status()
    data = await response.bytes()
    if len(data) > limit:
        raise ValueError('Слишком большой ответ источника.')
    return data


async def osm_data(inverse, refresh):
    addresses = osm_addresses(inverse)
    map_url = addresses[0]
    cache = 'reload' if refresh else 'default'
    limit = asyncio.Semaphore(2)

    async def request(url):
        async with limit:
            response = await pyfetch(url, cache=cache, signal=AbortSignal.timeout(27_000))
            if response.status == 400 and url.startswith(map_url.split('?')[0]):
                return None
            response.raise_for_status()
            return await response.bytes()

    async def read_bbox(bbox, level, url):
        raw = await request(url)
        if raw is not None:
            if len(raw) <= 35_000_000 and valid_osm(raw):
                return [raw]
            if len(raw) <= 35_000_000:
                raise ValueError('Некорректный ответ OpenStreetMap.')
        if not level:
            raise ValueError('В области слишком много объектов OpenStreetMap.')
        west, south, east, north = bbox
        middle_x, middle_y = (west + east) / 2, (south + north) / 2
        boxes = [(a,b,c,d) for a,c in ((west,middle_x),(middle_x,east))
                 for b,d in ((south,middle_y),(middle_y,north))]
        tasks = [
            read_bbox(box, level - 1, map_url.split('?')[0] + '?bbox=' +
                      ','.join(f'{coordinate:.8f}' for coordinate in box))
            for box in boxes
        ]
        parts = await asyncio.gather(*tasks, return_exceptions=True)
        for part in parts:
            if isinstance(part, BaseException):
                raise part
        return [part for group in parts for part in group]

    bbox = tuple(map(float, parse_qs(urlsplit(map_url).query)['bbox'][0].split(',')))
    try:
        parts = await read_bbox(bbox, 2, map_url)
        if len(parts) == 1:
            return map_url, parts[0]
        merged = ET.Element('osm', {'version': '0.6'})
        seen = set()
        for raw in parts:
            for item in ET.fromstring(raw):
                key = (item.tag, item.get('id'))
                if key[1] is not None and key not in seen:
                    seen.add(key)
                    merged.append(item)
        return map_url, ET.tostring(merged, encoding='utf-8')
    except (OSError, ValueError):
        pass

    for url in addresses[1:]:
        try:
            raw = await request(url)
            if len(raw) <= 35_000_000 and valid_osm(raw):
                return url, raw
        except (OSError, ValueError):
            continue
    raise ValueError('Не удалось получить данные OpenStreetMap. Повторите запрос позже или уменьшите область.')


async def territory_elevations(inverse):
    z = 12
    left, top, right, bottom = terrain_tiles(inverse, z)
    urls = [
        f'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
        for x in range(left, right + 1) for y in range(top, bottom + 1)
        if not (CACHE / 'terrain' / f'{z}-{x}-{y}.png').exists()
    ]
    try:
        cells = await asyncio.gather(*(download(url, timeout=18, limit=2_000_000) for url in urls))
    except (OSError, ValueError) as error:
        raise ValueError('Не удалось загрузить высоты рельефа. Повторите запрос.') from error
    return dict(zip(urls, cells))


async def territory_water(west, south, east, north):
    metadata = json.loads(await download('https://tiles.openfreemap.org/planet', timeout=12, limit=220_000))
    template = metadata['tiles'][0]
    if urlsplit(template).scheme != 'https' or urlsplit(template).hostname != 'tiles.openfreemap.org':
        raise ValueError('Адрес векторного слоя изменился.')
    limit = asyncio.Semaphore(4)

    async def cell(z, x, y):
        url = template.replace('{z}', str(z)).replace('{x}', str(x)).replace('{y}', str(y))
        async with limit:
            raw = await download(url, timeout=12, limit=3_000_000)
        return (z, x, y), decode_water_tile(raw)

    return dict(await asyncio.gather(*(cell(*tile) for tile in water_tiles(west, south, east, north))))


async def prepare_area(params, progress):
    lat, lon = float(params['lat']), float(params['lon'])
    span = float(params.get('span', 2250))
    validate_center(lat, lon)
    if not 2250 <= span <= 3500:
        raise ValueError('Выбранный участок слишком велик для загрузки с запасом.')
    refresh = params.get('refresh') is True
    name = str(params['name'])[:250]
    cache_key = (round(lat, 6), round(lon, 6), span)
    if not refresh and cache_key in areas:
        return areas[cache_key]
    _, inverse = projection(lat, lon, span)
    progress(18, 'Загружаем здания, улицы и деревья из OpenStreetMap.', True)
    osm_url, osm = await osm_data(inverse, refresh)
    progress(48, 'Загружаем высоты рельефа.', True)
    elevations = await territory_elevations(inverse)
    progress(60, 'Загружаем векторный слой водоёмов.', True)
    warning = ''
    try:
        water = await territory_water(*inverse(0, 0), *inverse(DIM, DIM))
    except (OSError, ValueError, KeyError, IndexError):
        water = {}
        warning = 'Дополнительный слой водоёмов недоступен. Использованы данные OpenStreetMap.'
    inputs = {osm_url: osm, **elevations}

    def prepared(url, **kwargs):
        try:
            return inputs[url]
        except KeyError as error:
            raise OSError(url) from error

    progress(70, 'Обрабатываем контуры и рельеф в браузере.', False)
    key = build_city(CACHE, name, lat, lon, refresh, span, download=prepared)
    directory = CACHE / key
    progress(93, 'Подготавливаем слои модели.', False)
    prepare_roads(directory, directory / 'map.osm')
    prepare_model_layers(directory, directory / 'map.osm', water_tiles=water)
    previous = areas.pop(cache_key, None)
    if previous and previous['id'] != key:
        shutil.rmtree(CACHE / previous['id'])
    areas[cache_key] = {'id': key, 'warning': warning}
    while len(areas) > 3:
        expired = areas.pop(next(iter(areas)))
        shutil.rmtree(CACHE / expired['id'])
    return areas[cache_key]


def atlas_path(key):
    if key == 'builtin':
        return ROOT / 'builtin'
    if not re.fullmatch(r'[0-9a-f]{16}', key):
        raise ValueError('Нет данных для выбранного участка.')
    return CACHE / key


def preview(request):
    return run_preview(atlas_path(request.get('atlas', 'builtin')), request)


def export(request):
    return run_export(atlas_path(request.get('atlas', 'builtin')), request)
