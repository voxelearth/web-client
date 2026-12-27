import * as THREE from 'three';
import { blockShading } from './packed-voxel-renderer.js';

const vertexShader = `
in vec4 address;
in vec3 low;
in vec3 high;
flat out vec4 base;
flat out vec3 lower;
flat out vec3 upper;
void main() {
  base = address;
  lower = low;
  upper = high;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position + address.xyz, 1.);
}`;

const fragmentShader = `
precision highp int;
uniform highp usampler2D cells;
uniform vec3 eye;
uniform float nearDistance;
uniform mat4 clip;
uniform uint solid;
uniform bool blockTextured;
uniform sampler2D blockRects;
uniform sampler2D blockAtlas;
flat in vec4 base;
flat in vec3 lower;
flat in vec3 upper;
uniform mat4 rayMatrix;
out vec4 outputColor;

uint readWord(int p) { return texelFetch(cells, ivec2(p & 4095, p >> 12), 0).x; }
int rankBits(uint v) {
  v -= (v >> 1u) & 0x55555555u;
  v = (v & 0x33333333u) + ((v >> 2u) & 0x33333333u);
  return int((((v + (v >> 4u)) & 0x0f0f0f0fu) * 0x01010101u) >> 24u);
}
void main() {
  // Construct each ray through the exact sample center. Interpolating
  // box-face positions can magnify rasterizer edge rounding at high zoom.
  vec3 ray = (rayMatrix * vec4(gl_FragCoord.xy, -1., 1.)).xyz;
  vec3 ro = eye - base.xyz + nearDistance * ray;
  vec3 dir = normalize(ray);
  vec3 inv = mix(vec3(-1.), vec3(1.), step(vec3(0.), dir)) / max(abs(dir), vec3(1e-8));
  vec3 nearPlane = (mix(upper, lower, step(vec3(0.),dir)) - ro) * inv;
  float enter = max(0.,max(nearPlane.x,max(nearPlane.y,nearPlane.z)));
  vec3 start = clamp(ro + enter * dir, lower, upper);
  ivec3 stepDir = ivec3(sign(inv));
  ivec3 pos = clamp(ivec3(floor(start + .0001 * sign(inv))), ivec3(lower), ivec3(upper)-1);
  int axis = nearPlane.x >= nearPlane.y && nearPlane.x >= nearPlane.z ? 0 : nearPlane.y >= nearPlane.z ? 1 : 2;
  float t = 0.;
  int prev = -1, ptr = 0, region = 0;
  uint sampleColor = solid;
  bool hit = false;
  // Monotone traversal crosses at most 3*256 voxel boundaries.
  for (int k = 0; k < 768; k++) {
    int b = (pos.x >> 3) + ((pos.y >> 3) << 5) + ((pos.z >> 3) << 10);
    if (b != prev) {
      int box = (pos.x >> 6) + ((pos.y >> 6) << 2) + ((pos.z >> 6) << 4);
      region = int(readWord(int(base.w) + box));
      int offset = ((pos.x >> 3)&7) + (pos.y & 56) + ((pos.z & 56) << 3);
      ptr = region == 0 ? 0 : int(readWord(region-1+offset));
      prev = b;
    }
    if (ptr != 0) {
      int bit = (pos.x & 7) + ((pos.y & 7)<<3) + ((pos.z & 7)<<6);
      int w = bit >> 5;
      uint mask = readWord(ptr+w);
      uint flag = 1u << uint(bit & 31);
      if ((mask & flag) != 0u) {
        #ifdef PER_CELL
          sampleColor = readWord(int(readWord(ptr+16+w)) + rankBits(mask & (flag-1u)));
        #endif
        hit = true;
        break;
      }
    }
    int width = ptr != 0 ? 1 : region == 0 ? 64 : 8;
    ivec3 edge = (pos & ivec3(-width)) + max(stepDir,ivec3(0)) * width;
    vec3 times = (vec3(edge)-start)*inv;
    axis = times.x <= times.y && times.x <= times.z ? 0 : times.y <= times.z ? 1 : 2;
    t = times[axis];
    if (ptr == 0) pos = ivec3(floor(start + t * dir));
    pos[axis] = edge[axis] + min(stepDir[axis], 0);
    if (any(lessThan(pos,ivec3(lower))) || any(greaterThanEqual(pos,ivec3(upper)))) break;
  }
  if (!hit) discard;
  vec3 p = start + t*dir;
  vec4 projected = clip * vec4(base.xyz + p, 1.);
  gl_FragDepth = max(0., projected.z/projected.w*.5+.5);
  vec3 color = vec3(sampleColor & 255u, (sampleColor >> 8u) & 255u, (sampleColor >> 16u) & 255u)/255.;
  uint faceDirection = uint(axis*2 + (stepDir[axis]<0 ? 1 : 0));
  vec2 faceUV = axis == 0 ? p.yz : axis == 1 ? p.zx : p.xy;
  ${blockShading}
}`;

