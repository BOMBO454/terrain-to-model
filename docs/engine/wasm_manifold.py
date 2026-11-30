"""Adapt the Manifold operations used by the generator to its JavaScript API."""

from types import SimpleNamespace

import numpy as np
from city_manifold import create_cross_section, create_manifold, read_mesh
from city_manifold import cube, union, intersection, difference

FillRule = SimpleNamespace(Positive='Positive')
Error = SimpleNamespace(NoError='NoError')
OpType = SimpleNamespace(Add='Add')


class Mesh64:
    def __init__(self, vertices, triangles):
        self.vertices = np.ascontiguousarray(vertices, dtype=np.float32)
        self.triangles = np.ascontiguousarray(triangles, dtype=np.uint32)


class CrossSection:
    def __init__(self, contours, rule):
        self.handle = create_cross_section([contour.tolist() for contour in contours], rule)

    def __del__(self):
        self.handle.delete()

    def is_empty(self):
        return self.handle.isEmpty()

    def extrude(self, height):
        return Manifold(handle=self.handle.extrude(float(height)))


class Manifold:
    def __init__(self, mesh=None, *, handle=None):
        self.handle = handle if mesh is None else create_manifold(mesh.vertices, mesh.triangles)

    def __del__(self):
        self.handle.delete()

    @classmethod
    def cube(cls, dimensions):
        return cls(handle=cube(*(float(n) for n in dimensions)))

    @classmethod
    def batch_boolean(cls, bodies, operation):
        if operation != OpType.Add:
            raise ValueError('Unknown Manifold boolean operation.')
        return cls(handle=union([body.handle for body in bodies]))

    def __add__(self, other):
        return Manifold(handle=union([self.handle, other.handle]))

    def __sub__(self, other):
        return Manifold(handle=difference(self.handle, other.handle))

    def __xor__(self, other):
        return Manifold(handle=intersection(self.handle, other.handle))

    def translate(self, offset):
        return Manifold(handle=self.handle.translate(*(float(n) for n in offset)))

    def set_tolerance(self, tolerance):
        return Manifold(handle=self.handle.setTolerance(tolerance))

    def status(self):
        return self.handle.status()

    def is_empty(self):
        return self.handle.isEmpty()

    def volume(self):
        return self.handle.volume()

    def decompose(self):
        return [Manifold(handle=part) for part in self.handle.decompose()]

    def to_mesh64(self):
        mesh = read_mesh(self.handle)
        vertices = np.frombuffer(mesh.vertProperties.to_py(), dtype=np.float32).reshape(-1, mesh.numProp)
        faces = np.frombuffer(mesh.triVerts.to_py(), dtype=np.uint32).reshape(-1, 3)
        return SimpleNamespace(vert_properties=vertices.astype(np.float64), tri_verts=faces)
