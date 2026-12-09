import { InstancedMesh2 } from '@three.ez/instanced-mesh';
import { AmbientLight, Color, DirectionalLight, Mesh, PerspectiveCamera, Scene, SRGBColorSpace, Vector3, WebGLRenderTarget, type BufferGeometry, type Texture, type WebGLRenderer } from 'three';
import { hasAnimation } from './LODPreview.js';
import type { Model } from './Models.js';

/**
 * A switch between two levels, with the height on screen at which it happens.
 */
export interface PoppingTransition {
  from: number;
  to: number;
  /** Projected diameter of the bounding sphere at the switch, in CSS pixels. */
  size: number;
}

export interface PoppingInput {
  model: Model;
  geometries: BufferGeometry[];
  radius: number;
  /** Center of the bounding sphere of the source level. */
  center: Vector3;
  /** Vertical field of view of the preview camera, in degrees. */
  fov: number;
  /** Height of the preview viewport, in CSS pixels. */
  viewportHeight: number;
  transitions: PoppingTransition[];
  /** Baked clip whose poses are compared; the first one when negative. */
  clip: number;
}

/** Largest side of the rendered images: larger switches are rendered smaller and their popping is scaled back to their real size. */
const maxRenderSize = 256;
const minRenderSize = 16;
/** Image side as a multiple of the projected diameter, so that the silhouette never touches the border. */
const renderMargin = 1.15;
const msaaSamples = 4;
const azimuthCount = 4;
const staticElevations = [0.15, 0.6];
const animatedElevations = [0.3];
/** Poses compared for animated models, as fractions of the clip duration. */
const poseFractions = [0.2, 0.65];
const coveredAlpha = 128;
const maxChannel = 255;
const ambientIntensity = 0.9;
const lightIntensity = 2.2;

/**
 * Measures the popping of level switches: both levels are rendered at the size on screen where the switch happens, from several views
 * and poses, and the changed pixels are divided by the silhouette length of the finer level. The result is the average shift of the
 * silhouette, in pixels, that would cause the same change, so it compares with Max error (px); shading and texture changes count too.
 */
export class PoppingMeter {
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera();
  private readonly target = new WebGLRenderTarget(maxRenderSize, maxRenderSize, { samples: msaaSamples });
  private readonly morphTarget = new Mesh();
  /** Distance of the camera from the center of the model at the measured switch. */
  private distance = 0;
  private bufferA = new Uint8Array(0);
  private bufferB = new Uint8Array(0);

  constructor(renderer: WebGLRenderer) {
    const light = new DirectionalLight('white', lightIntensity);

    this.renderer = renderer;
    this.target.texture.colorSpace = SRGBColorSpace;
    light.position.set(0.4, 1, 0.6);
    this.camera.add(light, light.target);
    this.scene.add(new AmbientLight('white', ambientIntensity), this.camera);
  }

  /**
   * Returns the worst popping of every transition over the sampled views and poses, in CSS pixels.
   */
  measure(input: PoppingInput, environment: Texture | null): number[] {
    const meshes = new Map<number, InstancedMesh2>();
    const previousTarget = this.renderer.getRenderTarget();
    const previousClearColor = this.renderer.getClearColor(new Color());
    const previousClearAlpha = this.renderer.getClearAlpha();
    const results: number[] = [];

    this.scene.environment = environment;
    this.morphTarget.morphTargetInfluences = new Array<number>(input.model.morph?.targetsCount ?? 0).fill(0);

    for (const transition of input.transitions) {
      const from = getMesh(meshes, input, transition.from);
      const to = getMesh(meshes, input, transition.to);

      results.push(this.measureTransition(input, transition, from, to));
    }

    this.renderer.setRenderTarget(previousTarget);
    this.renderer.setClearColor(previousClearColor, previousClearAlpha);

    for (const mesh of meshes.values()) mesh.removeFromParent();

    return results;
  }

  private measureTransition(input: PoppingInput, transition: PoppingTransition, from: InstancedMesh2, to: InstancedMesh2): number {
    const drawnSize = Math.min(transition.size, maxRenderSize / renderMargin);
    const size = Math.max(Math.ceil(drawnSize * renderMargin), minRenderSize);
    const sizeScale = transition.size / drawnSize;
    const isAnimated = hasAnimation(input.model);
    const elevations = isAnimated ? animatedElevations : staticElevations;
    const poses = isAnimated ? poseFractions : [0];
    let worst = 0;

    this.prepareTarget(size);
    this.placeCamera(input, transition.size, size, drawnSize);

    for (const pose of poses) {
      this.setPose(input, from, pose);
      this.setPose(input, to, pose);

      for (const elevation of elevations) {
        for (let i = 0; i < azimuthCount; i++) {
          this.orbit(input, (i / azimuthCount) * Math.PI * 2, elevation);
          this.renderLevel(from, size, this.bufferA);
          this.renderLevel(to, size, this.bufferB);
          worst = Math.max(worst, comparePixels(this.bufferA, this.bufferB, size) * sizeScale);
        }
      }
    }

    return worst;
  }

