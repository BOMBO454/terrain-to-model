from build_model import *


PRINT_STEPS = 625
PITCH = TILE_SIZE / PRINT_STEPS


def roof_surface(geometry, x, y, peak, roof_h, shape):
    if shape not in ('hipped', 'gabled', 'pyramidal') or geometry.interiors:
        return peak
    rectangle = geometry.minimum_rotated_rectangle
    if geometry.area < rectangle.area * 0.71:
        return peak
    corners = np.asarray(rectangle.exterior.coords)[:4]
    side = np.roll(corners, -1, axis=0) - corners
    length = np.linalg.norm(side, axis=1)
    offset = int(np.argmax(length))
    along, across = side[offset] / length[offset], side[(offset + 1) % 4] / length[(offset + 1) % 4]
    half_long, half_short = length[offset] / 2, length[(offset + 1) % 4] / 2
    if min(half_long, half_short) <= 0.75:
        return peak
    center = corners.mean(axis=0)
    dx, dy = x - center[0], y - center[1]
    ridge = 1 - np.abs(dx * across[0] + dy * across[1]) / half_short
    if shape != 'gabled':
        width = half_long if shape == 'pyramidal' else half_short
        roof_end = (half_long - np.abs(dx * along[0] + dy * along[1])) / width
        ridge = np.minimum(ridge, roof_end)
    return peak - roof_h + roof_h * np.clip(ridge, 0, 1)


def model_surface(buildings, ground):
    grid = np.arange(2 * PRINT_STEPS + 1) * PITCH
    x, y = np.meshgrid(grid, grid)
    city = bilinear(ground, x, y)
    building_mask = np.zeros(city.shape, dtype=np.uint8)
    for feature, footprint, floor, peak, roof_h, shape, method, label in buildings:
        lx, ly, hx, hy = footprint.bounds
        start_x, start_y = max(0, math.floor(lx / PITCH)), max(0, math.floor(ly / PITCH))
        end_x, end_y = min(len(grid), math.ceil(hx / PITCH) + 1), min(len(grid), math.ceil(hy / PITCH) + 1)
        if start_x >= end_x or start_y >= end_y:
            continue
        region = np.s_[start_y:end_y, start_x:end_x]
        u, v = np.meshgrid(grid[start_x:end_x], grid[start_y:end_y])
        footprint = footprint.buffer(0.075, join_style='mitre')
        inside = sh.contains_xy(footprint, u, v)
        roof = roof_surface(footprint, u, v, peak, roof_h, shape)
        city[region] = np.where(inside, np.maximum(city[region], roof), city[region])
        building_mask[region] |= inside
    return city, building_mask


def print_tile(name, ox, oy, city):
    started = time.monotonic()
    n = PRINT_STEPS + 1
    ix, iy = round(ox / PITCH), round(oy / PITCH)
    local_x, local_y = np.meshgrid(np.arange(n) * PITCH, np.arange(n) * PITCH)
    sample = city[iy:iy + n, ix:ix + n]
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
    faces = np.vstack((surface, np.column_stack((lower, lower_next, rim_next)), np.column_stack((lower, rim_next, rim)), np.column_stack((np.full_like(lower, bottom_center), lower_next, lower))))
    body = mesh(vertices, faces).set_tolerance(0.006)
    assert body.status() == mf.Error.NoError and body.genus() == 0 and len(body.decompose()) == 1
    compact = body.to_mesh64()
    vertices = np.asarray(compact.vert_properties)[:, :3]
    faces = np.asarray(compact.tri_verts)
    write_stl(STAGE / f'Ulyanovsk-{name}.stl', vertices, faces)
    np.savez_compressed(ROOT / f'{name}.npz', vertices=vertices, faces=faces)
    info = {'tile': name, 'triangles': len(faces), 'max_z_mm': round(float(np.max(vertices[:, 2])), 2), 'volume_mm3': round(body.volume())}
    print(f'{info} in {time.monotonic() - started:.1f} s', flush=True)
    return info


def main():
    outlines, parts, streets, plazas, green = open_map()
    ground, elevation = terrain()
    roads = street_relief(streets, plazas, outlines + parts)
    cut = ground - 0.72 * roads
    buildings = organize_buildings(outlines, parts, ground)
    city, bmask = model_surface(buildings, cut)
    landscape = Image.new('L', (MODEL_SIZE + 1, MODEL_SIZE + 1))
    paint_polygons(ImageDraw.Draw(landscape), [green], 1, 255)
    np.savez_compressed(ROOT / 'surfaces.npz', ground=ground, roads=roads, city=city, green=np.asarray(landscape), buildings=bmask)
    tile_stats = [print_tile(name, x, y, city) for name, x, y in TILES]
    present = {feature: method for feature, g, _, _, _, _, method, _ in buildings if g.intersects(MAP_BOX)}
    summary = {
        'counts': collections.Counter(present.values()), 'street_segments': len(streets),
        'terrain_range': elevation, 'bounds': [*unproject(0, 0), *unproject(MODEL_SIZE, MODEL_SIZE)],
        'tiles': tile_stats,
    }
    (ROOT / 'stats.json').write_text(json.dumps(summary, ensure_ascii=False, indent=2), 'utf-8')


if __name__ == '__main__':
    main()
