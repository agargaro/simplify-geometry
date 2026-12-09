import { SkeletalAnimationBake } from '@three.ez/instanced-mesh';
import {
  AnimationClip,
  BufferAttribute,
  InterpolateLinear,
  LinearInterpolant,
  Matrix3,
  MeshStandardMaterial,
  PropertyBinding,
  type BindMode,
  type BufferGeometry,
  type InterleavedBufferAttribute,
  type Interpolant,
  type LoadingManager,
  type KeyframeTrack,
  type Material,
  type Matrix4,
  type Mesh,
  type Object3D,
  type Skeleton,
  type SkinnedMesh,
  type Texture,
  type WebGLRenderer
} from 'three';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { parseModelFile, type FileSet, type ModelFile, type SourceFile } from './ModelFiles.js';
import type { BuiltInModelName, ModelId, ShadingMode } from './Settings.js';

export interface SkinData {
  skeleton: Skeleton;
  bindMatrix: Matrix4;
  bindMode: BindMode;
  /** Scene that holds the bones: clips bind their tracks to its nodes by name. */
  root: Object3D;
  /** Clips baked so far: empty when the model is shown in its bind pose until clips are added from another file. */
  bake: SkeletalAnimationBake;
  clipNames: string[];
  influences: number;
}

/**
 * A model file read and parsed, before it becomes a model or gives its clips to one.
 */
export interface OpenedFile {
  source: SourceFile;
  asset: ModelFile;
  notes: string[];
}

export interface MorphData {
  targetsCount: number;
  duration: number;
  interpolant: Interpolant;
}

export interface Model {
  /** Unique for every loaded model, also when a file replaces another one. */
  id: number;
  name: ModelId;
  label: string;
  geometry: BufferGeometry;
  skin: SkinData | null;
  morph: MorphData | null;
  /** The material of the file. */
  material: Material;
  /** Only the base color (texture and factor) and the vertex colors of the file; null when it has neither texture nor vertex colors. */
  textureMaterial: Material | null;
  /** What was changed or ignored to load the model. */
  notes: string[];
  /** Object URLs of the resources read from the opened files. */
  resourceUrls: string[];
}

type AnyAttribute = BufferAttribute | InterleavedBufferAttribute;

interface BoneNames {
  exact: Map<string, string>;
  normalized: Map<string, string>;
}
/** The scene and the clips of a loaded file. */
type Asset = Pick<ModelFile, 'scene' | 'animations'>;

const bakeFramesPerSecond = 30;
const horseHeight = 2;
const maxLabelLength = 18;
/** Rest offsets shorter than this are treated as zero when scaling position tracks. */
const minOffset = 1e-6;
const maxListedNames = 8;
const bindPoseNote = 'The skinned mesh has no clip: it is shown in its bind pose. Add clips from an animation file with the + button next to the clip list.';
const decodersUrl = 'https://cdn.jsdelivr.net/npm/three@0.186.1/examples/jsm/libs/';

const modelUrls: Record<BuiltInModelName, string> = {
  imp: new URL('./models/imp.glb', import.meta.url).href,
  puglin: new URL('./models/puglin.glb', import.meta.url).href,
  horse: new URL('./models/horse.glb', import.meta.url).href
};

const builtInLabels: Record<BuiltInModelName, string> = { imp: 'Imp', puglin: 'Puglin', horse: 'Horse' };

let ktx2Loader: KTX2Loader | null = null;
let dracoLoader: DRACOLoader | null = null;
const loader = createGltfLoader();
let nextId = 0;

/**
 * Enables the KTX2 and Draco decoders, downloaded from jsDelivr when a file first needs them.
 */
export function initModelLoaders(renderer: WebGLRenderer): void {
  ktx2Loader = new KTX2Loader().setTranscoderPath(`${decodersUrl}basis/`).detectSupport(renderer);
  dracoLoader = new DRACOLoader().setDecoderPath(`${decodersUrl}draco/gltf/`);
  loader.setKTX2Loader(ktx2Loader).setDRACOLoader(dracoLoader);
}

