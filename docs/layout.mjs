export function layoutSize({cols,rows,width,height,shape}) {
  if(shape==='hex') return [(1+.75*(cols-1))*width,(rows+(cols>1?.5:0))*height];
  return [cols*width,rows*height];
}

export function tileOffset(index,{cols,rows,width,height,shape}) {
  const column=index%cols, south=rows-1-Math.floor(index/cols);
  if(shape==='hex') return [column*.75*width,(south+.5*(column%2))*height];
  return [column*width,south*height];
}

export function tileVertices(index,config) {
  const [x,y]=tileOffset(index,config);
  const w=config.width,h=config.height;
  const vertices=config.shape==='hex'?[[w/4,0],[3*w/4,0],[w,h/2],[3*w/4,h],[w/4,h],[0,h/2]]:[[0,0],[w,0],[w,h],[0,h]];
  return vertices.map(([u,v])=>[x+u,y+v]);
}

export function rotateOffset(x, y, degrees = 0) {
  const angle = degrees * Math.PI / 180;
  const c = Math.cos(angle), s = Math.sin(angle);
  return [c*x + s*y, -s*x + c*y];
}

export function areaCorners({ w, h, angle }) {
  return [[-w/2,-h/2],[w/2,-h/2],[w/2,h/2],[-w/2,h/2]]
    .map(([x,y]) => rotateOffset(x,y,angle));
}

export function areaExtent(area) {
  const corners = areaCorners(area);
  return [0,1].map(axis => 2*Math.max(...corners.map(point => Math.abs(point[axis]))));
}
