import assert from 'node:assert/strict';
import { Box3, PerspectiveCamera, Vector3 } from 'three';
import { frameScene, sceneFitDistance, sceneViewport } from '../src/scene-viewport.js';

const sidebar = { width: 344, height: 664, right: 360, top: 88 };
const sheet = { width: 374, height: 490, right: 382, top: 346 };
const zoom = { left: 320, width: 62, bottom: 220 };
const hint = { bottom: 90 };
const views = [
  sceneViewport(1366, 768, sidebar, false, { ...zoom, left: 1300 }, hint),
  sceneViewport(1366, 768, sidebar, true, { ...zoom, left: 1300 }, hint),
  sceneViewport(390, 844, sheet, false, zoom, hint),
  sceneViewport(390, 844, { ...sheet, top: 730, height: 106 }, true, zoom, hint),
  sceneViewport(844, 390, { ...sidebar, width: 360, right: 368 }, false, { ...zoom, left: 774 }, hint),
];
assert.deepEqual(views.map(v => [v.left, v.top, v.width, v.height]), [
  [360, 0, 940, 768], [0, 0, 1300, 768], [0, 90, 320, 256],
  [0, 90, 320, 640], [368, 0, 406, 390],
]);

const box = new Box3(new Vector3(-.4, -.04, -.2), new Vector3(.35, .09, .5));
const camera = new PerspectiveCamera(75, 1, .01, 100);
const controls = { target: new Vector3(), update() {
  camera.lookAt(this.target);
  camera.updateMatrixWorld();
} };
for (const { width, height } of views) {
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  frameScene(box, camera, controls);
  assert.ok(box.getCenter(new Vector3()).project(camera).setZ(0).length() < 1e-8);
  assert.ok(Math.abs(camera.position.distanceTo(controls.target) -
    sceneFitDistance(box, camera.fov, camera.aspect)) < 1e-8);
  for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y])
    for (const z of [box.min.z, box.max.z]) {
      const p = new Vector3(x,y,z).project(camera);
      assert.ok(Math.max(Math.abs(p.x), Math.abs(p.y)) <= .900001 && Math.abs(p.z) < 1);
    }
}
console.log('Single Scene viewport and camera fit passed for desktop, portrait, landscape and collapsed controls.');