/**
 * Creates a glTF loader with the Meshopt decoder and, once `initModelLoaders` ran, the KTX2 and Draco decoders.
 */
function createGltfLoader(manager?: LoadingManager): GLTFLoader {
  const gltfLoader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder);

  if (ktx2Loader !== null) gltfLoader.setKTX2Loader(ktx2Loader);
  if (dracoLoader !== null) gltfLoader.setDRACOLoader(dracoLoader);

  return gltfLoader;
}

export function isShadingAvailable(model: Model, shading: ShadingMode): boolean {
  if (shading === 'uv') return model.geometry.hasAttribute('uv');
  if (shading === 'texture') return model.textureMaterial !== null;

  return true;
}

/**
 * Disposes the geometry, the materials and the textures of a model.
 */
export function disposeModel(model: Model): void {
  model.geometry.dispose();
  disposeMaterial(model.material);

  if (model.textureMaterial !== null) model.textureMaterial.dispose();

  for (const url of model.resourceUrls) URL.revokeObjectURL(url);
}

export async function loadModel(name: BuiltInModelName): Promise<Model> {
  const asset = await loader.loadAsync(modelUrls[name]);
  const source = findMeshes(asset.scene)[0];
  const material = getMaterial(source, source.geometry, []);
  const textureMaterial = createTextureMaterial(material, source.geometry);

  if (isSkinnedMesh(source)) {
    const skin = createSkinData(asset, source, source.geometry, []);

    return { id: nextId++, name, label: builtInLabels[name], geometry: source.geometry, skin, morph: null, material, textureMaterial, notes: [], resourceUrls: [] };
  }

  const geometry = source.geometry;

  placeOnGround(geometry, horseHeight);
  geometry.computeVertexNormals();

  const morph = createMorphData(asset, geometry, []);

  if (morph === null) throw new Error('The horse model has no morph animation.');

  return { id: nextId++, name, label: builtInLabels[name], geometry, skin: null, morph, material, textureMaterial, notes: [], resourceUrls: [] };
}

/**
 * Reads and parses a model file (GLB, glTF, FBX, Collada, OBJ, STL or PLY), with the resources it references from `files`.
 */
export async function readModelFile(source: SourceFile, files: FileSet): Promise<OpenedFile> {
  const notes: string[] = [];
  const asset = await parseModelFile(source, files, createGltfLoader, notes);

  return { source, asset, notes };
}

/**
 * Whether a file holds only clips, like the animations exported without skin: no mesh and at least one clip.
 */
export function isClipsFile(file: OpenedFile): boolean {
  return collectMeshes(file.asset.scene).length === 0 && file.asset.animations.length > 0;
}

/**
 * Creates a model from an opened file. Skinned meshes win over the others; several meshes are merged into one geometry when they share
 * their attributes (and, when skinned, their skeleton and bind matrix). Every change made to fit the playground is listed in `notes`.
 */
export function createFileModel(file: OpenedFile): Model {
  const { asset, notes } = file;
  const meshes = findMeshes(asset.scene);
  const skinned = meshes.filter(isSkinnedMesh);
  const label = getFileLabel(file.source.file.name);

  asset.scene.updateMatrixWorld(true);

  if (skinned.length > 0) return createSkinnedModel(asset, skinned, meshes.length - skinned.length, label, notes);

  const geometries = meshes.map((mesh) => transformGeometry(mesh.geometry.clone(), mesh.matrixWorld));
  const geometry = prepareGeometry(geometries, notes);

  placeOnGround(geometry, 0);

  const morph = meshes.length === 1 ? createMorphData(asset, geometry, notes) : null;
  const material = getSharedMaterial(meshes, geometry, notes);

  return { ...createFileIds(), label, geometry, skin: null, morph, material, textureMaterial: createTextureMaterial(material, geometry), notes, resourceUrls: asset.urls };
}

/**
 * Returns the material of the first mesh, noting when the other meshes use other materials.
 */