  private prepareTarget(size: number): void {
    const length = size * size * 4;

    if (this.target.width !== size) this.target.setSize(size, size);

    if (this.bufferA.length !== length) {
      this.bufferA = new Uint8Array(length);
      this.bufferB = new Uint8Array(length);
    }
  }

  /**
   * Sets the camera distance of the switch and a field of view that shows `size` pixels of a viewport where the model is `drawnSize`
   * pixels tall, as in the preview at the switch.
   */
  private placeCamera(input: PoppingInput, realSize: number, size: number, drawnSize: number): void {
    const tanHalfFov = Math.tan((input.fov * Math.PI) / 360);
    const virtualHeight = (input.viewportHeight * drawnSize) / realSize;

    this.distance = (input.radius * input.viewportHeight) / (realSize * tanHalfFov);
    this.camera.fov = (Math.atan((tanHalfFov * size) / virtualHeight) * 360) / Math.PI;
    this.camera.near = this.distance / 100;
    this.camera.far = this.distance + input.radius * 4;
    this.camera.aspect = 1;
    this.camera.updateProjectionMatrix();
  }

  private orbit(input: PoppingInput, azimuth: number, elevation: number): void {
    const distance = this.distance;
    const horizontal = Math.cos(elevation) * distance;

    this.camera.position.set(Math.sin(azimuth) * horizontal, Math.sin(elevation) * distance, Math.cos(azimuth) * horizontal).add(input.center);
    this.camera.lookAt(input.center);
    this.camera.updateMatrixWorld();
  }

  private setPose(input: PoppingInput, mesh: InstancedMesh2, fraction: number): void {
    const skin = input.model.skin;
    const morph = input.model.morph;

    if (skin !== null && skin.bake.clipCount > 0) {
      const clip = Math.min(Math.max(input.clip, 0), skin.bake.clipCount - 1);

      mesh.animationTime = 0;
      mesh.playAnimationAt(0, clip, skin.bake.getClipDuration(clip) * fraction, 0);
    }

    if (morph === null) return;

    const influences = this.morphTarget.morphTargetInfluences!;
    const values = morph.interpolant.evaluate(morph.duration * fraction);

    for (let i = 0; i < influences.length; i++) influences[i] = values[i];

    mesh.setMorphAt(0, this.morphTarget);
  }

  private renderLevel(mesh: InstancedMesh2, size: number, buffer: Uint8Array): void {
    const renderer = this.renderer;

    this.scene.add(mesh);
    mesh.performFrustumCulling(this.camera, this.camera);
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear();
    renderer.render(this.scene, this.camera);
    renderer.readRenderTargetPixels(this.target, 0, 0, size, size, buffer);
    mesh.removeFromParent();
  }
}

function getMesh(meshes: Map<number, InstancedMesh2>, input: PoppingInput, level: number): InstancedMesh2 {
  const cached = meshes.get(level);

  if (cached !== undefined) return cached;

  const model = input.model;
  const skin = model.skin;
  const mesh = new InstancedMesh2(input.geometries[level], model.material, { capacity: 1 });

  mesh.autoFrustumCulling = false;

  if (skin !== null) {
    mesh.initSkeleton(skin.skeleton, true, skin.bindMatrix);
    mesh.bindMode = skin.bindMode;

    if (skin.bake.clipCount > 0) mesh.setAnimationBake(skin.bake);
  }

  mesh.addInstances(1, () => undefined);
  meshes.set(level, mesh);

  return mesh;
}

/**
 * Returns the changed area of two RGBA images (each pixel counts its largest channel change, from 0 to 1) divided by the silhouette
 * length of `a`: the covered pixels with an uncovered neighbor.
 */
function comparePixels(a: Uint8Array, b: Uint8Array, size: number): number {
  let changed = 0;
  let edge = 0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const diff = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]));

      changed += diff / maxChannel;

      if (a[i + 3] >= coveredAlpha && isEdge(a, x, y, size)) edge++;
    }
  }

  return edge === 0 ? 0 : changed / edge;
}

function isEdge(pixels: Uint8Array, x: number, y: number, size: number): boolean {
  if (x === 0 || y === 0 || x === size - 1 || y === size - 1) return true;

  const row = size * 4;
  const i = (y * size + x) * 4 + 3;

  return pixels[i - 4] < coveredAlpha || pixels[i + 4] < coveredAlpha || pixels[i - row] < coveredAlpha || pixels[i + row] < coveredAlpha;
}
