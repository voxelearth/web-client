import * as THREE from 'three';

const vertexShader = `
#ifdef QUAD_TABLE
uniform highp usampler2D quadTable;
#else
in uvec2 packedQuad;
#ifdef BATCHED_CHUNKS
in uint packedChunk;
#endif
#endif
flat out uint facePayload;
flat out uint faceTextured;
flat out uvec2 faceSize;
flat out uint faceDirection;
out vec2 faceUV;
void main() {
#ifdef QUAD_TABLE
  int quad = gl_VertexID / 6;
  uvec4 record = texelFetch(quadTable, ivec2(quad & 255, quad >> 8), 0);
  uvec2 packedQuad = record.xy;
  uint packedChunk = record.z;
  int vertex = gl_VertexID % 6;
  vec2 corner = vec2(vertex == 1 || vertex == 2 || vertex == 4 ? 1.0 : 0.0,
                     vertex == 2 || vertex >= 4 ? 1.0 : 0.0);
#else
  vec2 corner = position.xy;
#endif
  uint bits = packedQuad.x;
  vec3 p = vec3(float(bits & 63u), float((bits >> 6u) & 63u), float((bits >> 12u) & 63u));
  faceSize = uvec2(((bits >> 18u) & 31u) + 1u, ((bits >> 23u) & 31u) + 1u);
  uint direction = (bits >> 28u) & 7u;
  faceDirection = direction;
  int d = int(direction >> 1u), u = (d + 1) % 3, v = (d + 2) % 3;
  // Flip the base quad in U for negative faces to preserve outward winding.
  if ((direction & 1u) == 0u) corner.x = 1.0 - corner.x;
  faceUV = corner * vec2(faceSize);
  p[u] += faceUV.x; p[v] += faceUV.y;
#ifdef BATCHED_CHUNKS
  p += vec3(float(packedChunk & 1023u), float((packedChunk >> 10u) & 1023u), float((packedChunk >> 20u) & 1023u)) * 32.0;
#endif
  facePayload = packedQuad.y;
  faceTextured = bits >> 31u;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}`;

// Full-detail ray hits and conventional quads use identical block mapping.
export const blockShading = `  if (blockTextured) {
    vec3 srgb = mix(color * 12.92, 1.055 * pow(max(color, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, greaterThan(color, vec3(0.0031308)));
    uvec3 bin = uvec3(clamp(floor(srgb * vec3(32.0, 64.0, 32.0)), vec3(0.0), vec3(31.0, 63.0, 31.0)));
    uint key = bin.x + 32u * (bin.y + 64u * bin.z);
    vec4 rect = texelFetch(blockRects, ivec2(int(key & 255u), int(key >> 8u)), 0);
    uint axis = faceDirection >> 1u;
    float sign = (faceDirection & 1u) != 0u ? 1.0 : -1.0;
    vec2 uv = axis == 0u ? vec2(sign * faceUV.y, faceUV.x)
      : axis == 1u ? vec2(faceUV.y, sign * faceUV.x) : vec2(sign * faceUV.x, faceUV.y);
    // Resolve the nearest texel before adding the atlas offset. Using a
    // normalized coordinate at atlas scale loses precision on some GPUs.
    vec2 size = vec2(textureSize(blockAtlas, 0));
    ivec2 pixel = ivec2(floor(fract(uv) * round(rect.zw * size)));
    color = texelFetch(blockAtlas, ivec2(round(rect.xy * size)) + pixel, 0).rgb;
  }
  outputColor = linearToOutputTexel(vec4(color, 1.0));
`;

const fragmentShader = `
precision highp int;
uniform sampler2D voxelColors;
uniform bool blockTextured;
uniform sampler2D blockRects;
uniform sampler2D blockAtlas;
flat in uint facePayload;
flat in uint faceTextured;
flat in uvec2 faceSize;
flat in uint faceDirection;
in vec2 faceUV;
out vec4 outputColor;
void main() {
  vec3 color;
  if (faceTextured != 0u) {
    uvec2 cell = uvec2(clamp(floor(faceUV), vec2(0.0), vec2(faceSize) - vec2(1.0)));
    uint texel = facePayload + cell.x + cell.y * faceSize.x;
    uint width = uint(textureSize(voxelColors, 0).x);
    color = texelFetch(voxelColors, ivec2(int(texel % width), int(texel / width)), 0).rgb;
  } else {
    color = vec3(float(facePayload & 255u), float((facePayload >> 8u) & 255u), float((facePayload >> 16u) & 255u)) / 255.0;
  }
  ${blockShading}
}`;