function getSharedMaterial(meshes: Mesh[], geometry: BufferGeometry, notes: string[]): Material {
  const material = getMaterial(meshes[0], geometry, notes);

  if (meshes.some((mesh) => mesh.material !== meshes[0].material)) {
    notes.push(`The meshes use different materials: only the one of the first mesh ("${material.name || 'unnamed'}") is shown.`);
  }

  return material;
}

function getMaterial(mesh: Mesh, geometry: BufferGeometry, notes: string[]): Material {
  const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const material = materials[0];

  if (materials.length > 1) notes.push('The mesh uses several materials: only the first one is shown.');

  if (material.vertexColors && !geometry.hasAttribute('color')) {
    material.vertexColors = false;
    material.needsUpdate = true;
    notes.push('The vertex colors of the material were removed with the color attribute.');
  }

  return material;
}

/**
 * Creates a material with only the base color (texture and factor) and the vertex colors of `material`.
 */
function createTextureMaterial(material: Material, geometry: BufferGeometry): Material | null {
  const source = material as Partial<MeshStandardMaterial>;
  const map = source.map ?? null;
  const vertexColors = geometry.hasAttribute('color');

  if (map === null && !vertexColors) return null;

  const textureMaterial = new MeshStandardMaterial({ map, vertexColors, side: material.side, alphaTest: material.alphaTest, metalness: 0, roughness: 0.75 });

  if (source.color !== undefined) textureMaterial.color.copy(source.color);

  return textureMaterial;
}

function disposeMaterial(material: Material): void {
  const values = material as unknown as Record<string, Partial<Texture> | null | undefined>;

  for (const key of Object.keys(values)) {
    const value = values[key];

    if (value?.isTexture === true) value.dispose?.();
  }

  material.dispose();
}

/**
 * Slots a geometry uses: one more than the last slot with a nonzero weight in any vertex, as the skinning shaders count them.
 */
export function countInfluences(geometry: BufferGeometry): number {
  const weights = geometry.getAttribute('skinWeight');
  let count = 1;

  for (let i = 0; i < weights.count; i++) {
    for (let k = 3; k >= count; k--) {
      if (weights.getComponent(i, k) === 0) continue;

      count = k + 1;
      break;
    }
  }

  return count;
}

function createSkinnedModel(asset: ModelFile, meshes: SkinnedMesh[], staticCount: number, label: string, notes: string[]): Model {
  const reference = meshes.find((mesh) => isAnimatedSkeleton(asset.scene, mesh.skeleton)) ?? meshes[0];

  for (const mesh of meshes) {
    if (!mesh.bindMatrix.equals(reference.bindMatrix)) {
      throw new Error('The skinned meshes of the file use different bind matrices: only one skinned mesh, or several sharing it, are supported.');
    }
  }

  if (staticCount > 0) notes.push(`${staticCount} mesh${staticCount === 1 ? '' : 'es'} without skinning ${staticCount === 1 ? 'is' : 'are'} not shown.`);

  const geometries = meshes.map((mesh) => remapSkinIndex(mesh.geometry.clone(), mesh.skeleton, reference.skeleton));
  const geometry = prepareGeometry(geometries, notes);

  if (geometry.morphAttributes['position'] !== undefined) {
    geometry.morphAttributes = {};
    notes.push('The morph targets of the skinned mesh are removed: only one deformation is previewed.');
  }

  const skin = createSkinData(asset, reference, geometry, notes);
  const material = getSharedMaterial(meshes, geometry, notes);

  return { ...createFileIds(), label, geometry, skin, morph: null, material, textureMaterial: createTextureMaterial(material, geometry), notes, resourceUrls: asset.urls };
}

/**
 * Whether the clips, which bind their tracks by bone name, animate the bones of this skeleton. Some loaders (FBX) nest a copy of the bones
 * under the animated ones: baking that copy would ignore the animation of its parents.
 */
function isAnimatedSkeleton(root: Object3D, skeleton: Skeleton): boolean {
  return skeleton.bones.every((bone) => PropertyBinding.findNode(root, bone.name) === bone);
}

