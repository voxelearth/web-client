# Single Scene export and mobile performance

## Implementation

Single Scene uses packed greedy geometry for small scenes. At an effective
resolution of 1,500 or more, large 2.5D scan sections with at least 300,000
hits can use WebGL2 ray traversal on devices supporting 4096-wide textures.
The renderer groups 8³ occupancy masks into 64³ and 256³ regions, skips empty
space and tests individual occupied voxels. It draws region bounds, so
renderer triangle counts describe those bounds. The full voxel count and
export surface remain independent of the number of rendered triangles.
Single Scene samples the center of each pixel to avoid multisampling seams
between neighboring regions.

The retained grid stores a 32-bit index and packed color, normally eight
bytes per occupied voxel. Extremely large index ranges use 64-bit indices.
Replacing a preview preserves the old mesh until the new result is attached;
cancelled or stale builds cannot replace a newer result. Minecraft toggles reuse
the preview geometry and switch the shared shader lookup.

A dedicated export worker caches the voxel grid and block assignment across
formats. GLB exports build an export-only greedy surface with hidden faces
removed. Textured surfaces use repeating block textures and merge compatible
faces. Voxel exports write GLB batches directly. Oversized scenes download as a ZIP64
archive of GLB parts that share a coordinate system.
All four Minecraft formats run in the export worker. Block matching uses a
bundled color table, so these downloads need neither atlas request. Regenerate
the table with `node scripts/build-block-palette.mjs` after changing either
public vanilla atlas asset. Textured rendering still loads the PNG. Existing export
confirmation controls remain enforced.

### Large Minecraft exports

Block matching chooses a dense or sparse palette grid by storage cost. For
most terrain the extra storage is six bytes per occupied voxel, with no fixed
16 or 50 million cell limit. Structure NBT writes 16,384 blocks per batch.
Sponge and MCEdit schematics include air, so these formats take longer for
wide, thin captures. Their writers bucket occupied positions by output slab,
then stream at most 1,048,576 cells at a time through gzip. MCFunction emits
UTF-8 commands in batches of up to 1 MiB. Above 30 million grid entries, both MCFunction options produce a ZIP with
numbered files of up to four million entries each. Run them in order from
the same position. The completed file still needs browser storage.
Minecraft and import tools can impose smaller placement or command limits.

If a schematic exceeds 32,767 blocks on any axis or its NBT byte array would
exceed 2,147,483,647 bytes, the download is a ZIP of nonempty tiles. Each
tile has at most 512 blocks per side. Add the coordinates in its filename
to the original placement origin. For example, place `x512_y4_z0.schem`
512 blocks east and four blocks above that origin. The archive uses ZIP64.
Choose modern Sponge `.schem` to preserve newer blocks. Legacy `.schematic`
substitutes stone for blocks with no historical ID.

Run `node scripts/benchmark-export.mjs` to exercise all four formats on a
synthetic two-color grid of 895 × 96 × 895 cells with 1,453,800 occupied.
The benchmark times block matching separately and includes compression for
each binary writer. It excludes network, voxelization and disk download time.

### Tile loading

Tileset discovery traverses independent branches concurrently, with one bounded
network queue and duplicate suppression. Mobile capture uses three concurrent
requests and three GLB loads; desktop uses six requests and eight GLB loads.
The background map stops rendering while Single Scene is open. Closing the
viewer cancels its animation frame, removes listeners, terminates its workers
and disposes owned GPU resources; late loads are discarded.

## High-density scenes

The first build at an effective resolution of 1,300 or higher can show a
temporary 256–448 cell preview. Once ready, the viewer releases that preview
and keeps the selected density while orbiting or zooming. Rebuilds keep the
previous mesh visible until its replacement is ready. Exports use the same
full-resolution grid. At 1,500 or higher, the 2.5D scan can run in two to
four workers depending on browser memory and CPU hints. Each worker owns
whole chunks and samples one adjacent layer to avoid internal faces.

Set VOXEL_RADIUS to 3000 and VOXEL_DENSITY to 1024 for a 3 km USGS test.
Run `node scripts/test-brick-renderer.mjs` to compare the full-detail renderer
with colored cubes and independently traced rays. The location, viewport
and controls checks are in `scripts/test-scene-{location,viewport,progress}.mjs`.
Set VOXEL_GLB_ZIP to 1 to exercise compressed GLB downloads.
Set VOXEL_DENSITY to 512 or 1024 for the live and open-terrain tests. Set
VOXEL_BASE_URL to test an existing deployment. The open-terrain test routes
tile requests to the USGS fixture in the browser. Allow space for downloads
and temporary browser files. VOXEL_DOWNLOAD_DIR selects the download folder.

## Mobile behavior

