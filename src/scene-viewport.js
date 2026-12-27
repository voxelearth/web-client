import { Vector3, MathUtils } from 'three';

// Use the panel's laid-out bounds, including safe areas and the actual
// collapsed sheet height. Short landscape phones use a sidebar too.
export function sceneViewport(width, height, panel, collapsed, controls, attribution) {
  const sheet = panel && panel.width > width * .7;
  const left = panel?.height && !sheet && !collapsed ? Math.ceil(panel.right) : 0;
  const top = sheet ? Math.ceil(attribution?.bottom || 0) : 0;
  const bottom = sheet ? Math.floor(panel.top) : height;
  const right = controls?.width && controls.bottom > top ? Math.floor(controls.left) : width;
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

// Project the eight corners onto the opening camera's axes. Each corner
// must fit in both dimensions at its own depth, with a little orbit room.
const back = new Vector3(1, .4, 1).normalize();
const right = new Vector3(0, 1, 0).cross(back).normalize();
const up = back.clone().cross(right);

export function sceneFitDistance(box, fov, aspect) {
  const half = box.getSize(new Vector3()).multiplyScalar(.5);
  const slope = Math.tan(MathUtils.degToRad(fov / 2)) * .9;
  const corner = new Vector3();
  let distance = .1;
  for (let i = 0; i < 8; ++i) {
    corner.set(i & 1 ? half.x : -half.x, i & 2 ? half.y : -half.y, i & 4 ? half.z : -half.z);
    const span = Math.max(Math.abs(corner.dot(right)) / aspect, Math.abs(corner.dot(up)));
    distance = Math.max(distance, corner.dot(back) + Math.max(.02, span / slope));
  }
  return distance;
}

export function frameScene(box, camera, controls) {
  const distance = sceneFitDistance(box, camera.fov, camera.aspect);
  box.getCenter(controls.target);
  camera.position.copy(controls.target).addScaledVector(back, distance);
  controls.update();
}