/**
 * Rewrites the joint indices of a geometry from its skeleton to `target`, which must contain every bone (the same object, or one with the
 * same name) with the same inverse. Some loaders (FBX) create one skeleton, with its own bones, per mesh.
 */
function remapSkinIndex(geometry: BufferGeometry, skeleton: Skeleton, target: Skeleton): BufferGeometry {
  if (skeleton === target) return geometry;

  const remap = new Uint16Array(skeleton.bones.length);

  for (let i = 0; i < skeleton.bones.length; i++) {
    const bone = skeleton.bones[i];
    const index = target.bones.findIndex((other) => other === bone || (bone.name !== '' && other.name === bone.name));

    if (index === -1 || !skeleton.boneInverses[i].equals(target.boneInverses[index])) {
      throw new Error('The skinned meshes of the file use different skeletons: only meshes driven by the same bones are supported.');
    }

    remap[i] = index;
  }

  const skinIndex = toPlainAttribute(geometry.getAttribute('skinIndex'), 'skinIndex');
  const array = skinIndex.array;

  for (let i = 0; i < array.length; i++) array[i] = remap[array[i]];

  geometry.setAttribute('skinIndex', skinIndex);

  return geometry;
}

function createSkinData(asset: Asset, mesh: SkinnedMesh, geometry: BufferGeometry, notes: string[]): SkinData {
  const skin: SkinData = {
    skeleton: mesh.skeleton,
    bindMatrix: mesh.bindMatrix.clone(),
    bindMode: mesh.bindMode,
    root: asset.scene,
    bake: new SkeletalAnimationBake(mesh.skeleton),
    clipNames: [],
    influences: countInfluences(geometry)
  };

  for (const clip of asset.animations) bakeClip(skin, clip, formatClipName(clip.name), notes);

  if (skin.clipNames.length === 0) notes.push(bindPoseNote);

  return skin;
}

/**
 * Bakes `clip` into the skin with `name`, shown in the clip list. Returns whether it was added.
 */
function bakeClip(skin: SkinData, clip: AnimationClip, name: string, notes: string[]): boolean {
  if (!(clip.duration > 0) || clip.tracks.length === 0) {
    notes.push(`The clip "${name}" is empty and is skipped.`);

    return false;
  }

  try {
    skin.bake.addClip(skin.root, clip, bakeFramesPerSecond);
    skin.clipNames.push(name);

    return true;
  } catch {
    notes.push(`The clip "${name}" could not be baked and is skipped.`);

    return false;
  }
}

/**
 * Adds the clips of an opened file to a skinned model. Tracks bind to the bones by name, ignoring case, namespaces and the `mixamorig`
 * prefix; tracks of other nodes are dropped. Position tracks are scaled by the ratio between the rest offset of the bone in the model and in
 * the file, so that clips exported in another unit (centimeters) fit. The bones keep their rest rotation: clips made for a skeleton with
 * other rest rotations need retargeting first. Every change is added to the notes of the model. Returns the number of clips added.
 */
export function addFileClips(model: Model, file: OpenedFile): number {
  const skin = model.skin;
  const fileName = file.source.file.name;

  if (skin === null) throw new Error(`"${model.label}" has no skin (skinIndex and skinWeight attributes): clips can be added only to a skinned model.`);
  if (file.asset.animations.length === 0) throw new Error(`"${fileName}" has no clip.`);

  const bones = createBoneNames(skin.skeleton);
  const unmatched = new Set<string>();
  const notes: string[] = [];
  let added = 0;

  file.asset.scene.updateMatrixWorld(true);

  for (const clip of file.asset.animations) {
    const bound = bindClip(clip, file.asset.scene, skin.root, bones, unmatched);
    const name = getUniqueClipName(skin, clip.name || fileName);

    if (bound === null) notes.push(`The clip "${clip.name}" of "${fileName}" animates none of the bones of the model and is skipped.`);
    else if (bakeClip(skin, bound, name, notes)) added++;
  }

  if (unmatched.size > 0) notes.push(`"${fileName}" animates nodes that are not bones of the model, ignored: ${formatNames([...unmatched])}.`);
  if (added === 0) throw new Error(`No clip of "${fileName}" could be added. ${[...file.notes, ...notes].join(' ')}`);

  removeNote(model.notes, bindPoseNote);
  model.notes.push(`${added} clip${added === 1 ? '' : 's'} added from "${fileName}".`, ...file.notes, ...notes);
  model.resourceUrls.push(...file.asset.urls);

  return added;
}