export function createPackedVoxelMesh(chunk) {
  const geometry = new THREE.InstancedBufferGeometry();
  // Small per-mesh base buffers have independent disposal ownership.
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], 3));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  const descriptor = new THREE.InstancedBufferAttribute(chunk.quads, 2);
  descriptor.gpuType = THREE.IntType;
  geometry.setAttribute('packedQuad', descriptor);
  if (chunk.chunkOffsets) {
    const offsets = new THREE.InstancedBufferAttribute(chunk.chunkOffsets, 1);
    offsets.gpuType = THREE.IntType; geometry.setAttribute('packedChunk', offsets);
  }
  geometry.instanceCount = chunk.quadCount;
  const dimensions = new THREE.Vector3(...chunk.dimensions);
  geometry.boundingBox = new THREE.Box3(new THREE.Vector3(), dimensions);
  geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());

  const texture = chunk.atlas ? new THREE.DataTexture(chunk.atlas, chunk.atlasWidth, chunk.atlasHeight, THREE.RGBAFormat) : null;
  if (texture) {
    texture.colorSpace = THREE.NoColorSpace;
    texture.minFilter = texture.magFilter = THREE.NearestFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
  }
  const material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader, fragmentShader,
    defines: chunk.chunkOffsets ? { BATCHED_CHUNKS: 1 } : {},
    uniforms: { voxelColors: { value: texture }, blockTextured: { value: false }, blockRects: { value: null }, blockAtlas: { value: null } }, toneMapped: false,
  });
  // Texture is private to this chunk; all existing tile cleanup paths dispose materials.
  material.addEventListener('dispose', () => texture?.dispose());
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.fromArray(chunk.bounds.min);
  mesh.scale.setScalar(chunk.voxelSize);
  mesh.updateMatrix();
  mesh.matrixAutoUpdate = false;
  mesh.userData.renderMode = 'packed-surface';
  mesh.userData.chunkBounds = { min: new THREE.Vector3(...chunk.bounds.min), max: new THREE.Vector3(...chunk.bounds.max) };
  return mesh;
}

// Drawing tens of thousands of four-vertex instances has high per-instance
// overhead on some WebGL drivers. For the small, frequently redrawn overview,
// index the same corners in one continuous vertex stream per batch. Preserve
// packed payloads, shaders and atlas lookups exactly. Cap extra buffers at
// 16 MiB per overview; the full-resolution mesh always stays instanced.
export function indexPackedOverview(root) {
  let budget = 16 * 1024 * 1024;
  for (const mesh of root.children) {
    const source = mesh.geometry;
    if (!source?.isInstancedBufferGeometry) continue;
    const descriptors = source.getAttribute('packedQuad')?.array;
    const offsets = source.getAttribute('packedChunk')?.array;
    const count = source.instanceCount;
    if (!descriptors || count < 256 || count * 84 > budget) continue;
    budget -= count * 84;
    const corners = new Uint8Array(count * 12);
    corners.set(source.getAttribute('position').array);
    for (let n = 12; n < corners.length; n *= 2) corners.copyWithin(n, 0, n);
    const packed = new Uint32Array(count * 8);
    const chunks = offsets ? new Uint32Array(count * 4) : null;
    const indices = count < 16384 ? new Uint16Array(count * 6) : new Uint32Array(count * 6);
    for (let q = 0; q < count; q++) {
      const i = q * 6, v = q * 4;
      indices[i] = indices[i + 3] = v;
      indices[i + 1] = v + 1;
      indices[i + 2] = indices[i + 4] = v + 2;
      indices[i + 5] = v + 3;
      for (let j = v; j < v + 4; j++) {
        packed[2*j] = descriptors[2*q];
        packed[2*j + 1] = descriptors[2*q + 1];
        if (chunks) chunks[j] = offsets[q];
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.boundingBox = source.boundingBox;
    geometry.boundingSphere = source.boundingSphere;
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.setAttribute('position', new THREE.BufferAttribute(corners, 3));
    geometry.setAttribute('packedQuad', new THREE.BufferAttribute(packed, 2));
    geometry.attributes.packedQuad.gpuType = THREE.IntType;
    if (chunks) {
      geometry.setAttribute('packedChunk', new THREE.BufferAttribute(chunks, 1));
      geometry.attributes.packedChunk.gpuType = THREE.IntType;
    }
    mesh.geometry = geometry;
    source.dispose();
  }
}

// Large completed scenes can have millions of tiny instances. Draw a
// continuous triangle stream from the packed records instead, preserving
// chunk bounds, winding, texture payloads and the exact number of faces.
export function batchFullDetail(root) {
  for (const mesh of root.children) {
    const source = mesh.geometry;
    const count = source?.instanceCount;
    if (!source?.isInstancedBufferGeometry || !(count >= 1024 && count <= 262144)) continue;
    const quads = source.getAttribute('packedQuad')?.array;
    if (!quads) continue;
    const offsets = source.getAttribute('packedChunk')?.array;
    const height = Math.ceil(count / 256);
    const data = new Uint32Array(256 * height * 4);
    for (let i = 0; i < count; ++i) {
      data[4*i] = quads[2*i];
      data[4*i+1] = quads[2*i+1];
      if (offsets) data[4*i+2] = offsets[i];
    }
    const table = new THREE.DataTexture(data, 256, height, THREE.RGBAIntegerFormat, THREE.UnsignedIntType);
    table.needsUpdate = true;
    const geometry = new THREE.BufferGeometry();
    geometry.boundingBox = source.boundingBox;
    geometry.boundingSphere = source.boundingSphere;
    geometry.setDrawRange(0, count * 6);
    mesh.material.defines.QUAD_TABLE = 1;
    mesh.material.uniforms.quadTable = { value: table };
    mesh.material.addEventListener('dispose', () => table.dispose());
    mesh.geometry = geometry;
    source.dispose();
  }
}

export function setPackedVoxelTextures(root, resources, enabled) {
  const active = !!(enabled && resources);
  root.traverse(node => {
    const uniforms = node.material?.uniforms;
    if (!uniforms?.blockTextured) return;
    uniforms.blockTextured.value = active;
    uniforms.blockRects.value = resources?.lookup ?? null;
    uniforms.blockAtlas.value = resources?.atlas ?? null;
  });
  root.userData.__mcApplied = active;
}