The interface reuses [Three.js OrbitControls](https://threejs.org/docs/pages/OrbitControls.html)
for touch orbit/zoom/pan and [Leaflet](https://leafletjs.com/examples/mobile/)
for map selection. No additional UI framework is needed. Coarse-pointer devices
use a capped render pixel ratio of one, fewer CPU voxel workers, and a 48 MiB
target for additional cached LOD payloads. Active meshes remain protected.
Single Scene controls become a collapsible, scrollable bottom sheet with safe
area spacing, 44-pixel controls and 16-pixel text inputs. Portrait, landscape
and narrow 320-pixel layouts are covered. Browser page zoom is enabled.

## Measurements and validation

Measured September 5, 2026. Browser mobile profiles are desktop emulation, not
physical iOS/Android performance measurements.

| Check | Result |
| --- | --- |
| Structure NBT, 262,144 occupied blocks, median of three desktop Node trials | 395.16 ms legacy → 104.31 ms direct writer, 3.79× faster |
| Structure NBT, 1,000,000 occupied blocks, desktop Node | 376.27 ms including gzip; 2,137,919 output bytes |
| Synthetic mobile Single Scene initial preview | 3,048 voxels; 24,384-byte sparse grid; one draw call, 24 triangles |
| Rotated synthetic colored/textured GLB | 564 triangles each; 22,700 / 27,948 bytes |
| Live Paris capture, mobile profile, 50 m radius, SSE 64, density 16 | Four GLBs and 14 JSON responses; preview present at the 5.08-second sample |
| Same live capture voxelization | 406 voxels; 17 ms worker compute; 95.4 ms total client voxelization; one draw call |

The live capture is deliberately small and tests integration, not million-voxel
mobile throughput. Its loading time includes discovery, network transfer and
decode. The NBT benchmark measures serialization, not scene voxelization or GLB
export. Do not extrapolate these measurements into a universal mobile frame rate.

Chrome and WebKit mobile-emulation tests load an owned synthetic GLB through the
real client, rebuild after rapid rotation changes, export and reload colored and
textured GLBs, and compare textured rendering from six directions. Differences
from Float32 edge placement stay below 0.1% of pixels per view. Tests also cover
all four Minecraft formats, the confirmed GLB download, viewport containment,
control collapse, Chrome touch rotation and viewer teardown. Live Earth preview
testing does not export Earth data. Map LOD regression tests retain source
coverage until voxel replacements are ready.

```sh
npm run test:export
npm run test:mesher
npm run test:lod
npm run test:textures
npm run test:single-scene
# Run the browser suite with VOXEL_BROWSER=webkit for the WebKit profile.
node scripts/test-single-scene-live.mjs
npm run test:map-lod
node --expose-gc scripts/benchmark-export.mjs
npm run build
```

Reports and screenshots are written under `output/playwright/`, including
`single-scene-chrome.json`, `single-scene-webkit.json`,
`single-scene-live-mobile.json` and `export-benchmark.json`.
Set `VOXEL_BASE_URL=https://beta.voxelearth.org` when running
`test-single-scene-live.mjs` or `test-earth-coverage-browser.mjs` to test the
deployed production client instead of starting a local development server.

## Session and mobile regression fixes

The default 500 m capture reproduced HTTP 400 when Single Scene appended the
map's loading session to its root request. Captures now refresh the root without
that identifier, retain sessions from each child URL, and restart discovery once
if a tileset returns HTTP 400. Failed requests are reported as errors instead of
an empty location. This follows the root/child URL distinction in
[Google's renderer documentation](https://developers.google.com/maps/documentation/tile/create-renderer).

Single Scene has its own Options button because the mobile footer is hidden.
Zoom, tilt and compass controls now act on the visible viewer. Browser regression
tests tap the Options and texture controls and verify actual camera movement.
The live capture test uses a 520 m radius, SSE 20 and density 256,
captures twice, and rejects HTTP failures even if an automatic retry succeeds.
Run `node scripts/test-single-scene-session.mjs` for isolated session regression
checks, and set `VOXEL_BROWSER=webkit` for the WebKit live capture profile.

## High-density previews

The rasterizer stores sparse hits in independently growing hash pages. It
writes linear color bytes and cell coordinates directly into the export
grid. The mesher uses bit masks for face visibility and splits large
draws into bounded batches. Single Scene schedules a frame after camera,
material, scene or viewport changes and stops drawing when idle.

## Browser regression checks

Run `npm run test:live` for the Paris preview. Set `VOXEL_CAPTURES=1` for a
single capture. This preview test does not export Google tiles. The separate
`npm run test:open-terrain` fetches live USGS 3DEP elevation data, builds
georeferenced GLB tiles for Twin Peaks, San Francisco, and checks the rendered
image and all seven download paths using the production bundle. Both tests
use the same radius, SSE and density. They require network access.


Run `npm run test:large-exports` to encode all six voxel export variants
on 2,784,520 procedural samples in a 1200 × 96 × 1200 grid. It checks file
signatures, progress, cancellation, retry and retained preview buffers.
`npm run test:single-scene` also reloads GLBs, checks six views of a rotated
model and saves a download. `npm run test:progress` checks the responsive UI.

## Remaining limits

Large Minecraft exports crop the worker’s private indices in place and
retain only the matched blocks. Changing palette or exporting raw colors
refreshes the worker from the untouched preview. Browser storage, memory,
and downstream import limits still apply. Voxel GLB downloads automatically switch to compressed ZIP64 parts when
the vertex data exceeds 1,152 MiB, or 64 MiB for grids over 40 million samples.
Load all parts at their stored transforms. Original imagery uses Three.js on the main thread and batches visible
tiles at an estimated 512 MiB of decoded data. One unusually large source
tile can exceed browser memory. Split GLBs share the same coordinate system.
Physical phone performance will vary with the scene and available memory.
