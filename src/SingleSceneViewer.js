import * as THREE from 'three';
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader }   from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader }  from 'three/examples/jsm/loaders/DRACOLoader.js';
import { KTX2Loader }   from 'three/examples/jsm/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { writeTileGlb } from './tile-glb.js';
import { loadGltfBatch } from './loadGltfBatch.js';
import { VoxelExportSession, downloadExport } from './voxel-export.js';
import { getPackedBlockResources, getMinecraftBrightnessBias } from './assignToBlocksForGLB.js';
import { setPackedVoxelTextures } from './packed-voxel-renderer.js';
import { renderPixelRatio } from './mobile-ui.js';

const LEGACY_SRGB_ENCODING = 3001;

export class SingleSceneViewer {
	constructor() {
		this.exportSession = new VoxelExportSession();
		this.destroyed = false;
		const scene = new THREE.Scene();
		const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.01, 100);
		camera.position.z = -0.25; 
		camera.position.y = 0.2;

		// Enable voxel layer (1) so voxel meshes assigned to that layer render in this viewer
		try {
			camera.layers.enable(1);
		} catch (e) { /* ignore if layers unsupported */ }

		const renderer = new THREE.WebGLRenderer({ antialias: true });
				renderer.setSize(window.innerWidth, window.innerHeight);
				// Use sRGB color space so GLTF colors match expected appearance
				if (THREE.SRGBColorSpace !== undefined) {
					renderer.outputColorSpace = THREE.SRGBColorSpace;
				} else if ('outputEncoding' in renderer) {
					renderer.outputEncoding = LEGACY_SRGB_ENCODING;
				}
		document.body.appendChild(renderer.domElement);
		
		const controls = new OrbitControls(camera, renderer.domElement);
		controls.update();
		this.controls = controls;
		controls.minDistance = 0.1;
		controls.maxDistance = 5;

		const directionalLight = new THREE.DirectionalLight(0xffffff, 0.5);
		scene.add(directionalLight);
		const light = new THREE.AmbientLight(0x404040); 
		scene.add(light);
		// Ensure lights illuminate voxel layer as well
		try { directionalLight.layers.enable(1); } catch(e) {}
		try { light.layers.enable(1); } catch(e) {}

		this._resize = this.resizeCanvas.bind(this);
		window.addEventListener('resize', this._resize);
		this.scene = scene;
		this.camera = camera;
		this.renderer = renderer;
	this.tilesContainer = null;
	this.gltfArray = [];
	this.voxelMeshes = []; // Initialize voxel meshes array
	this._debugTilesOn = false;
	this._debugHelpers = [];
	this.gltfLoader = this._makeGLTFLoader(renderer);

