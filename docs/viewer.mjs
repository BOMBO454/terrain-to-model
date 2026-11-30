import { clamp, tileMesh } from './mesh.mjs';
import { layoutSize, tileOffset } from './layout.mjs';

const vertexShader = `#version 300 es
in vec3 position;
in float tint;
in vec3 terrainNormal;
in float tile;
uniform vec3 right;
uniform vec3 up;
uniform vec3 outwards;
uniform vec3 center;
uniform vec2 scale;
uniform vec2 pan;
uniform float depth;
uniform vec2 spreads[36];
uniform bool shadowPass;
uniform vec3 sunRight;
uniform vec3 sunUp;
uniform vec3 sunOut;
uniform float sunSpan;
out vec3 point;
out float material;
out vec3 smoothNormal;
out vec3 shadowCoord;
flat out int tileNumber;
void main() {
  tileNumber = int(tile+.5);
  point = position + vec3(spreads[tileNumber],0.0);
  material = tint;
  smoothNormal = terrainNormal;
  vec3 v = point - center;
  vec3 sunView = vec3(dot(v,sunRight),dot(v,sunUp),-dot(v,sunOut)) / sunSpan;
  shadowCoord = sunView*.5+.5;
  vec2 view = vec2(dot(v,right),dot(v,up))*scale + pan;
  gl_Position = shadowPass ? vec4(sunView,1.0) : vec4(view,-dot(v,outwards)/depth,1.0);
}`;

const fragmentShader = `#version 300 es
precision highp float;
precision highp int;
in vec3 point;
in float material;
in vec3 smoothNormal;
in vec3 shadowCoord;
flat in int tileNumber;
uniform bool layered;
uniform bool monochrome;
uniform bool shadowPass;
uniform bool showShadows;
uniform int selectedTile;
uniform sampler2D shadowMap;
uniform vec3 sunOut;
out vec4 color;
void main() {
  if(shadowPass){color=vec4(1.0);return;}
  vec3 normal = normalize(cross(dFdx(point), dFdy(point)));
  if (normal.z > 0.1 && length(smoothNormal) > 0.001) normal = normalize(smoothNormal);
  float diffuse = max(dot(normal, sunOut), 0.0);
  vec3 baseColor;
  if(layered) {
    if(material<.5) baseColor=vec3(.921,.918,.89);
    else if(material<1.5) baseColor=vec3(.872,.687,.469);
    else if(material<2.5) baseColor=vec3(.414,.477,.551);
    else if(material<3.5) baseColor=vec3(.613,.65,.69);
    else if(material<4.5) baseColor=vec3(.326,.532,.398);
    else baseColor=vec3(.31,.61,.73);
  } else {
    baseColor = mix(vec3(.80,.77,.67),vec3(.97,.92,.77),clamp(material,0.,1.));
  }
  if(monochrome)baseColor=vec3(.81,.825,.81);
  float shade=0.0;
  if(showShadows&&diffuse>.008&&all(greaterThan(shadowCoord,vec3(0.0)))&&all(lessThan(shadowCoord,vec3(1.0)))){
    vec2 cell=1.0/vec2(textureSize(shadowMap,0));
    float bias=max(.00024,.00075*(1.0-diffuse));
    for(int i=-1;i<=1;i++)for(int j=-1;j<=1;j++){
      float z=texture(shadowMap,shadowCoord.xy+vec2(i,j)*cell).r;
      shade+=shadowCoord.z-bias>z?1.0/9.0:0.0;
    }
  }
  float brightness=.63+.46*diffuse*(1.0-.7*shade)+.032*normal.z;
  vec3 rendered=baseColor*brightness;
  if(selectedTile>=0){
    if(tileNumber==selectedTile) rendered=mix(rendered,vec3(.19,.71,.62)*(.72+.33*diffuse),.39);
    else rendered=mix(rendered,vec3(.51,.56,.54),.29);
  }
  color=vec4(rendered,1.0);
}`;

