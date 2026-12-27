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
const fields = $('#scene-fields');
const sections = [...document.querySelectorAll('#scene-nav button')].map(button => ({
  button, target: document.getElementById(button.dataset.section),
}));
function markSection(current) {
  for (const { button } of sections) {
    if (button === current) button.setAttribute('aria-current', 'location');
    else button.removeAttribute('aria-current');
  }
}
let selectedOffset;
for (const { button, target } of sections) {
  button.setAttribute('aria-controls', target.id);
  button.addEventListener('click', () => {
    fields.scrollTop += target.getBoundingClientRect().top - fields.getBoundingClientRect().top;
    // In a tall window multiple headings can share the bottom scroll limit.
    selectedOffset = fields.scrollTop;
    markSection(button);
  });
}
function trackSection() {
  if (!fields.clientHeight || fields.scrollTop === selectedOffset) return;
  selectedOffset = undefined;
  const atEnd = fields.scrollTop > 0 && fields.scrollTop + fields.clientHeight >= fields.scrollHeight - 1;
  const line = fields.getBoundingClientRect().top + Math.min(80, fields.clientHeight / 4);
  const current = atEnd ? sections.at(-1) : sections.findLast(({ target }) => target.getBoundingClientRect().top <= line);
  markSection((current || sections[0]).button);
}
fields.addEventListener('scroll', trackSection, { passive: true });
new ResizeObserver(trackSection).observe(fields);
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