		this._invalidate = () => this.render();
		this._detailRow = document.querySelector('#scene-detail-row');
		this._detailStatus = document.querySelector('#scene-detail-status');
		this._fullDetail = document.querySelector('#scene-full-detail');
		this._fullDetail?.addEventListener('change', this._invalidate);
		this._orbitChange = () => {
			if (this.voxelMeshes[0]?.userData.overviewUnit) {
				this._moving = true;
				clearTimeout(this._settle);
				this._settle = setTimeout(() => {
					this._moving = false;
					// Only draw again when stopping actually switches geometry.
					if (this.updateDetail()) this.render();
				}, 170);
			}
			this.render();
		};
		controls.addEventListener('change', this._orbitChange);
		document.addEventListener('visibilitychange', this._invalidate);
		renderer.domElement.addEventListener('webglcontextrestored', this._invalidate);
		this.resizeCanvas();
	}

	_makeGLTFLoader(renderer) {
		const THREE_PATH = `https://unpkg.com/three@0.160`;
		const draco = new DRACOLoader().setDecoderPath(`${THREE_PATH}/examples/jsm/libs/draco/gltf/`);
		const ktx2  = new KTX2Loader().setTranscoderPath(`${THREE_PATH}/examples/jsm/libs/basis/`);
		ktx2.detectSupport(renderer);
		const loader = new GLTFLoader();
		loader.setDRACOLoader(draco);
		loader.setKTX2Loader(ktx2);
		loader.setMeshoptDecoder(MeshoptDecoder);
		return loader;
	}

	// Select a cheaper mesh only when its cells are close to pixel size or the
	// camera is in motion. Both sets share the exact same world transform.
	updateDetail() {
		const root = this.voxelMeshes[0];
		const unit = root?.userData.overviewUnit;
		if (this._detailRow) this._detailRow.hidden = !unit || !root.visible;
		if (!unit || !root.visible) return;
		const distance = this.camera.position.distanceTo(this.controls.target);
		const pixelSize = unit * this.renderer.domElement.height * this.camera.projectionMatrix.elements[5]
			/ (2 * Math.max(.001, distance));
		// A tall or high-DPI display can exceed the pixel threshold even at
		// the initial camera fit. Keep the overview until the user zooms in.
		const nearFit = distance >= this._fitDistance * .75;
		const overview = !this._fullDetail?.checked && (this._moving || nearFit || pixelSize < 1.55);
		if (root.userData.overviewActive === overview) return;
		root.userData.overviewActive = overview;
		for (const child of root.children) child.visible = !!child.userData.overview === overview;
		if (this._detailStatus) this._detailStatus.textContent = overview ? 'Overview' : 'Full detail';
		return true;
	}

	// OrbitControls has no damping. Coalesce interaction events into one frame
	// and leave the last frame on screen while exporting or reading the UI.
	render() {
		if (this.destroyed || document.hidden || this._animationFrame != null) return;
		this._animationFrame = requestAnimationFrame(() => {
			this._animationFrame = null;
			if (this.destroyed || document.hidden) return;
			this.updateDetail();
			this.renderer.render(this.scene, this.camera);
		});
	}

	resizeCanvas() {
		const { camera, renderer } = this;
		camera.aspect = window.innerWidth / window.innerHeight;
		camera.updateProjectionMatrix();
		renderer.setSize(window.innerWidth, window.innerHeight);
		renderer.setPixelRatio(renderPixelRatio());
		this.render();
	}

	async loadGLTFTiles(urlArray, logFn) {
		const version = this._loadVersion = (this._loadVersion ?? 0) + 1;
		this._voxelController?.terminate();
		this.exportSession.dispose();
		// Resizing/recentering code inspired by by gltf-viewer
		// https://github.com/donmccurdy/three-gltf-viewer/blob/de78a07180e4141b0b87a0ff4572bc4f7aafec56/src/viewer.js#L246
		const { scene, controls, camera } = this;
		// Remove any previous 3D Tiles we were rendering
		if (this.tilesContainer) {
			this.clearContent();
			this.tilesContainer = null;
		}
		const tilesContainer = new THREE.Object3D();
		// Fetch individual glTFs with bounded parallelism instead of serial network waits
		const { gltfs: gltfArray, stats } = await loadGltfBatch({
			urls: urlArray,
			concurrency: matchMedia('(pointer: coarse)').matches ? 3 : 8,
			loadOne: (url) => new Promise((res, rej) => this.gltfLoader.load(url, res, undefined, rej)),
			onProgress: ({ total, loaded, failed }) => {
				if (this.destroyed || this._loadVersion !== version) return;
				logFn?.(`Fetched glTF ${loaded + failed}/${total}`, (loaded + failed) / total);
			},
		});
		if (this.destroyed || this._loadVersion !== version) {
			for (const gltf of gltfArray) gltf.scene.traverse(node => {
				node.geometry?.dispose();
				for (const material of [node.material].flat()) if (material) {
					for (const value of Object.values(material)) if (value?.isTexture) value.dispose();
					material.dispose();
				}
			});
			return;
		}
		for (const gltf of gltfArray) {
			tilesContainer.add(gltf.scene);
		}
		if (!gltfArray.length) {
			this.tilesContainer = null;
			this.gltfArray = [];
			throw new Error(`No tiles could be loaded (${stats.failed} failed). Please try again.`);
		}

		if (logFn) {
			logFn(
				`Normalizing & stitching together ${gltfArray.length} glTFs `
				+ `(${stats.durationMs.toFixed(1)} ms load, ${stats.failed} failed)`
			);
		}


		// Re-center & normalize the *whole* container
		const box = new THREE.Box3().setFromObject(tilesContainer);
		const sizeVec = box.getSize(new THREE.Vector3());
		const diag = sizeVec.length() || 1;
		const center = box.getCenter(new THREE.Vector3());
		const ecefUp = center.clone().normalize(); // keep before moving
		// move each child by -center (do NOT move the container) so transform order matches the main viewer
		tilesContainer.children.forEach(child => {
			if (child.position) child.position.sub(center);
		});
		scene.add(tilesContainer);

		// Rotate ECEF up → +Y
		const upVector = ecefUp;
		const targetNorthVector = new THREE.Vector3(0, 1, 0);
		const rotationAxis = new THREE.Vector3().crossVectors(upVector, targetNorthVector).normalize();
		const rotationAngle = Math.acos(THREE.MathUtils.clamp(upVector.dot(targetNorthVector), -1, 1));
		const quaternion = new THREE.Quaternion().setFromAxisAngle(rotationAxis, rotationAngle);
		tilesContainer.quaternion.multiply(quaternion);

		// Normalize scale ~[0,1]
		const newScale = 1 / diag;
		tilesContainer.scale.setScalar(newScale);

		// make sure children have the final matrixWorld after rotation+scale
		tilesContainer.updateMatrixWorld(true);
		
		this.tilesContainer = tilesContainer;
		this.gltfArray = gltfArray;

		// Share one normalized bounds pass between camera fit and density.
		// Borrow the original roots without reparenting them. This read-only
		// traversal excludes any previews added to tilesContainer later.
		const source = new THREE.Group();
		source.matrix.copy(tilesContainer.matrixWorld);
		source.matrixAutoUpdate = false;
		source.children = tilesContainer.children.slice();
		const containerBox = new THREE.Box3();
		const tileBox = new THREE.Box3();
		const lengths = [];
		for (const child of source.children) {
			tileBox.setFromObject(child);
			containerBox.union(tileBox);
			const length = tileBox.getSize(sizeVec).length();
			if (length > 0 && Number.isFinite(length)) lengths.push(length);
		}
		lengths.sort((a,b) => a-b);
		containerBox.getSize(sizeVec);
		const maxDim = Math.max(sizeVec.x, sizeVec.y, sizeVec.z, 1);
		const tileDiag = lengths[Math.floor(lengths.length / 2)] || maxDim;
		this._sourceInfo = { source, containerBox, maxDim, tileDiag };

		if (this._debugTilesOn) this._ensureDebugHelpers();
		else this._clearDebugHelpers();
		this._frame(containerBox);
		this.render();
	}

	_frame(box) {
		const { camera, controls } = this;
		if (box.isEmpty()) return;
		const center = box.getCenter(new THREE.Vector3());
		const size   = box.getSize(new THREE.Vector3());
		const maxDim = Math.max(size.x, size.y, size.z);
		const fov    = THREE.MathUtils.degToRad(camera.fov);
		const dist   = Math.max(0.6, (maxDim * 0.5) / Math.tan(fov * 0.5));
		camera.position.copy(center).add(new THREE.Vector3(dist, dist * 0.4, dist));
		controls.target.copy(center);
		controls.update();
		this._fitDistance = camera.position.distanceTo(controls.target);
	}

	async generateCombineGltf(onProgress, compress = false) {
		const bytes = await this.exportGlb(onProgress, true, compress);
		downloadExport(bytes, bytes.type === 'application/zip' ? 'combined_3d_tiles.zip' : 'combined_3d_tiles.glb');
		return bytes.type;
	}

	async exportGlb(onProgress, asBlob = false, compress = false) {
		const mesh = this.voxelMeshes?.[0];
		if (mesh?.visible && this.voxelizer?._voxelGrid) {
			mesh.updateWorldMatrix(true, false);
			const blob = await this.exportSession.run(this.voxelizer._voxelGrid,
				mesh.userData.__mcApplied ? 'glb-blocks' : 'glb-color', onProgress, mesh.matrixWorld.toArray(), true, compress);
			// Downloads can use the worker's Blob directly. Keep the existing
			// ArrayBuffer API for callers parsing the exported model in memory.
			return asBlob ? blob : blob.arrayBuffer();
		}
		if (!this.tilesContainer) throw new Error('No scene to export');
		const generation = this.exportSession.generation;
		const blob = await writeTileGlb(this.tilesContainer, onProgress, () => {
			if (this.destroyed || this.exportSession.generation !== generation) throw new Error('Export canceled');
		}, undefined, compress);
		return asBlob ? blob : blob.arrayBuffer();
	}

	async setMinecraftEnabled(enabled) {
		const bias = getMinecraftBrightnessBias();
		this._mcEnabled = enabled;
		if (enabled && this._blockResources?.bias !== bias) {
			const request = this._blockRequest = {};
			const resources = await getPackedBlockResources(bias);
			if (this.destroyed || this._blockRequest !== request) { resources.lookup.dispose(); return; }
			const previous = this._blockResources;
			this._blockResources = resources;
			for (const mesh of this.voxelMeshes) setPackedVoxelTextures(mesh, resources, this._mcEnabled);
			previous?.lookup.dispose();
		} else {
			for (const mesh of this.voxelMeshes) setPackedVoxelTextures(mesh, this._blockResources, this._mcEnabled);
		}
		this.render();
	}

	clearContent() {
		this.render();
		this._sourceInfo = null;
		const materials = new Set(), textures = new Set();
		this.tilesContainer?.traverse(node => {
			node.geometry?.dispose();
			for (const material of [node.material].flat()) if (material) materials.add(material);
		});
		for (const material of materials) {
			for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
			material.dispose();
		}
		for (const texture of textures) texture.dispose();
		this.tilesContainer?.removeFromParent(); this.tilesContainer = null;
		this.voxelMeshes = []; this.voxelizer = null; this.gltfArray = [];
	}

	destroy() {
		this.destroyed = true;
		cancelAnimationFrame(this._animationFrame);
		window.removeEventListener('resize', this._resize);
		this.controls.removeEventListener('change', this._orbitChange);
		clearTimeout(this._settle);
		this._fullDetail?.removeEventListener('change', this._invalidate);
		if (this._detailRow) this._detailRow.hidden = true;
		document.removeEventListener('visibilitychange', this._invalidate);
		this.renderer.domElement.removeEventListener('webglcontextrestored', this._invalidate);
		this.controls.dispose(); this._voxelController?.terminate();
		this.exportSession.dispose(); this._clearDebugHelpers();
		this.clearContent(); this._blockResources?.lookup.dispose();
		this.gltfLoader.dracoLoader?.dispose(); this.gltfLoader.ktx2Loader?.dispose();
		if (this.renderer.domElement.parentNode) {
			this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
		}
		this.renderer.dispose();
	}

	// ───────────────────── Debug Tiles helpers ─────────────────────
	setDebugTiles(on) {
		if (this._debugTilesOn === !!on) return;
		this.render();
		this._debugTilesOn = !!on;
		if (this._debugTilesOn) this._ensureDebugHelpers();
		else                    this._clearDebugHelpers();
	}

	_ensureDebugHelpers() {
		if (!this.tilesContainer) return;
		this._clearDebugHelpers();
		const addHelperFor = (obj) => {
			const box = new THREE.Box3().setFromObject(obj);
			if (box.isEmpty()) return;
			const helper = new THREE.Box3Helper(box, 0xffff00);
			try { helper.layers.enable(1); } catch(e) {}
			this.scene.add(helper);
			this._debugHelpers.push(helper);
		};
		for (const tile of this.gltfArray) addHelperFor(tile.scene);
	}

	_clearDebugHelpers() {
		if (!this._debugHelpers?.length) return;
		for (const h of this._debugHelpers) {
			this.scene.remove(h);
			try { h.geometry?.dispose?.(); } catch {}
			try { h.material?.dispose?.(); } catch {}
		}
		this._debugHelpers.length = 0;
	}
}