function removeNote(notes: string[], note: string): void {
  const index = notes.indexOf(note);

  if (index !== -1) notes.splice(index, 1);
}

/**
 * Maps the names of the bones, as they are and normalized, to the names of the bones. The first bone wins when normalized names collide.
 */
function createBoneNames(skeleton: Skeleton): BoneNames {
  const names: BoneNames = { exact: new Map(), normalized: new Map() };

  for (const bone of skeleton.bones) {
    const key = normalizeBoneName(bone.name);

    names.exact.set(bone.name, bone.name);

    if (!names.normalized.has(key)) names.normalized.set(key, bone.name);
  }

  return names;
}

/**
 * Lowercase name without namespaces (`Armature|`, `rig:`), the Mixamo prefix and separators, so that `mixamorig:LeftArm`, `mixamorigLeftArm`
 * and `left_arm` match.
 */
function normalizeBoneName(name: string): string {
  return name.toLowerCase().replace(/^.*[|:]/, '').replace(/^mixamorig\d*/, '').replace(/[^a-z0-9]/g, '');
}

/**
 * Returns a copy of `clip` whose tracks target the bones of the model, or null when no track does. `source` is the scene of the file, where
 * the rest offsets of the animated nodes are read; the names of the nodes that are not bones of the model are added to `unmatched`.
 */
function bindClip(clip: AnimationClip, source: Object3D, root: Object3D, bones: BoneNames, unmatched: Set<string>): AnimationClip | null {
  const tracks: KeyframeTrack[] = [];

  for (const track of clip.tracks) {
    const parsed = PropertyBinding.parseTrackName(track.name);
    const nodeName = parsed.nodeName;
    const bone = bones.exact.get(nodeName) ?? bones.normalized.get(normalizeBoneName(nodeName));

    if (bone === undefined) {
      unmatched.add(nodeName);
      continue;
    }

    const bound = track.clone();

    bound.name = `${bone}.${parsed.propertyName}`;

    if (parsed.propertyName === 'position') scaleTrack(bound, getOffsetScale(source, nodeName, root, bone));

    tracks.push(bound);
  }

  if (tracks.length === 0) return null;

  return new AnimationClip(clip.name, clip.duration, tracks, clip.blendMode);
}

/**
 * Ratio between the rest offset of a bone in the model and of the node that animates it in the file: 1 when either is zero.
 */
function getOffsetScale(source: Object3D, nodeName: string, root: Object3D, boneName: string): number {
  const node = PropertyBinding.findNode(source, nodeName) as Object3D | null;
  const bone = PropertyBinding.findNode(root, boneName) as Object3D | null;
  const sourceLength = node?.position.length() ?? 0;
  const targetLength = bone?.position.length() ?? 0;

  return sourceLength > minOffset && targetLength > minOffset ? targetLength / sourceLength : 1;
}

function scaleTrack(track: KeyframeTrack, scale: number): void {
  if (scale === 1) return;

  const values = track.values;

  for (let i = 0; i < values.length; i++) values[i] *= scale;
}

/**
 * Formats `name` as the clip list shows it, with a number when another clip already has that name.
 */
function getUniqueClipName(skin: SkinData, name: string): string {
  const formatted = formatClipName(name);

  if (!skin.clipNames.includes(formatted)) return formatted;

  let index = 2;

  while (skin.clipNames.includes(`${formatted} ${index}`)) index++;

  return `${formatted} ${index}`;
}

