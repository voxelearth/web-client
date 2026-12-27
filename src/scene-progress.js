let pendingFrame = 0;
let latest;
let voxels = '';
let tiles = '';

export function resetSceneProgress() {
  cancelAnimationFrame(pendingFrame);
  pendingFrame = 0;
  latest = null;
  voxels = tiles = '';
  document.querySelector('#scene-progress').hidden = true;
  document.querySelector('#scene-stats').textContent = '';
}

// Coalesce worker and tile messages. Only the latest state needs painting per frame.
export function reportSceneProgress(message, fraction) {
  let text = String(message).replace(/^(?:✅|❌|\?+)\s*/, '');
  let state = 'busy';
  const download = /^Fetched glTF (\d+)\/(\d+)/.exec(text);
  const loaded = /^Loaded (\d+) of (\d+) tiles/.exec(text);
  const ready = /^Voxels ready \(([\d,]+)\)/.exec(text);
  if (/^Fetching tiles/.test(text)) {
    tiles = voxels = '';
  } else if (download) {
    fraction = Number(download[1]) / Number(download[2]);
    text = `Loading tiles · ${download[1]} of ${download[2]}`;
  } else if (/^Normalizing/.test(text)) {
    text = 'Aligning terrain';
  } else if (loaded) {
    tiles = loaded[1] === loaded[2] ? `${loaded[1]} tiles` : `${loaded[1]} of ${loaded[2]} tiles`;
    // Fetch completion can follow a failed voxelization. Preserve the reason.
    if (latest?.state === 'error') {
      state = 'error';
      text = latest.text;
    } else {
      state = 'done';
      text = voxels ? 'Voxels ready' : 'Tiles ready';
    }
  } else if (ready) {
    voxels = Number(ready[1].replaceAll(',', '')).toLocaleString() + ' voxels';
    state = 'done';
    text = 'Voxels ready';
  } else if (/^(Exported|GLB exported|Voxels ready|Export cancel)/i.test(text)) {
    state = 'done';
  } else if (/^(Error|No |Invalid |Confirm |Export failed|Voxelization error|Voxelizer returned)/i.test(text) || String(message).startsWith('❌')) {
    state = 'error';
  }
  latest = { text, fraction, state };
  if (!pendingFrame) pendingFrame = requestAnimationFrame(paint);
}

function paint() {
  pendingFrame = 0;
  const { text, fraction, state } = latest;
  const panel = document.querySelector('#scene-progress');
  panel.hidden = false;
  panel.dataset.state = state;
  const bar = panel.querySelector('progress');
  const measured = state === 'busy' && Number.isFinite(fraction);
  bar.hidden = state !== 'busy';
  if (measured) bar.value = Math.max(0, Math.min(1, fraction));
  else bar.removeAttribute('value');
  panel.querySelector('#scene-percent').textContent = measured ? Math.round(bar.value * 100) + '%' : '';
  panel.querySelector('#single-scene-log').textContent = text;
  document.querySelector('#scene-stats').textContent = [tiles, voxels].filter(Boolean).join(' · ');
}
