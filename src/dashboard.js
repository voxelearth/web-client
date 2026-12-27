import {
  createElement, SlidersHorizontal, X, Pencil, KeyRound, ArrowLeft, Check,
  ArrowUp, Earth, ChevronDown, Mountain, Boxes, Orbit, Navigation2, Plus,
  Minus, ChevronUp, MapPin, Download, Info, Scale, Video,
} from 'lucide';

const icons = {
  tune: SlidersHorizontal, close: X, edit: Pencil, key: KeyRound, arrow_back: ArrowLeft,
  check: Check, arrow_upward: ArrowUp, public: Earth, expand_more: ChevronDown,
  landscape: Mountain, boxes: Boxes, 360: Orbit, north: Navigation2, add: Plus,
  remove: Minus, keyboard_arrow_up: ChevronUp, keyboard_arrow_down: ChevronDown,
  pin: MapPin, download: Download, info: Info, gavel: Scale, videocam: Video,
};
const $ = selector => document.querySelector(selector);
for (const el of document.querySelectorAll('[data-icon]')) {
  el.append(createElement(icons[el.dataset.icon]));
}

// The viewer switches between orbit and free camera by setting the icon name.
const cameraIcon = $('#camera-mode-btn span');
new MutationObserver(() => {
  const name = cameraIcon.textContent;
  if (icons[name]) cameraIcon.replaceChildren(createElement(icons[name]));
}).observe(cameraIcon, { childList: true });

$('#open-scene').addEventListener('click', () => $('[data-model="single-scene"]').click());
for (const button of document.querySelectorAll('#scene-nav button')) {
  button.addEventListener('click', () => {
    const target = document.getElementById(button.dataset.section);
    target.scrollIntoView({ block: 'start' });
  });
}
for (const item of document.querySelectorAll('[role=button]')) {
  item.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    item.click();
  });
}
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  for (const id of ['menu-close', 'voxel-methods-close']) $('#' + id).click();
  if (!$('#model-picker-menu').classList.contains('hidden')) $('#model-picker-btn').click();
});
const format = $('#single-scene-export-format');
function updateFormatHelp() {
  $('#format-help').textContent = {
    nbt: 'For Java Edition structure blocks.',
    schem: 'Sponge v2 schematic for WorldEdit.',
    schematic: 'Legacy block IDs for MCEdit.',
    mcfunction: 'Places blocks relative to the command position. Very large files automatically download as a ZIP.',
    'mcfunction-zip': 'Extract before use. Run numbered parts in order from the same position.',
  }[format.value] || '';
}
format.addEventListener('change', updateFormatHelp);
updateFormatHelp();