function formatNames(names: string[]): string {
  const shown = names.slice(0, maxListedNames).map((name) => `"${name}"`).join(', ');

  return names.length > maxListedNames ? `${shown} and ${names.length - maxListedNames} more` : shown;
}

function createMorphData(asset: Asset, geometry: BufferGeometry, notes: string[]): MorphData | null {
  const targetsCount = geometry.morphAttributes['position']?.length ?? 0;

  if (targetsCount === 0) return null;

  for (const clip of asset.animations) {
    const track = findMorphTrack(clip);

    if (track === undefined) continue;

    if (track.getInterpolation() !== InterpolateLinear) {
      notes.push('The morph animation does not use linear interpolation: the morph targets are not animated.');

      return null;
    }

    return { targetsCount, duration: clip.duration, interpolant: createInterpolant(track) };
  }

  notes.push('The mesh has morph targets but no morph animation: they are not animated.');

  return null;
}

function findMorphTrack(clip: AnimationClip): KeyframeTrack | undefined {
  return clip.tracks.find((track) => track.name.endsWith('.morphTargetInfluences'));
}

/**
 * Merges the geometries into one indexed geometry with plain, non-interleaved attributes and no groups, as the simplifier needs.
 */
function prepareGeometry(geometries: BufferGeometry[], notes: string[]): BufferGeometry {
  const common = getCommonAttributes(geometries);
  const dropped = new Set<string>();
  let hadGroups = false;
  let hadNoIndex = false;

  for (let i = 0; i < geometries.length; i++) {
    let geometry = geometries[i];

    for (const name of Object.keys(geometry.attributes)) {
      if (common.includes(name)) geometry.setAttribute(name, toPlainAttribute(geometry.getAttribute(name), name));
      else {
        geometry.deleteAttribute(name);
        dropped.add(name);
      }
    }

    if (geometries.length > 1 && Object.keys(geometry.morphAttributes).length > 0) {
      geometry.morphAttributes = {};
      dropped.add('morph targets');
    }

    const morphs = geometry.morphAttributes as Record<string, AnyAttribute[] | undefined>;

    for (const name of Object.keys(morphs)) morphs[name] = morphs[name]?.map((target) => toPlainAttribute(target, name));

    hadGroups ||= geometry.groups.length > 1;
    geometry.clearGroups();

    if (geometry.index === null) {
      hadNoIndex = true;
      geometry = mergeVertices(geometry);
    } else if (!(geometry.index.array instanceof Uint16Array) && !(geometry.index.array instanceof Uint32Array)) {
      geometry.setIndex(new BufferAttribute(Uint32Array.from(geometry.index.array), 1));
    }

    geometries[i] = geometry;
  }

  const geometry = geometries.length === 1 ? geometries[0] : (mergeGeometries(geometries, false) as BufferGeometry | null);

  if (geometry === null) throw new Error('The meshes of the file could not be merged into one geometry.');

  if (geometries.length > 1) notes.push(`${geometries.length} meshes are merged into one geometry.`);
  if (dropped.size > 0) notes.push(`Not shared by every mesh and removed: ${[...dropped].join(', ')}.`);
  if (hadGroups) notes.push('The material groups are removed: the playground draws one material per model.');
  if (hadNoIndex) notes.push('The geometry had no index: vertices with equal attributes were merged (mergeVertices).');

  if (!geometry.hasAttribute('normal')) {
    geometry.computeVertexNormals();
    notes.push('The geometry had no normals: they were computed.');
  }

  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return geometry;
}

function getCommonAttributes(geometries: BufferGeometry[]): string[] {
  return Object.keys(geometries[0].attributes).filter((name) => geometries.every((geometry) => geometry.hasAttribute(name)));
}

/**
 * Copies an attribute into a plain array: float components, denormalized, except the joint indices, which stay integers.
 */