function createProgram(gl) {
  const program = gl.createProgram();
  for (const [type, code] of [[gl.VERTEX_SHADER, vertexShader], [gl.FRAGMENT_SHADER, fragmentShader]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  return program;
}

function calculateTerrainNormals(positions, tints, faces) {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i], b = faces[i + 1], c = faces[i + 2];
    if (tints[a] > .2 || tints[b] > .2 || tints[c] > .2) continue;
    const p = a * 3, q = b * 3, r = c * 3;
    if (positions[p + 2] <= 0 || positions[q + 2] <= 0 || positions[r + 2] <= 0) continue;
    const ux = positions[q] - positions[p], uy = positions[q + 1] - positions[p + 1], uz = positions[q + 2] - positions[p + 2];
    const vx = positions[r] - positions[p], vy = positions[r + 1] - positions[p + 1], vz = positions[r + 2] - positions[p + 2];
    const nz = ux * vy - uy * vx;
    if (nz <= 0) continue;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz;
    normals[p] += nx; normals[p + 1] += ny; normals[p + 2] += nz;
    normals[q] += nx; normals[q + 1] += ny; normals[q + 2] += nz;
    normals[r] += nx; normals[r + 1] += ny; normals[r + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (!length) continue;
    normals[i] /= length; normals[i + 1] /= length; normals[i + 2] /= length;
  }
  return normals;
}

export function createViewer(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true });
  if (!gl) return null;
  const program = createProgram(gl);
  gl.useProgram(program);
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);
  const uniforms = Object.fromEntries(['right','up','outwards','center','scale','pan','depth','layered','spreads[0]','shadowPass','sunRight','sunUp','sunOut','sunSpan','monochrome','showShadows','selectedTile','shadowMap'].map(name => [name, gl.getUniformLocation(program, name)]));
  const positions = gl.createBuffer();
  const colors = gl.createBuffer();
  const terrainNormals = gl.createBuffer();
  const tiles = gl.createBuffer();
  const indices = gl.createBuffer();
  const positionAttrib = gl.getAttribLocation(program, 'position');
  const tintAttrib = gl.getAttribLocation(program, 'tint');
  const normalAttrib = gl.getAttribLocation(program, 'terrainNormal');
  const tileAttrib = gl.getAttribLocation(program,'tile');
  const shadowSize = 2048;
  const shadowTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D,shadowTexture);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.DEPTH_COMPONENT24,shadowSize,shadowSize,0,gl.DEPTH_COMPONENT,gl.UNSIGNED_INT,null);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
  const shadowBuffer=gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER,shadowBuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.TEXTURE_2D,shadowTexture,0);
  gl.drawBuffers([gl.NONE]);gl.readBuffer(gl.NONE);
  const shadowReady=gl.checkFramebufferStatus(gl.FRAMEBUFFER)===gl.FRAMEBUFFER_COMPLETE;
  gl.bindFramebuffer(gl.FRAMEBUFFER,null);
  const light=[-.48,-.63,1.12];
  const length=Math.hypot(...light),[lx,ly,lz]=light.map(value=>value/length),horizontal=Math.hypot(lx,ly);
  gl.uniform3f(uniforms.sunOut,lx,ly,lz);
  gl.uniform3f(uniforms.sunRight,-ly/horizontal,lx/horizontal,0);
  gl.uniform3f(uniforms.sunUp,-lx*lz/horizontal,-ly*lz/horizontal,horizontal);
  gl.uniform1i(uniforms.shadowMap,0);
  let center = [0, 0, 0];
  let radius = 1;
  let triangleCount = 0;
  let azimuth = -.84;
  let elevation = .90;
  let zoom = 1;
  let panX = 0, panY = 0;
  let panMode = false;
  let scheduled = false;
  let dragging;
  let shadowDirty=true;
  let displayedConfig;
  let modelHeight=0;
  let display={gap:2,mono:false,shadows:true,selected:-1};

  function applySpreads() {
    if(!displayedConfig)return;
    const config=displayedConfig;
    const [width,height]=layoutSize(config);
    const spreads=new Float32Array(72);
    const stepX=config.shape==='hex'?config.height:config.width;
    let left=0,east=0,south=0,north=0;
    for(let i=0;i<config.cols*config.rows;i++){
      const [x,y]=tileOffset(i,config);
      const dx=(x+config.width/2-width/2)*display.gap/stepX;
      const dy=(y+config.height/2-height/2)*display.gap/config.height;
      spreads[2*i]=dx;spreads[2*i+1]=dy;
      left=Math.min(left,dx);east=Math.max(east,dx);south=Math.min(south,dy);north=Math.max(north,dy);
    }
    gl.uniform2fv(uniforms['spreads[0]'],spreads);
    center=[(width+left+east)/2,(height+south+north)/2,modelHeight*.44];
    radius=Math.max(1,Math.hypot((width+east-left)/2,(height+north-south)/2,modelHeight*.56));
    shadowDirty=true;
  }

  function draw() {
    scheduled = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, canvas.clientWidth);
    const height = Math.max(1, canvas.clientHeight);
    const w = Math.round(width * dpr);
    const h = Math.round(height * dpr);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    gl.uniform3fv(uniforms.center,center);
    gl.uniform1f(uniforms.sunSpan,radius*1.12);
    if(triangleCount&&shadowReady&&display.shadows&&shadowDirty){
      gl.bindTexture(gl.TEXTURE_2D,null);
      gl.bindFramebuffer(gl.FRAMEBUFFER,shadowBuffer);
      gl.viewport(0,0,shadowSize,shadowSize);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.uniform1i(uniforms.shadowPass,1);
      gl.enable(gl.POLYGON_OFFSET_FILL);gl.polygonOffset(1,1);
      gl.drawElements(gl.TRIANGLES,triangleCount,gl.UNSIGNED_INT,0);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.bindFramebuffer(gl.FRAMEBUFFER,null);
      shadowDirty=false;
    }
    gl.uniform1i(uniforms.shadowPass,0);
    gl.uniform1i(uniforms.showShadows,shadowReady&&display.shadows?1:0);
    gl.uniform1i(uniforms.monochrome,display.mono?1:0);
    gl.uniform1i(uniforms.selectedTile,display.selected);
    gl.bindTexture(gl.TEXTURE_2D,shadowTexture);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!triangleCount) return;
    const a = Math.cos(azimuth), b = Math.sin(azimuth);
    const c = Math.cos(elevation), d = Math.sin(elevation);
    gl.uniform3f(uniforms.right, -b, a, 0);
    gl.uniform3f(uniforms.up, -a * d, -b * d, c);
    gl.uniform3f(uniforms.outwards, a * c, b * c, d);
    const span = Math.min(w, h) * zoom / (radius * 1.11);
    gl.uniform2f(uniforms.scale, span / w, span / h);
    gl.uniform2f(uniforms.pan, 2 * panX / width, -2 * panY / height);
    gl.uniform1f(uniforms.depth, radius * 1.5);
    gl.drawElements(gl.TRIANGLES, triangleCount, gl.UNSIGNED_INT, 0);
  }

  function queueDraw() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(draw);
  }

  function reset() {
    azimuth = -.84;
    elevation = .90;
    zoom = 1;
    panX = 0;
    panY = 0;
    queueDraw();
  }

  function setPanMode(enabled) {
    panMode = enabled;
    canvas.toggleAttribute('data-pan', enabled);
  }

  function zoomBy(multiplier) {
    zoom = clamp(zoom * multiplier, .55, 3.4);
    queueDraw();
  }

  function setDisplay(next) {
    const change=next.gap!==display.gap;
    display=next;
    if(change)applySpreads();
    queueDraw();
  }

  function show(atlas, zone, config, low) {
    const { cols, rows, width, height } = config;
    const components = [];
    let vertexCount = 0, count = 0, maxZ = 0;
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < cols; column++) {
        const mesh = tileMesh(atlas, zone, config, column, row, low, true);
        const index=row*cols+column;
        const [x,y]=tileOffset(index,config);
        for (let i = 0; i < mesh.vertices.length; i += 3) {
          mesh.vertices[i] += x;
          mesh.vertices[i + 1] += y;
          maxZ = Math.max(maxZ, mesh.vertices[i + 2]);
        }
        components.push({ ...mesh, offset: vertexCount, trianglesOffset: count,index });
        vertexCount += mesh.vertices.length / 3;
        count += mesh.triangles.length;
      }
    }
    const xyz = new Float32Array(vertexCount * 3);
    const tints = new Float32Array(vertexCount);
    const cells = new Uint32Array(count);
    const ids=new Float32Array(vertexCount);
    for (const m of components) {
      xyz.set(m.vertices, m.offset * 3);
      tints.set(m.tint, m.offset);
      ids.fill(m.index,m.offset,m.offset+m.tint.length);
      for (let i = 0; i < m.triangles.length; i++) cells[m.trianglesOffset + i] = m.triangles[i] + m.offset;
    }
    upload(xyz,tints,ids,cells,config,maxZ);
  }

  function upload(xyz,tints,ids,cells,config,maxZ,normals) {
    gl.uniform1i(uniforms.layered, normals ? 1 : 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, positions);
    gl.bufferData(gl.ARRAY_BUFFER, xyz, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(positionAttrib);
    gl.vertexAttribPointer(positionAttrib, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, colors);
    gl.bufferData(gl.ARRAY_BUFFER, tints, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(tintAttrib);
    gl.vertexAttribPointer(tintAttrib, 1, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER,tiles);
    gl.bufferData(gl.ARRAY_BUFFER,ids,gl.STATIC_DRAW);
    gl.enableVertexAttribArray(tileAttrib);
    gl.vertexAttribPointer(tileAttrib,1,gl.FLOAT,false,0,0);
    if (normals) {
      gl.bindBuffer(gl.ARRAY_BUFFER, terrainNormals);
      gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(normalAttrib);
      gl.vertexAttribPointer(normalAttrib, 3, gl.FLOAT, false, 0, 0);
    } else {
      gl.disableVertexAttribArray(normalAttrib);
      gl.vertexAttrib3f(normalAttrib, 0, 0, 0);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, cells, gl.STATIC_DRAW);
    triangleCount = cells.length;
    displayedConfig=config;
    modelHeight=maxZ;
    applySpreads();
    queueDraw();
  }

  function showPacket(buffer, config) {
    const header = new DataView(buffer);
    const points = header.getUint32(0, true), indexes = header.getUint32(4, true);
    if (buffer.byteLength !== 8 + (points * 5 + indexes) * 4) throw new Error('Повреждённые данные предпросмотра.');
    const xyz = new Float32Array(buffer, 8, points * 3);
    const tints = new Float32Array(buffer, 8 + points * 12, points);
    const ids=new Float32Array(buffer,8+points*16,points);
    const cells = new Uint32Array(buffer,8+points*20,indexes);
    let maxZ = 0;
    for (let i = 2; i < xyz.length; i += 3) maxZ = Math.max(maxZ, xyz[i]);
    upload(xyz,tints,ids,cells,config,maxZ,calculateTerrainNormals(xyz,tints,cells));
    return maxZ;
  }

  new ResizeObserver(queueDraw).observe(canvas);
  canvas.addEventListener('pointerdown', event => {
    if (!event.isPrimary || dragging || ![0, 1, 2].includes(event.button)) return;
    const pan = panMode || event.shiftKey || event.button !== 0;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(event.pointerId);
    dragging = { id: event.pointerId, x: event.clientX, y: event.clientY, pan };
    canvas.classList.toggle('is-panning', pan);
  });
  canvas.addEventListener('pointermove', event => {
    if (!dragging || event.pointerId !== dragging.id) return;
    const dx = event.clientX - dragging.x, dy = event.clientY - dragging.y;
    if (dragging.pan) {
      panX += dx;
      panY += dy;
    } else {
      azimuth -= dx * .008;
      elevation = clamp(elevation + dy * .007, .16, 1.54);
    }
    dragging.x = event.clientX;
    dragging.y = event.clientY;
    queueDraw();
  });
  function finishDrag(event) {
    if (event.pointerId !== dragging?.id) return;
    dragging = null;
    canvas.classList.remove('is-panning');
  }
  for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(end, finishDrag);
  canvas.addEventListener('contextmenu', event => { if (event.button === 2) event.preventDefault(); });
  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    zoomBy(Math.exp(-event.deltaY * .0013));
  }, { passive: false });
  const arrowSteps = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  canvas.addEventListener('keydown', event => {
    const step = arrowSteps[event.key];
    if (step) {
      const [dx, dy] = step;
      if (panMode || event.shiftKey) {
        panX += dx * 24;
        panY += dy * 24;
      } else {
        azimuth += dx * .12;
        elevation = clamp(elevation - dy * .12, .16, 1.54);
      }
    } else if (event.key === '+' || event.key === '-') {
      zoomBy(event.key === '+' ? 1.2 : 1 / 1.2);
    } else return;
    event.preventDefault();
    queueDraw();
  });
  return { show, showPacket, reset, zoomBy, setDisplay, setPanMode };
}
