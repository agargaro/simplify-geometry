import type { Texture } from 'three';
import { computeDefaultLevels } from './DefaultLevels.js';
import type { Model } from './Models.js';
import type { PoppingMeter, PoppingTransition } from './PoppingMeter.js';
import { pixelErrorRange, type LevelFlags, type ModelSettings } from './Settings.js';
import { disposeLOD, getTriangles, simplifyGeometry, type GeometryLOD } from './Simplification.js';
import { getThresholds, getUsedLevels } from './Thresholds.js';

export interface TuneInput {
  model: Model;
  /** Settings the search starts from; they are not changed. */
  modelSettings: ModelSettings;
  meter: PoppingMeter;
  environment: Texture | null;
  fov: number;
  viewportHeight: number;
  clip: number;
  /** Reports the progress and lets the page draw before the next step. */
  onProgress: (text: string) => Promise<void>;
}

export interface TuneResult {
  /** The best settings found, or the starting ones with their best Max error when nothing was better. */
  settings: ModelSettings;
  /** Popping of every switch of `settings`, in pixels. */
  popping: number[];
  /** Triangles per instance of a crowd with `settings`, and with the starting settings at their own Max error. */
  cost: number;
  startCost: number;
  /** Whether some switch pops more than the budget even at the smallest Max error. */
  isOverBudget: boolean;
  /** Whether the starting levels were kept, only with a new Max error, because no candidate drew fewer triangles. */
  isStart: boolean;
  /** The knobs changed, in words. */
  changes: string[];
}

interface Knob {
  label: string;
  isOn: (state: TuneState) => boolean;
  toggle: (state: TuneState) => TuneState;
}

/**
 * What the search changes: the attribute weights, the seam protection and the flags of the levels, which are computed again as the
 * default levels.
 */
interface TuneState {
  weights: Record<string, number>;
  permissive: boolean;
  protectNormalSeams: boolean;
  protectUvSeams: boolean;
}

interface Evaluation {
  settings: ModelSettings;
  popping: number[];
  cost: number;
  isFeasible: boolean;
}

/** Instances of the crowd measured by the cost go from filling the viewport height down to this many pixels tall. */
const minCrowdPixels = 4;
const bisectionSteps = 6;
/** Weights tried for the attributes of the model, when they are on. */
const tunedWeights: Record<string, number> = { normal: 0.5, uv: 1, color: 0.5, skinWeight: 1 };

/**
 * Returns the switches between consecutive used levels that happen while the model fits in the viewport, with their size on screen.
 */
export function getPoppingTransitions(lod: GeometryLOD, thresholds: number[], used: boolean[], viewportHeight: number): PoppingTransition[] {
  const transitions: PoppingTransition[] = [];
  let from = 0;

  for (let to = 1; to < lod.levels.length; to++) {
    if (!used[to - 1]) continue;

    if (thresholds[to - 1] <= 1) transitions.push({ from, to, size: thresholds[to - 1] * viewportHeight });

    from = to;
  }

  return transitions;
}

/**
 * Searches the settings that draw the fewest triangles in a crowd while no switch pops more than `maxPopping` pixels. Every candidate
 * gets the default levels for its settings and the largest Max error that keeps the measured popping within the budget; the knobs (the
 * attribute weights, permissive and the seam protection) are switched one at a time and kept when they lower the cost.
 */
export async function tuneLevels(input: TuneInput): Promise<TuneResult> {
  const knobs = getKnobs(input.model);
  const start = await evaluateStart(input);
  let state = getStartState(input.modelSettings);
  let best = await evaluateState(input, state, `Measuring the defaults (1/${knobs.length + 1})…`);
  const changes: string[] = [];

  for (let i = 0; i < knobs.length; i++) {
    const knob = knobs[i];
    const next = knob.toggle(state);
    const evaluation = await evaluateState(input, next, `Trying ${knob.isOn(next) ? '' : 'no '}${knob.label} (${i + 2}/${knobs.length + 1})…`);

    if (!isBetter(evaluation, best)) continue;

    best = evaluation;
    state = next;
    changes.push(`${knob.label} ${knob.isOn(next) ? 'on' : 'off'}`);
  }

  const chosen = isBetter(best, start) ? best : start;

  const isStart = chosen === start;

  return { settings: chosen.settings, popping: chosen.popping, cost: chosen.cost, startCost: start.cost, isOverBudget: !chosen.isFeasible, isStart, changes: isStart ? [] : changes };
}

/**
 * Measures the popping of the switches of `lod` with `settings`.
 */
export function measurePopping(input: Pick<TuneInput, 'model' | 'meter' | 'environment' | 'fov' | 'viewportHeight' | 'clip'>, lod: GeometryLOD, transitions: PoppingTransition[]): number[] {
  const geometries = lod.levels.map((level) => level.geometry);
  const center = lod.levels[0].geometry.boundingSphere!.center;

  return input.meter.measure({ model: input.model, geometries, radius: lod.radius, center, fov: input.fov, viewportHeight: input.viewportHeight, transitions, clip: input.clip }, input.environment);
}

function getKnobs(model: Model): Knob[] {
  const knobs: Knob[] = [createFlagKnob('permissive', 'permissive')];

  for (const name of Object.keys(tunedWeights)) {
    if (model.geometry.hasAttribute(name)) knobs.push(createWeightKnob(name));
  }

  if (model.geometry.hasAttribute('normal')) knobs.push(createFlagKnob('protectNormalSeams', 'protect normal seams'));
  if (model.geometry.hasAttribute('uv')) knobs.push(createFlagKnob('protectUvSeams', 'protect UV seams'));

  return knobs;
}