function toPlainAttribute(attribute: AnyAttribute, name: string): BufferAttribute {
  const isInterleaved = (attribute as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute === true;
  const isSkinIndex = name === 'skinIndex';

  if (!isInterleaved && !attribute.normalized && (isSkinIndex || attribute.array instanceof Float32Array)) return attribute as BufferAttribute;

  const itemSize = attribute.itemSize;
  const count = attribute.count;
  const array = isSkinIndex ? new Uint16Array(count * itemSize) : new Float32Array(count * itemSize);

  for (let i = 0; i < count; i++) {
    for (let k = 0; k < itemSize; k++) array[i * itemSize + k] = attribute.getComponent(i, k);
  }

  return new BufferAttribute(array, itemSize);
}

/**
 * Applies the world matrix of a mesh to its geometry, morph targets included.
 */
function transformGeometry(geometry: BufferGeometry, matrix: Matrix4): BufferGeometry {
  const targets = geometry.morphAttributes['position'] ?? [];
  const linear = new Matrix3().setFromMatrix4(matrix);

  for (let i = 0; i < targets.length; i++) {
    const target = toPlainAttribute(targets[i], 'position');

    if (geometry.morphTargetsRelative) target.applyMatrix3(linear);
    else target.applyMatrix4(matrix);

    targets[i] = target;
  }

  const normals = geometry.morphAttributes['normal'] ?? [];
  const normalMatrix = new Matrix3().getNormalMatrix(matrix);

  for (let i = 0; i < normals.length; i++) normals[i] = toPlainAttribute(normals[i], 'normal').applyMatrix3(normalMatrix);

  return geometry.applyMatrix4(matrix);
}

/**
 * Moves the model so that its lowest point is at 0 and, when `height` is positive, scales it to that height. Morph targets follow.
 */
function placeOnGround(geometry: BufferGeometry, height: number): void {
  geometry.computeBoundingBox();

  const box = geometry.boundingBox!;
  const scale = height > 0 ? height / (box.max.y - box.min.y) : 1;
  const offset = -box.min.y * scale;

  scaleAttribute(geometry.getAttribute('position') as BufferAttribute, scale, offset);

  for (const target of geometry.morphAttributes['position'] ?? []) {
    scaleAttribute(target as BufferAttribute, scale, geometry.morphTargetsRelative ? 0 : offset);
  }

  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
}

function scaleAttribute(attribute: BufferAttribute, scale: number, offsetY: number): void {
  const array = attribute.array;

  for (let i = 0; i < array.length; i += 3) {
    array[i] *= scale;
    array[i + 1] = array[i + 1] * scale + offsetY;
    array[i + 2] *= scale;
  }

  attribute.needsUpdate = true;
}

function findMeshes(root: Object3D): Mesh[] {
  const meshes = collectMeshes(root);

  if (meshes.length === 0) throw new Error('The file has no mesh. If it holds only clips, show a skinned model and add them with the + button next to its clip list.');

  return meshes;
}

function collectMeshes(root: Object3D): Mesh[] {
  const meshes: Mesh[] = [];

  root.traverse((object) => {
    if ((object as { isMesh?: boolean }).isMesh === true) meshes.push(object as Mesh);
  });

  return meshes;
}

function isSkinnedMesh(mesh: Mesh): mesh is SkinnedMesh {
  return (mesh as { isSkinnedMesh?: boolean }).isSkinnedMesh === true;
}

function createInterpolant(track: KeyframeTrack): Interpolant {
  const size = track.getValueSize();

  return new LinearInterpolant(track.times, track.values, size, new Float32Array(size));
}

function formatClipName(name: string): string {
  return name.replace(/_Loop$/, '').replace(/_Fwd$/, '').replace(/_/g, ' ');
}

function getFileLabel(fileName: string): string {
  const name = fileName.replace(/\.[^.]+$/, '');

  return name.length > maxLabelLength ? `${name.slice(0, maxLabelLength - 1)}…` : name;
}

/**
 * Ids of a model opened from a file: `name` is unique in the session and keys its settings, its tab and its history.
 */
function createFileIds(): { id: number; name: ModelId } {
  const id = nextId++;

  return { id, name: `file-${id}` };
}
