import './scene-location.css';

function valid(lat, lon) {
  return Number.isFinite(lat) && Math.abs(lat) <= 90 && Number.isFinite(lon) && Math.abs(lon) <= 180;
}

// Both location inputs use the same providers. Reserve address lookup for
// submitted searches, never autocomplete or a pasted coordinate pair.
export async function findPlaces(query, submitted, signal) {
  const name = encodeURIComponent(query);
  try {
    const response = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${name}&count=6&language=en&format=json`, { signal });
    if (response.ok) {
      const { results = [] } = await response.json();
      const items = results.map(f => ({
        name: f.name, addr: [f.admin1, f.country].filter(Boolean).join(', '), lat: f.latitude, lon: f.longitude
      })).filter(p => valid(p.lat, p.lon));
      if (items.length) return items;
    }
  } catch { /* Fall through to submitted address lookup. */ }
  if (!submitted || signal?.aborted) return [];
  const response = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${name}&limit=6&addressdetails=1`, { signal });
  if (!response.ok) throw new Error('Location search unavailable');
  return (await response.json()).map(f => ({
    name: f.display_name.split(',')[0], addr: f.display_name, lat: parseFloat(f.lat), lon: parseFloat(f.lon)
  })).filter(p => valid(p.lat, p.lon));
}

export function wireSceneLocation(select) {
  const wrap = document.querySelector('#scene-location');
  const input = wrap.querySelector('#single-scene-coords');
  const button = wrap.querySelector('#scene-location-search');
  const list = wrap.querySelector('#scene-location-results');
  const status = document.querySelector('#scene-location-status');
  let request, timer, active = -1;
  const close = () => {
    clearTimeout(timer);
    request?.abort();
    request = null;
    active = -1;
    input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', 'false');
    list.hidden = true;
    list.replaceChildren();
  };
  const sync = (lat, lon) => {
    close();
    status.textContent = '';
    input.value = `${lat.toFixed(6)},${lon.toFixed(6)}`;
  };
  const commit = ({ lat, lon, name, addr }) => {
    select([lat, lon]);
    status.textContent = name ? [name, addr !== name && !addr?.startsWith(name + ',') ? addr : ''].filter(Boolean).join(', ') : '';
    return [lat, lon];
  };
  const show = items => {
    for (const [i, item] of items.entries()) {
      const option = document.createElement('div');
      option.id = 'scene-place-' + i;
      option.setAttribute('role', 'option');
      option.textContent = [item.name, item.addr].filter(Boolean).join(' · ');
      option.addEventListener('click', () => commit(item));
      list.append(option);
    }
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  };
  const resolve = async (submit = true) => {
    close();
    const value = input.value.trim();
    status.textContent = '';
    const pair = value.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(?:\s*,\s*|\s+)([+-]?(?:\d+\.?\d*|\.\d+))$/);
    if (pair && valid(+pair[1], +pair[2])) {
      if (submit) return commit({ lat: +pair[1], lon: +pair[2] });
      return;
    }
    if (!value || /^[\d\s.,+\-]+$/.test(value)) {
      if (submit) status.textContent = 'Enter a place or valid latitude and longitude.';
      return;
    }
    if (!submit && value.length < 3) return;
    const current = request = new AbortController();
    const timeout = setTimeout(() => current.abort(), 10000);
    if (submit) status.textContent = 'Finding location…';
    try {
      const items = await findPlaces(value, submit, current.signal);
      if (request !== current) return;
      if (current.signal.aborted) throw new Error('Timed out');
      if (!items.length) {
        if (submit) status.textContent = 'No places found. Try a different name or coordinates.';
      } else if (submit) return commit(items[0]);
      else show(items);
    } catch {
      if (request === current && submit) status.textContent = 'Search unavailable. Try coordinates or select on the map.';
    } finally {
      clearTimeout(timeout);
      if (request === current) request = null;
    }
  };
  input.addEventListener('input', () => {
    close();
    status.textContent = '';
    timer = setTimeout(() => resolve(false), 300);
  });
  input.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (active >= 0) list.children[active].click();
      else resolve();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
      status.textContent = '';
    } else if (!list.hidden && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      const n = list.children.length;
      list.children[active]?.removeAttribute('aria-selected');
      active = e.key === 'ArrowDown' ? (active + 1) % n : (active <= 0 ? n - 1 : active - 1);
      const option = list.children[active];
      option.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    }
  });
  button.addEventListener('click', () => resolve());
  document.addEventListener('pointerdown', e => {
    if (!wrap.contains(e.target) && !list.hidden) close();
  });
  return { sync, resolve, close };
}