export function createBrickMesh(page, grid) {
  const { boxes, words, uniformColor } = page;
  const count = boxes.length / 10;
  const geometry = new THREE.BufferGeometry();
  const template = new THREE.BoxGeometry(1,1,1);
  const corners = template.attributes.position.array;
  const faces = template.index.array;
  const indices = new Uint32Array(count*36);
  const addr = new Float32Array(count*32);
  const pos = new Uint16Array(count*24), lo = new Uint16Array(count*24), hi = new Uint16Array(count*24);
  const bounds = new THREE.Box3(), point = new THREE.Vector3();
  for (let b = 0; b < count; b++) {
    const start = b*10;
    for (let j = 0; j < 36; j++) {
      const c = faces[j]*3;
      indices[b*36+j] = b*8 + (corners[c]>0 ? 1 : 0) + (corners[c+1]>0 ? 2 : 0) + (corners[c+2]>0 ? 4 : 0);
    }
    for (let j = 0; j < 8; j++) {
      const v = b*8+j;
      addr.set(boxes.subarray(start,start+4),v*4);
      for (let d = 0; d < 3; d++) {
        const i = v*3+d;
        lo[i] = boxes[start+4+d];
        hi[i] = boxes[start+7+d];
        pos[i] = j & (1<<d) ? hi[i] : lo[i];
      }
      if (j === 0 || j === 7) bounds.expandByPoint(point.set(
        boxes[start]+pos[v*3], boxes[start+1]+pos[v*3+1], boxes[start+2]+pos[v*3+2]));
    }
  }
  template.dispose();
  geometry.setIndex(new THREE.BufferAttribute(indices,1));
  for (const [name, array] of Object.entries({ position:pos, low:lo, high:hi, address:addr }))
    geometry.setAttribute(name, new THREE.BufferAttribute(array, name === 'address' ? 4 : 3));
  geometry.boundingBox = bounds;
  geometry.boundingSphere = bounds.getBoundingSphere(new THREE.Sphere());
  const cells = new THREE.DataTexture(words,4096,words.length/4096,THREE.RedIntegerFormat,THREE.UnsignedIntType);
  cells.needsUpdate = true;
  const eye = new THREE.Vector3(), clip = new THREE.Matrix4(), rayMatrix = new THREE.Matrix4();
  const viewport = new THREE.Vector4(), pixel = new THREE.Matrix4();
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide, glslVersion: THREE.GLSL3, vertexShader, fragmentShader, toneMapped: false,
    defines: uniformColor == null ? { PER_CELL: 1 } : {},
    uniforms: { nearDistance: { value: 0 }, rayMatrix: { value: rayMatrix }, cells: { value:cells }, eye:{ value:eye }, clip:{ value:clip }, solid:{ value:uniformColor ?? 0 },
      blockTextured:{ value:false }, blockRects:{ value:null }, blockAtlas:{ value:null } }
  });
  material.addEventListener('dispose', () => cells.dispose());
  const mesh = new THREE.Mesh(geometry,material);
  mesh.position.fromArray(grid.bbox.min);
  mesh.scale.setScalar(grid.unit.x);
  mesh.updateMatrix();
  mesh.matrixAutoUpdate = false;
  const inverse = new THREE.Matrix4();
  mesh.onBeforeRender = (renderer,scene,camera) => {
    material.uniforms.nearDistance.value = camera.near;
    renderer.getCurrentViewport(viewport);
    pixel.makeScale(2/viewport.z, 2/viewport.w, 1);
    pixel.setPosition(-1-2*viewport.x/viewport.z, -1-2*viewport.y/viewport.w, 0);
    eye.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(inverse.copy(mesh.matrixWorld).invert());
    rayMatrix.multiplyMatrices(inverse,camera.matrixWorld).setPosition(0,0,0)
      .multiply(camera.projectionMatrixInverse).multiply(pixel);
    clip.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse).multiply(mesh.matrixWorld);
  };
  return mesh;
}
