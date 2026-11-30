import math

import numpy as np


def layout_size(config):
    cols, rows, w, h = (config[key] for key in ('cols', 'rows', 'width', 'height'))
    if config.get('shape') == 'hex':
        return (1 + .75 * (cols - 1)) * w, (rows + (.5 if cols > 1 else 0)) * h
    return cols * w, rows * h


def tile_offset(index, config):
    cols, rows, w, h = (config[key] for key in ('cols', 'rows', 'width', 'height'))
    row, column = divmod(index, cols)
    south = rows - 1 - row
    if config.get('shape') == 'hex':
        return .75 * column * w, (south + .5 * (column % 2)) * h
    return column * w, south * h


def hex_corners(w, h):
    return np.array([[w/4,0],[3*w/4,0],[w,h/2],[3*w/4,h],[w/4,h],[0,h/2]], dtype=float)


def hex_terrain(width, height, steps, elevation):
    corners = hex_corners(width, height)
    center = np.array([width/2,height/2])
    vectors = np.stack((corners-center, np.roll(corners,-1,axis=0)-center), axis=2)
    triangles, points, sectors = [], [], []
    for matrix in vectors:
        start = len(points)
        lookup = np.full((steps+1,steps+1), -1, dtype=int)
        for i in range(steps+1):
            for j in range(steps+1-i):
                lookup[i,j] = len(points)
                points.append(center + matrix @ [i/steps,j/steps])
        for i in range(steps):
            for j in range(steps-i):
                a,b,c = lookup[i,j], lookup[i+1,j], lookup[i,j+1]
                triangles.append((a,b,c))
                if i+j+1 < steps:
                    triangles.append((b,lookup[i+1,j+1],c))
        sectors.append((lookup,start,len(points),np.linalg.inv(matrix)))
    xy, indexes = np.unique(np.round(points,9),axis=0,return_inverse=True)
    surface = indexes[np.asarray(triangles)]
    z = elevation(xy)
    top = np.column_stack((xy,z))
    edges = np.concatenate((surface[:,[0,1]],surface[:,[1,2]],surface[:,[2,0]]))
    _, inverse, counts = np.unique(np.sort(edges,axis=1),axis=0,return_inverse=True,return_counts=True)
    rim_edges = edges[counts[inverse] == 1]
    rim, lower_edges = np.unique(rim_edges, return_inverse=True)
    a,b = rim_edges.T
    al,bl = (lower_edges.reshape(-1,2)+len(xy)).T
    vertices = np.vstack((top,np.column_stack((xy[rim],np.zeros(len(rim)))),[*center,0]))
    bottom = len(vertices)-1
    faces = np.vstack((surface,np.column_stack((al,bl,b)),np.column_stack((al,b,a)),np.column_stack((np.full_like(al,bottom),bl,al))))

    def sample(query):
        answer = elevation(query)
        remaining = np.ones(len(query),dtype=bool)
        for lookup,start,stop,inverse_matrix in sectors:
            values = z[indexes[start:stop]]
            uv = (query-center) @ inverse_matrix.T
            selected = remaining & (uv.min(axis=1)>=-1e-7) & (uv.sum(axis=1)<=1+1e-7)
            positive = np.maximum(0,uv[selected])
            u,v = (positive / np.maximum(1,positive.sum(axis=1,keepdims=True)) * steps*(1-1e-10)).T
            i,j = u.astype(int),v.astype(int)
            dx,dy = u-i,v-j
            upper = (dx+dy>1) & (i+j+1<steps)
            a = values[lookup[i,j]-start]
            b = values[lookup[i+1,j]-start]
            c = values[lookup[i,j+1]-start]
            h = a*(1-dx-dy)+b*dx+c*dy
            d = values[lookup[i[upper]+1,j[upper]+1]-start]
            h[upper] = d*(dx[upper]+dy[upper]-1)+b[upper]*(1-dy[upper])+c[upper]*(1-dx[upper])
            answer[selected]=h
            remaining[selected]=False
        return answer

    return (vertices,faces),sample