function createFlagKnob(key: 'permissive' | 'protectNormalSeams' | 'protectUvSeams', label: string): Knob {
  return {
    label,
    isOn: (state) => state[key],
    toggle: (state) => ({ ...state, [key]: !state[key] })
  };
}

function createWeightKnob(name: string): Knob {
  const weight = tunedWeights[name];

  return {
    label: `${name} weight ${weight}`,
    isOn: (state) => (state.weights[name] ?? 0) > 0,
    toggle: (state) => ({ ...state, weights: { ...state.weights, [name]: (state.weights[name] ?? 0) > 0 ? 0 : weight } })
  };
}

function getStartState(modelSettings: ModelSettings): TuneState {
  return {
    weights: { ...modelSettings.attributeWeights },
    permissive: modelSettings.levels[0]?.permissive ?? true,
    protectNormalSeams: modelSettings.protectNormalSeams,
    protectUvSeams: modelSettings.protectUvSeams
  };
}

/**
 * Evaluates the starting levels as they are, with the largest Max error within the budget.
 */
async function evaluateStart(input: TuneInput): Promise<Evaluation> {
  await input.onProgress('Measuring the current levels…');

  return evaluateLevels(input, cloneSettings(input.modelSettings));
}

async function evaluateState(input: TuneInput, state: TuneState, progress: string): Promise<Evaluation> {
  await input.onProgress(progress);

  const settings = cloneSettings(input.modelSettings);
  const flags: Partial<LevelFlags> = { permissive: state.permissive };

  settings.attributeWeights = state.weights;
  settings.protectNormalSeams = state.protectNormalSeams;
  settings.protectUvSeams = state.protectUvSeams;
  settings.levels = computeDefaultLevels(input.model.geometry, settings, flags);
  settings.levelsPending = false;

  return evaluateLevels(input, settings);
}

/**
 * Simplifies the levels of `settings` and sets its Max error to the largest one whose switches stay within the popping budget, found by
 * bisection on a logarithmic scale. When even the smallest Max error pops too much, it keeps the smallest.
 */
function evaluateLevels(input: TuneInput, settings: ModelSettings): Evaluation {
  const lod = simplifyGeometry(input.model.geometry, settings.levels, settings);

  try {
    return findLargestPixelError(input, lod, settings);
  } finally {
    disposeLOD(lod, input.model.geometry);
  }
}

function findLargestPixelError(input: TuneInput, lod: GeometryLOD, settings: ModelSettings): Evaluation {
  let low = measureAt(input, lod, settings, pixelErrorRange[0]);

  if (!low.isFeasible) return low;

  let high = measureAt(input, lod, settings, pixelErrorRange[1]);

  if (high.isFeasible) return high;

  for (let i = 0; i < bisectionSteps; i++) {
    const middle = roundPixelError(Math.sqrt(low.settings.pixelError * high.settings.pixelError));
    const evaluation = measureAt(input, lod, settings, middle);

    if (evaluation.isFeasible) low = evaluation;
    else high = evaluation;
  }

  return low;
}

function measureAt(input: TuneInput, lod: GeometryLOD, settings: ModelSettings, pixelError: number): Evaluation {
  const tuned = { ...settings, pixelError };
  const thresholds = getThresholds(lod, tuned.levels, tuned, input.viewportHeight);
  const used = getUsedLevels(thresholds, tuned);
  const popping = measurePopping(input, lod, getPoppingTransitions(lod, thresholds, used, input.viewportHeight));

  return { settings: tuned, popping, cost: getCrowdCost(lod, thresholds, used, input.viewportHeight), isFeasible: popping.every((value) => value <= settings.maxPopping) };
}

/**
 * Average triangles drawn per instance in a crowd spread evenly on the ground, from instances as tall as the viewport to instances
 * `minCrowdPixels` tall. On even ground the instances between two screen sizes are proportional to the difference of their inverse squares.
 */
function getCrowdCost(lod: GeometryLOD, thresholds: number[], used: boolean[], viewportHeight: number): number {
  const minSize = minCrowdPixels / viewportHeight;
  const total = 1 / (minSize * minSize) - 1;
  let upper = 1;
  let level = 0;
  let cost = 0;

  for (let i = 1; i < lod.levels.length; i++) {
    if (!used[i - 1]) continue;

    const size = Math.min(Math.max(thresholds[i - 1], minSize), upper);

    cost += getTriangles(lod.levels[level].geometry) * (1 / (size * size) - 1 / (upper * upper));
    upper = size;
    level = i;
  }

  cost += getTriangles(lod.levels[level].geometry) * (1 / (minSize * minSize) - 1 / (upper * upper));

  return cost / total;
}

/**
 * A feasible evaluation beats an infeasible one; between two feasible ones the cheaper wins, between two infeasible ones the one that
 * pops less.
 */
function isBetter(candidate: Evaluation, best: Evaluation): boolean {
  if (candidate.isFeasible !== best.isFeasible) return candidate.isFeasible;
  if (candidate.isFeasible) return candidate.cost < best.cost;

  return Math.max(...candidate.popping) < Math.max(...best.popping);
}

function cloneSettings(settings: ModelSettings): ModelSettings {
  return structuredClone(settings);
}

function roundPixelError(value: number): number {
  return Number(value.toPrecision(2));
}
