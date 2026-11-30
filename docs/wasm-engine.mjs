const pythonIndex = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
const manifoldModule = 'https://cdn.jsdelivr.net/npm/manifold-3d@3.5.5/manifold.js';
const sources = [
  'browser_engine', 'wasm_manifold', 'build_model', 'build_print',
  'local_atlas', 'model_layers', 'open_water', 'tile_layout', 'vector_export',
];
const builtin = ['atlas.json', 'surface.dat', 'volumes.json.gz', 'model-layers-v3.json.gz'];

async function getFile(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Не удалось загрузить ${new URL(url).pathname}.`);
  return new Uint8Array(await response.arrayBuffer());
}

function registerManifold(python, runtime) {
  const { CrossSection, Manifold, Mesh } = runtime;
  python.registerJsModule('city_manifold', {
    create_cross_section: (polygons, rule) => new CrossSection(polygons.toJs(), rule),
    create_manifold(vertices, triangles) {
      const xyz = vertices.getBuffer();
      const faces = triangles.getBuffer();
      try {
        const mesh = new Mesh({ numProp: 3, vertProperties: xyz.data, triVerts: faces.data });
        return Manifold.ofMesh(mesh);
      } finally {
        faces.release();
        xyz.release();
      }
    },
    read_mesh: handle => handle.getMesh(),
    cube: (x, y, z) => Manifold.cube([x, y, z]),
    union: bodies => Manifold.union(bodies.toJs()),
    difference: (a, b) => Manifold.difference(a, b),
    intersection: (a, b) => Manifold.intersection(a, b),
  });
}

function copyBytes(value) {
  const view = value.getBuffer('u8');
  try {
    return view.data.slice();
  } finally {
    view.release();
  }
}

export async function createEngine({
  indexURL = pythonIndex,
  pythonURL = new URL('pyodide.mjs', indexURL).href,
  manifoldURL = manifoldModule,
  get = getFile,
} = {}) {
  const [{ loadPyodide }, { default: ManifoldModule }, modules] = await Promise.all([
    import(pythonURL),
    import(manifoldURL),
    Promise.all(sources.map(name => get(new URL(`./engine/${name}.py`, import.meta.url)))),
  ]);
  const [python, manifold] = await Promise.all([loadPyodide({ indexURL }), ManifoldModule()]);
  manifold.setup();
  registerManifold(python, manifold);
  await python.loadPackage(['numpy', 'shapely', 'pillow']);
  python.FS.mkdirTree('/city/builtin');
  sources.forEach((name, index) => python.FS.writeFile(`/city/${name}.py`, modules[index]));
  python.runPython('import sys; sys.path.insert(0, "/city")');
  const api = python.pyimport('browser_engine');
  let builtinPromise;

  function fetchBuiltin() {
    builtinPromise ??= Promise.all(builtin.map(async name => {
      const bytes = await get(new URL(`./assets/${name}`, import.meta.url));
      python.FS.writeFile(`/city/builtin/${name}`, bytes);
    })).catch(error => {
      builtinPromise = undefined;
      throw error;
    });
    return builtinPromise;
  }

  async function invoke(method, params, ...args) {
    const input = python.toPy(params);
    try {
      return await api[method](input, ...args);
    } finally {
      input.destroy?.();
    }
  }

  return {
    async area(params, progress) {
      const result = await invoke('prepare_area', params, progress);
      try {
        const { id, warning } = result.toJs({ dict_converter: Object.fromEntries });
        const files = Object.fromEntries(
          ['atlas.json', 'surface.dat', 'map.webp', 'roads.json'].map(name =>
            [name, python.FS.readFile(`/city/areas/${id}/${name}`)],
          ),
        );
        return { id, warning, files };
      } finally {
        result.destroy();
      }
    },
    async preview(params) {
      if (params.atlas === 'builtin') await fetchBuiltin();
      const result = await invoke('preview', params);
      try {
        return copyBytes(result);
      } finally {
        result.destroy();
      }
    },
    async export(params) {
      if (params.atlas === 'builtin') await fetchBuiltin();
      const result = await invoke('export', params);
      const bytes = result.get(1);
      try {
        return { filename: result.get(0), bytes: copyBytes(bytes), overlaps: result.get(2) };
      } finally {
        bytes.destroy();
        result.destroy();
      }
    },
  };
}
