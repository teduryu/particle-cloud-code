import {
  COLOR_BLUE_RGB,
  COLOR_CYAN_RGB,
  COLOR_DEEP_BLUE_RGB,
  COLOR_DEEP_CYAN_RGB,
  computeZoneModulation,
  DEFAULT_RAMP_MS,
  DEFAULT_CHROMA_DEPTH,
  DEFAULT_SLOT_DURATION_MS,
} from '../core/modem.ts';
import { EncodedMessage } from '../core/protocol.ts';
import { sampleModField, TOTAL_ZONES } from '../core/zones.ts';
import { ROI_SIZE } from '../decoder/cvPipeline.ts';

/**
 * Deterministic simulator of a phone camera filming the cloud on another phone's screen.
 *
 * Models real-world iPhone-to-iPhone optical impairments on a 128x128 RGBA camera ROI:
 * - Exact 3D projective tilt homography (true circle-center shift + keystone foreshortening)
 * - Image-space camera roll drift (applied prior to tilt homography, matching physical 3D order)
 * - CMOS rolling shutter readout skew across image rows (10-30 ms)
 * - Boxcar camera exposure integration / asynchronous slot frame-mixing (16.7-33.3 ms, unbiased signed time)
 * - Linear-light Beer-Lambert particle sand density, defocus blur, and additive glare + soft shoulder
 * - Night Shift / warm tungsten AWB gain matrix + optional warm ambient glass veil
 * - Independent per-channel RGGB photon shot noise + independent per-channel sensor read noise
 * - Reflections (window, ceiling light, room) that drift over the glass, auto-exposure and clipping
 * - Zero-allocation scratch buffer reuse for fast multi-trial benchmarks
 */

export interface OpticalChannelParams {
  rotationDeg: number;        // 0..360 initial in-plane pattern rotation
  tiltDeg: number;            // 0..85 out-of-plane 3D tilt angle
  tiltAxisDeg: number;        // 0..180 tilt axis orientation
  tremorPx: number;           // max handheld translational shift in px (e.g. 0..8)
  noiseSigma: number;         // 0..25 (8-bit independent per-channel Gaussian sensor read noise)
  nightShift: number;         // 0..1 (1 = heavy Night Shift warm tint)
  glareIntensity: number;     // 0..1 (localized specular reflection spot)
  chromaDepth: number;        // 0..1
  lumAssist: number;          // 0..0.04
  theme: 'light' | 'dark';
  slotDurationMs: number;

  projectiveTilt: boolean;
  focalRatio: number;         // Z / R >= 1.05 (typical phone: 2.2-3.0)
  rollingShutterMs: number;   // CMOS readout skew across ROI height in ms (12-24 ms)
  exposureMs: number;         // Shutter integration window in ms (16.7-33.3 ms)
  exposureSamples: number;    // Midpoint quadrature samples across exposureMs (>= 1)
  particleSand: boolean;      // Linear-light Beer-Lambert sand + curl filament density
  coverageFloor: number;      // Minimum particle mist coverage floor in [0, 1]
  blurSigmaPx: number;        // Linear-light separable Gaussian defocus blur sigma in px
  glareRadiusPx: number;      // Glare Gaussian radius in px (> 0)
  glareSoftCap: number;       // Soft tone-mapping ceiling (e.g. 238 for non-clipped glare, 255 for hard)
  rollDriftDegPerSec: number; // Continuous handheld image-space camera roll drift in deg/sec
  shotNoiseScale: number;     // Independent per-channel sqrt(Y) photon shot noise scale
  awbWarmShift: number;       // Warm tungsten AWB gain imbalance (0..1)
  ambientWarmVeil: number;    // Warm indoor ambient glass reflection veil (0..0.4, R > G > B)
  awbDriftAmp?: number;       // Time-varying sinusoidal AE/AWB drift amplitude (0..0.5)
  flickerAmp?: number;        // 50/60 Hz indoor ambient flicker amplitude (0..0.15)
  chromaSubsample420?: boolean; // Simulate YUV 4:2:0 2x2 chroma subsampling
  orbRadius: number;            // Orb radius as a fraction of the ROI side (0.39 = well framed)
  exposureGain: number;         // Auto-exposure gain applied in linear light before clipping
  reflection: 'none' | 'window' | 'tube' | 'room'; // Structured reflection drifting over the glass
  deskBackground: boolean;      // Dark desk visible beyond the phone's screen edges
}

export interface SimulatedFrameMeta {
  /** Projected image-space position of canonical orb center (u=0, v=0) in ROI pixels. */
  trueOriginPx: [number, number];
  /** Geometric ellipse midpoint in ROI pixels (differs from trueOriginPx under projective tilt). */
  ellipseMidpointPx: [number, number];
  /** Glare hotspot center in ROI pixels. */
  glareCenterPx: [number, number];
  /** Effective pattern rotation angle in degrees. */
  rotationDegEffective: number;
}

export interface SimulatorScratch {
  size: number;
  rgbLin: Float32Array;
  blurTmp: Float32Array;
  bandMods: Float32Array[];
  modTmp: Float32Array<ArrayBuffer>;
  cachedBlurSigma: number;
  cachedBlurKernel: Float32Array;
}

export function createSimulatorScratch(size = ROI_SIZE): SimulatorScratch {
  const bandMods: Float32Array[] = new Array(16);
  for (let i = 0; i < 16; i++) {
    bandMods[i] = new Float32Array(TOTAL_ZONES);
  }
  return {
    size,
    rgbLin: new Float32Array(size * size * 3),
    blurTmp: new Float32Array(size * size * 3),
    bandMods,
    modTmp: new Float32Array(TOTAL_ZONES),
    cachedBlurSigma: -1,
    cachedBlurKernel: new Float32Array(1),
  };
}

export const DEFAULT_CHANNEL_PARAMS: OpticalChannelParams = {
  rotationDeg: 0,
  tiltDeg: 0,
  tiltAxisDeg: 25,
  tremorPx: 2.0,
  noiseSigma: 6.0,
  nightShift: 0.0,
  glareIntensity: 0.0,
  chromaDepth: DEFAULT_CHROMA_DEPTH,
  lumAssist: 0.0,
  theme: 'light',
  slotDurationMs: DEFAULT_SLOT_DURATION_MS,
  projectiveTilt: false,
  focalRatio: 2.5,
  rollingShutterMs: 0,
  exposureMs: 0,
  exposureSamples: 4,
  particleSand: false,
  coverageFloor: 0.72,
  blurSigmaPx: 0,
  glareRadiusPx: 9,
  glareSoftCap: 255,
  rollDriftDegPerSec: 0,
  shotNoiseScale: 0,
  awbWarmShift: 0,
  ambientWarmVeil: 0,
  awbDriftAmp: 0,
  flickerAmp: 0,
  chromaSubsample420: false,
  orbRadius: 0.39,
  exposureGain: 1,
  reflection: 'none',
  deskBackground: false,
};

export interface BenchmarkPreset {
  id: string;
  label: string;
  fps: number;
  maxSeconds: number;
  frameJitterMs?: number;
  params: Partial<OpticalChannelParams>;
}

/**
 * Benchmark presets covering ideal baseline through severe real-world impairments.
 */
export const REALISTIC_BENCHMARK_PRESETS: readonly BenchmarkPreset[] = [
  {
    id: 'clean_baseline',
    label: 'Clean Reference (0° tilt, 30fps)',
    fps: 30,
    maxSeconds: 6,
    params: {
      rotationDeg: 45,
      tiltDeg: 0,
      tremorPx: 1.0,
      noiseSigma: 4.0,
      theme: 'light',
    },
  },
  {
    id: 'handheld_realistic_30fps',
    label: 'Realistic Handheld (15° proj tilt, 16ms RS, 20ms exp, sand, blur)',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 132,
      tiltDeg: 15,
      tiltAxisDeg: 35,
      projectiveTilt: true,
      focalRatio: 2.5,
      rollingShutterMs: 16,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.75,
      blurSigmaPx: 0.7,
      tremorPx: 3.0,
      rollDriftDegPerSec: 2.0,
      noiseSigma: 5.5,
      shotNoiseScale: 0.6,
      theme: 'light',
    },
  },
  {
    id: 'steep_tilt_30deg',
    label: 'Steep Projective Tilt 30° (Z/R=2.5, RS+exp+sand)',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 75,
      tiltDeg: 30,
      tiltAxisDeg: 20,
      projectiveTilt: true,
      focalRatio: 2.5,
      rollingShutterMs: 16,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.75,
      blurSigmaPx: 0.6,
      tremorPx: 2.5,
      noiseSigma: 5.0,
      shotNoiseScale: 0.5,
      theme: 'light',
    },
  },
  {
    id: 'steep_tilt_35deg',
    label: 'Extreme Projective Tilt 35° (Z/R=2.3, affine center-shift stress)',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 210,
      tiltDeg: 35,
      tiltAxisDeg: 55,
      projectiveTilt: true,
      focalRatio: 2.3,
      rollingShutterMs: 16,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.72,
      blurSigmaPx: 0.7,
      tremorPx: 3.0,
      noiseSigma: 5.5,
      shotNoiseScale: 0.6,
      theme: 'light',
    },
  },
  {
    id: 'soft_specular_glare',
    label: 'Broad Soft Specular Glare (non-clipped shoulder, 22px radius)',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 110,
      tiltDeg: 15,
      tiltAxisDeg: 30,
      projectiveTilt: true,
      rollingShutterMs: 14,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.75,
      glareIntensity: 0.85,
      glareRadiusPx: 22,
      glareSoftCap: 238,
      tremorPx: 2.5,
      noiseSigma: 5.0,
      theme: 'light',
    },
  },
  {
    id: 'heavy_night_shift_awb',
    label: 'Heavy Night Shift + Warm Tungsten AWB + Warm Glass Veil (Light Mode)',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 295,
      tiltDeg: 12,
      projectiveTilt: true,
      rollingShutterMs: 14,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.75,
      nightShift: 0.85,
      awbWarmShift: 0.65,
      ambientWarmVeil: 0.16,
      tremorPx: 2.5,
      noiseSigma: 5.0,
      theme: 'light',
    },
  },
  {
    id: 'indoor_dim_33ms_exposure',
    label: 'Indoor Dim 33.3ms Exposure + 24ms RS + High Noise',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 165,
      tiltDeg: 18,
      projectiveTilt: true,
      rollingShutterMs: 24,
      exposureMs: 33.33,
      exposureSamples: 5,
      particleSand: true,
      coverageFloor: 0.72,
      blurSigmaPx: 0.9,
      tremorPx: 3.5,
      noiseSigma: 9.0,
      shotNoiseScale: 1.0,
      theme: 'dark',
    },
  },
  {
    id: 'combined_stress_handheld',
    label: 'Combined Stress (25° proj tilt + glare + Night Shift + tremor + roll)',
    fps: 30,
    maxSeconds: 10,
    params: {
      rotationDeg: 35,
      tiltDeg: 25,
      tiltAxisDeg: 40,
      projectiveTilt: true,
      focalRatio: 2.5,
      rollingShutterMs: 18,
      exposureMs: 25,
      particleSand: true,
      coverageFloor: 0.72,
      blurSigmaPx: 0.8,
      glareIntensity: 0.65,
      glareRadiusPx: 18,
      glareSoftCap: 240,
      nightShift: 0.55,
      awbWarmShift: 0.35,
      ambientWarmVeil: 0.08,
      tremorPx: 4.5,
      rollDriftDegPerSec: 4.0,
      noiseSigma: 7.0,
      shotNoiseScale: 0.8,
      theme: 'light',
    },
  },
  {
    id: 'iphone_60fps',
    label: 'Handheld 60fps (drifting white balance, 50 Hz flicker, 4:2:0 video, timing jitter)',
    fps: 60,
    maxSeconds: 8,
    frameJitterMs: 2.5,
    params: {
      rotationDeg: 352,
      tiltDeg: 15,
      tiltAxisDeg: 30,
      projectiveTilt: true,
      focalRatio: 3,
      rollingShutterMs: 10,
      exposureMs: 16.7,
      particleSand: true,
      coverageFloor: 0.75,
      blurSigmaPx: 0.7,
      tremorPx: 2.5,
      rollDriftDegPerSec: 1.5,
      noiseSigma: 5.5,
      shotNoiseScale: 0.6,
      awbDriftAmp: 0.25,
      flickerAmp: 0.04,
      chromaSubsample420: true,
      theme: 'light',
    },
  },
  {
    id: 'reflection_window',
    label: 'Bright window reflected in the glass, drifting',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 132,
      tiltDeg: 15,
      tiltAxisDeg: 35,
      projectiveTilt: true,
      focalRatio: 2.5,
      rollingShutterMs: 16,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.75,
      blurSigmaPx: 0.7,
      tremorPx: 3.0,
      noiseSigma: 5.5,
      shotNoiseScale: 0.6,
      reflection: 'window',
      exposureGain: 0.66,
      theme: 'light',
    },
  },
  {
    id: 'reflection_tube',
    label: 'Ceiling light reflected in the glass, clipping, drifting',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 132,
      tiltDeg: 15,
      tiltAxisDeg: 35,
      projectiveTilt: true,
      focalRatio: 2.5,
      rollingShutterMs: 16,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.75,
      blurSigmaPx: 0.7,
      tremorPx: 3.0,
      noiseSigma: 5.5,
      shotNoiseScale: 0.6,
      reflection: 'tube',
      exposureGain: 0.9,
      theme: 'light',
    },
  },
  {
    id: 'reflection_room',
    label: 'Textured room reflected over the whole glass',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 132,
      tiltDeg: 15,
      tiltAxisDeg: 35,
      projectiveTilt: true,
      focalRatio: 2.5,
      rollingShutterMs: 16,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.75,
      blurSigmaPx: 0.7,
      tremorPx: 3.0,
      noiseSigma: 5.5,
      shotNoiseScale: 0.6,
      reflection: 'room',
      exposureGain: 0.8,
      theme: 'light',
    },
  },
  {
    id: 'far_on_desk',
    label: 'Far away, dark desk around the phone',
    fps: 30,
    maxSeconds: 8,
    params: {
      rotationDeg: 132,
      tiltDeg: 15,
      tiltAxisDeg: 35,
      projectiveTilt: true,
      focalRatio: 2.5,
      rollingShutterMs: 16,
      exposureMs: 20,
      particleSand: true,
      coverageFloor: 0.75,
      blurSigmaPx: 0.7,
      tremorPx: 3.0,
      noiseSigma: 5.5,
      shotNoiseScale: 0.6,
      orbRadius: 0.24,
      deskBackground: true,
      theme: 'light',
    },
  },
];

// Fast IEC 61966-2-1 sRGB <-> Linear LUTs (eliminates millions of Math.pow calls in CI sweeps)
const SRGB_LUT_SIZE = 1024;
const SRGB_TO_LIN_LUT = new Float32Array(SRGB_LUT_SIZE + 1);
const LIN_TO_SRGB_LUT = new Float32Array(SRGB_LUT_SIZE + 1);
for (let i = 0; i <= SRGB_LUT_SIZE; i++) {
  const x = i / SRGB_LUT_SIZE;
  SRGB_TO_LIN_LUT[i] = x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  LIN_TO_SRGB_LUT[i] = x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

function srgbToLinear(s: number): number {
  if (s <= 0) return 0;
  if (s >= 1) return 1;
  return SRGB_TO_LIN_LUT[(s * SRGB_LUT_SIZE + 0.5) | 0];
}

function linearToSrgb(l: number): number {
  if (l <= 0) return 0;
  if (l >= 1) return 1;
  return LIN_TO_SRGB_LUT[(l * SRGB_LUT_SIZE + 0.5) | 0];
}

// Precomputed linear constants for v5.0 audited MID & DEEP cores (synced with modem.ts & particleOrb.ts Pass 4)
const MID_PLUS_LIN: readonly [number, number, number] = [
  srgbToLinear(COLOR_BLUE_RGB[0]),
  srgbToLinear(COLOR_BLUE_RGB[1]),
  srgbToLinear(COLOR_BLUE_RGB[2]),
];
const MID_MINUS_LIN: readonly [number, number, number] = [
  srgbToLinear(COLOR_CYAN_RGB[0]),
  srgbToLinear(COLOR_CYAN_RGB[1]),
  srgbToLinear(COLOR_CYAN_RGB[2]),
];
const DEEP_PLUS_LIN: readonly [number, number, number] = [
  srgbToLinear(COLOR_DEEP_BLUE_RGB[0]),
  srgbToLinear(COLOR_DEEP_BLUE_RGB[1]),
  srgbToLinear(COLOR_DEEP_BLUE_RGB[2]),
];
const DEEP_MINUS_LIN: readonly [number, number, number] = [
  srgbToLinear(COLOR_DEEP_CYAN_RGB[0]),
  srgbToLinear(COLOR_DEEP_CYAN_RGB[1]),
  srgbToLinear(COLOR_DEEP_CYAN_RGB[2]),
];

function gaussianRand(rng: () => number): number {
  const u1 = Math.max(1e-6, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function sandHash(x: number, y: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/**
 * Compute time-averaged zone modulation over a boxcar shutter window [tCenter - exp/2, tCenter + exp/2].
 * Supports signed timestamps without clamping at t = 0.
 */
function computeExposureAveragedModulation(
  msg: EncodedMessage,
  tCenterMs: number,
  slotDurationMs: number,
  exposureMs: number,
  samples: number,
  out: Float32Array,
  modTmp: Float32Array<ArrayBuffer>
): void {
  out.fill(0);
  const n = exposureMs > 0 ? samples : 1;
  const invN = 1 / n;
  for (let s = 0; s < n; s++) {
    const frac = n === 1 ? 0 : (s + 0.5) / n - 0.5;
    const t = tCenterMs + frac * exposureMs;
    computeZoneModulation(msg.slotStates, t, slotDurationMs, DEFAULT_RAMP_MS, modTmp);
    for (let z = 0; z < TOTAL_ZONES; z++) {
      out[z] += modTmp[z] * invN;
    }
  }
}

/**
 * Linear-light separable Gaussian blur on a float RGB buffer (size x size x 3).
 */
function applySeparableBlur(
  buf: Float32Array,
  size: number,
  sigma: number,
  scratch: SimulatorScratch
): void {
  if (sigma <= 0.05) return;
  const radius = Math.min(6, Math.max(1, Math.ceil(sigma * 2.5)));
  let kernel = scratch.cachedBlurKernel;
  if (scratch.cachedBlurSigma !== sigma || kernel.length !== radius * 2 + 1) {
    kernel = new Float32Array(radius * 2 + 1);
    let sum = 0;
    const inv2s2 = 1 / (2 * sigma * sigma);
    for (let k = -radius; k <= radius; k++) {
      const w = Math.exp(-k * k * inv2s2);
      kernel[k + radius] = w;
      sum += w;
    }
    for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;
    scratch.cachedBlurSigma = sigma;
    scratch.cachedBlurKernel = kernel;
  }

  const tmp = scratch.blurTmp;

  // Horizontal pass
  for (let y = 0; y < size; y++) {
    const rowOff = y * size * 3;
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = Math.max(0, Math.min(size - 1, x + k));
        const w = kernel[k + radius];
        const idx = rowOff + sx * 3;
        r += buf[idx] * w;
        g += buf[idx + 1] * w;
        b += buf[idx + 2] * w;
      }
      const outIdx = rowOff + x * 3;
      tmp[outIdx] = r;
      tmp[outIdx + 1] = g;
      tmp[outIdx + 2] = b;
    }
  }

  // Vertical pass
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = Math.max(0, Math.min(size - 1, y + k));
        const w = kernel[k + radius];
        const idx = (sy * size + x) * 3;
        r += tmp[idx] * w;
        g += tmp[idx + 1] * w;
        b += tmp[idx + 2] * w;
      }
      const outIdx = (y * size + x) * 3;
      buf[outIdx] = r;
      buf[outIdx + 1] = g;
      buf[outIdx + 2] = b;
    }
  }
}

const smoothEdge = (x: number): number => {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
};

/** Linear-light reflection added at (x, y) px from the orb centre; it sways against the orb. */
function reflectionAt(
  kind: OpticalChannelParams['reflection'],
  x: number,
  y: number,
  timeMs: number,
  out: [number, number, number]
): void {
  const u = x - 6 * Math.sin(timeMs * 0.0021);
  const v = y - 5 * Math.cos(timeMs * 0.0017);
  if (kind === 'window') {
    const k =
      smoothEdge((22 - Math.abs(u - 18)) / 3) *
      smoothEdge((26 - Math.abs(v + 12)) / 3) *
      (Math.abs(u - 18) < 1.5 ? 0.3 : 1);
    out[0] = 0.45 * k;
    out[1] = 0.47 * k;
    out[2] = 0.5 * k;
  } else if (kind === 'tube') {
    const k = smoothEdge((8 - Math.abs(u * 0.5 + v * 0.866 + 8)) / 3);
    out[0] = 2 * k;
    out[1] = 1.95 * k;
    out[2] = 1.8 * k;
  } else {
    const k = (0.5 + 0.5 * Math.sin(u * 0.11 + 1)) * (0.5 + 0.5 * Math.sin(v * 0.09 + 0.5));
    const c = 0.5 + 0.5 * Math.sin(u * 0.07 + v * 0.05);
    out[0] = 0.3 * k * (0.7 + 0.6 * c);
    out[1] = 0.28 * k;
    out[2] = 0.25 * k * (1.3 - 0.6 * c);
  }
}

/**
 * Synthesize a single degraded 128x128 RGBA camera frame at timestamp timeMs.
 * Optional `scratch` enables zero-allocation multi-trial sweeps; optional `outMeta` captures ground truth.
 */
export function synthesizeCameraFrame(
  msg: EncodedMessage,
  timeMs: number,
  params: Partial<OpticalChannelParams> = {},
  rng: () => number = Math.random,
  scratch?: SimulatorScratch,
  outMeta?: SimulatedFrameMeta
): Uint8ClampedArray {
  const p = { ...DEFAULT_CHANNEL_PARAMS, ...params };

  // Defensive parameter validation & clamping (prevents NaN / Infinity / div-by-zero)
  if (!Number.isFinite(p.slotDurationMs) || p.slotDurationMs <= 0) {
    throw new RangeError(`slotDurationMs must be > 0, got ${p.slotDurationMs}`);
  }
  const tiltDeg = Math.max(0, Math.min(85, Number.isFinite(p.tiltDeg) ? p.tiltDeg : 0));
  const dProj = Math.max(1.05, Number.isFinite(p.focalRatio) ? p.focalRatio : 2.5);
  const expSamples = Math.max(
    1,
    Math.round(Number.isFinite(p.exposureSamples) ? p.exposureSamples : 1)
  );
  const glareIntensity = Math.max(0, Math.min(1, Number.isFinite(p.glareIntensity) ? p.glareIntensity : 0));
  const glareRadiusPx = Number.isFinite(p.glareRadiusPx) && p.glareRadiusPx > 0 ? p.glareRadiusPx : 9;
  const glareSoftCapNorm = Math.max(0.5, Math.min(1.0, p.glareSoftCap / 255));
  const coverageFloor = Math.max(0, Math.min(1, Number.isFinite(p.coverageFloor) ? p.coverageFloor : 0.72));

  const size = ROI_SIZE;
  const buf = scratch && scratch.size === size ? scratch : createSimulatorScratch(size);
  const rgba = new Uint8ClampedArray(size * size * 4);
  const rgbLin = buf.rgbLin;

  // Quantize rolling shutter into 16 horizontal bands
  const rsBands = p.rollingShutterMs > 0 ? 16 : 1;
  for (let b = 0; b < rsBands; b++) {
    const bandFrac = rsBands === 1 ? 0 : (b + 0.5) / rsBands - 0.5;
    const tBand = timeMs + bandFrac * p.rollingShutterMs;
    computeExposureAveragedModulation(
      msg,
      tBand,
      p.slotDurationMs,
      p.exposureMs,
      expSamples,
      buf.bandMods[b],
      buf.modTmp
    );
  }

  // Simulated handheld tremor (smoothly drifting + small jitter)
  const dx = Math.sin(timeMs * 0.0045) * p.tremorPx + (rng() - 0.5) * p.tremorPx * 0.35;
  const dy = Math.cos(timeMs * 0.0038) * p.tremorPx + (rng() - 0.5) * p.tremorPx * 0.35;
  const cx = size * 0.5 + dx;
  const cy = size * 0.5 + dy;

  const baseR = size * p.orbRadius;
  const tiltRad = (tiltDeg * Math.PI) / 180;
  const cosT = Math.cos(tiltRad);
  const sinT = Math.sin(tiltRad);

  const a = baseR;
  const bAxis = baseR * cosT;

  // Image-space camera roll drift rotates the image frame BEFORE the tilt homography
  const cameraRollDeg = (p.rollDriftDegPerSec * timeMs) / 1000;
  const phi = ((p.tiltAxisDeg + cameraRollDeg) * Math.PI) / 180;
  const cosP = Math.cos(phi);
  const sinP = Math.sin(phi);
  const rotRad = (p.rotationDeg * Math.PI) / 180;

  const bgLinR = srgbToLinear((p.theme === 'dark' ? 12 : 252) / 255);
  const bgLinG = srgbToLinear((p.theme === 'dark' ? 15 : 252) / 255);
  const bgLinB = srgbToLinear((p.theme === 'dark' ? 22 : 252) / 255);

  // Glare hotspot position (top-right quadrant of orb)
  const gx = cx + baseR * 0.35;
  const gy = cy - baseR * 0.30;
  const inv2GlareSigma2 = 1 / (2 * glareRadiusPx * glareRadiusPx);

  // Compute ground-truth geometric ellipse midpoint vs projected (u=0,v=0) origin
  if (outMeta) {
    outMeta.trueOriginPx = [cx, cy];
    if (p.projectiveTilt && tiltDeg > 0.1) {
      // Forward endpoints along tilt minor axis v = +1 and v = -1:
      const yPlus = (dProj * cosT) / (dProj - sinT);
      const yMinus = (-dProj * cosT) / (dProj + sinT);
      const yMidNorm = 0.5 * (yPlus + yMinus);
      // Rotate back from tilt-axis frame to image coordinates
      outMeta.ellipseMidpointPx = [
        cx - sinP * yMidNorm * baseR,
        cy + cosP * yMidNorm * baseR,
      ];
    } else {
      outMeta.ellipseMidpointPx = [cx, cy];
    }
    outMeta.glareCenterPx = [gx, gy];
    outMeta.rotationDegEffective = p.rotationDeg + cameraRollDeg;
  }

  const refl: [number, number, number] = [0, 0, 0];
  for (let y = 0; y < size; y++) {
    const bandIdx = rsBands === 1 ? 0 : Math.min(rsBands - 1, Math.floor((y * rsBands) / size));
    const zoneMod = buf.bandMods[bandIdx];

    for (let x = 0; x < size; x++) {
      const rx = x - cx;
      const ry = y - cy;

      // Rotate into camera-rolled tilt-axis frame
      const tx = cosP * rx + sinP * ry;
      const ty = -sinP * rx + cosP * ry;

      let u: number;
      let v: number;
      if (p.projectiveTilt && tiltDeg > 0.1) {
        const xp = tx / baseR;
        const yp = ty / baseR;
        const denom = dProj * cosT + yp * sinT;
        if (denom <= 0.15) {
          u = 10;
          v = 10;
        } else {
          v = (dProj * yp) / denom;
          u = (xp * (dProj - v * sinT)) / dProj;
        }
      } else {
        u = tx / a;
        v = ty / bAxis;
      }

      const dist = Math.hypot(u, v);

      let lR = bgLinR;
      let lG = bgLinG;
      let lB = bgLinB;

      if (dist <= 1.04) {
        const modVal = sampleModField(zoneMod, u, v, rotRad);
        const tMod = Math.max(0, Math.min(1, 0.5 + 0.5 * modVal * p.chromaDepth));
        const lumMul = 1 + modVal * p.lumAssist;
        const crL = (MID_MINUS_LIN[0] + (MID_PLUS_LIN[0] - MID_MINUS_LIN[0]) * tMod) * lumMul;
        const cgL = (MID_MINUS_LIN[1] + (MID_PLUS_LIN[1] - MID_MINUS_LIN[1]) * tMod) * lumMul;
        const cbL = (MID_MINUS_LIN[2] + (MID_PLUS_LIN[2] - MID_MINUS_LIN[2]) * tMod) * lumMul;

        if (p.particleSand) {
          const ang = Math.atan2(v, u);
          const f1 = Math.sin(dist * 9.5 + ang * 3.0 - timeMs * 0.0018);
          const f2 = Math.cos(dist * 17.0 - ang * 5.0 + timeMs * 0.0013);
          const grain = sandHash(x + Math.floor(timeMs * 0.03), y + Math.floor(timeMs * 0.02));
          const filament = Math.max(0, 0.5 * (f1 * 0.6 + f2 * 0.4) + 0.5);

          let opticalDepth = 0.22 + 0.52 * filament + 0.18 * (grain - 0.5);
          if (dist > 0.90) {
            opticalDepth *= Math.max(0, 1 - (dist - 0.90) / 0.14);
          }
          const rawCov = 1 - Math.exp(-3.4 * Math.max(0, opticalDepth));
          const edgeScale = dist > 0.90 ? Math.max(0, 1 - (dist - 0.90) / 0.14) : 1;
          const cov = Math.min(1, Math.max(coverageFloor * edgeScale, rawCov));

          // Linear-light Beer-Lambert blend of MID and DEEP
          const rich = Math.max(0, Math.min(1, (opticalDepth - 0.20) / 0.55));
          const dR = (DEEP_MINUS_LIN[0] + (DEEP_PLUS_LIN[0] - DEEP_MINUS_LIN[0]) * tMod) * lumMul;
          const dG = (DEEP_MINUS_LIN[1] + (DEEP_PLUS_LIN[1] - DEEP_MINUS_LIN[1]) * tMod) * lumMul;
          const dB = (DEEP_MINUS_LIN[2] + (DEEP_PLUS_LIN[2] - DEEP_MINUS_LIN[2]) * tMod) * lumMul;

          const sR = crL * (1 - rich * 0.55) + dR * (rich * 0.55);
          const sG = cgL * (1 - rich * 0.55) + dG * (rich * 0.55);
          const sB = cbL * (1 - rich * 0.55) + dB * (rich * 0.55);

          lR = bgLinR * (1 - cov) + sR * cov;
          lG = bgLinG * (1 - cov) + sG * cov;
          lB = bgLinB * (1 - cov) + sB * cov;
        } else {
          let alpha = 0.70;
          if (dist > 0.94) alpha = Math.max(0, alpha * (1 - (dist - 0.94) / 0.12));
          const swirl = 0.05 * Math.sin(dist * 12 + Math.atan2(v, u) * 3 - timeMs * 0.002);
          alpha = Math.max(0, Math.min(1, alpha + swirl));

          lR = bgLinR * (1 - alpha) + crL * alpha;
          lG = bgLinG * (1 - alpha) + cgL * alpha;
          lB = bgLinB * (1 - alpha) + cbL * alpha;
        }
      }

      // Warm ambient glass reflection veil (linear-light additive)
      if (p.ambientWarmVeil > 0) {
        lR += p.ambientWarmVeil * 1.15;
        lG += p.ambientWarmVeil * 0.88;
        lB += p.ambientWarmVeil * 0.42;
      }

      if (p.deskBackground && Math.abs(rx) > baseR * 1.64) {
        lR = 0.07;
        lG = 0.05;
        lB = 0.03;
      }
      if (p.reflection !== 'none') {
        reflectionAt(p.reflection, rx, ry, timeMs, refl);
        lR += refl[0];
        lG += refl[1];
        lB += refl[2];
      }
      lR *= p.exposureGain;
      lG *= p.exposureGain;
      lB *= p.exposureGain;

      // Physically additive specular glare + soft tone-mapping shoulder
      if (glareIntensity > 0) {
        const gd2 = (x - gx) * (x - gx) + (y - gy) * (y - gy);
        const gLin = glareIntensity * 1.65 * Math.exp(-gd2 * inv2GlareSigma2);
        lR += gLin;
        lG += gLin;
        lB += gLin;
        if (p.glareSoftCap < 255) {
          const capLin = srgbToLinear(glareSoftCapNorm);
          // Smooth Reinhard highlight shoulder below hard 246 clip mask
          const knee = capLin * 0.72;
          const head = Math.max(0.05, capLin - knee);
          if (lR > knee) lR = knee + (head * (lR - knee)) / (head + (lR - knee));
          if (lG > knee) lG = knee + (head * (lG - knee)) / (head + (lG - knee));
          if (lB > knee) lB = knee + (head * (lB - knee)) / (head + (lB - knee));
        }
      }

      const fIdx = (y * size + x) * 3;
      rgbLin[fIdx] = lR;
      rgbLin[fIdx + 1] = lG;
      rgbLin[fIdx + 2] = lB;
    }
  }

  // Optical defocus blur in linear light
  if (p.blurSigmaPx > 0.05) {
    applySeparableBlur(rgbLin, size, p.blurSigmaPx, buf);
  }

  // Sensor ISP: linear Night Shift / AWB gains (+ optional dynamic AE/AWB drift & 50Hz flicker) -> sRGB
  const nsB = 1 - 0.55 * p.nightShift;
  const nsG = 1 - 0.14 * p.nightShift;
  const nsR = 1 + 0.10 * p.nightShift;
  const dynAwb = (p.awbDriftAmp ?? 0) * Math.sin(2 * Math.PI * 0.45 * (timeMs / 1000));
  const effAwb = p.awbWarmShift + dynAwb;
  const flickerGain = 1 + (p.flickerAmp ?? 0) * Math.sin(2 * Math.PI * 50 * (timeMs / 1000));
  const awbR = (1 + 0.24 * effAwb) * flickerGain;
  const awbG = (1 + 0.04 * effAwb) * flickerGain;
  const awbB = (1 - 0.34 * effAwb) * flickerGain;

  for (let i = 0, px = 0; i < size * size; i++, px += 3) {
    let lR = rgbLin[px] * nsR * awbR;
    let lG = rgbLin[px + 1] * nsG * awbG;
    let lB = rgbLin[px + 2] * nsB * awbB;

    // Linear photon shot noise (independent per RGGB channel, proportional to sqrt(channel))
    if (p.shotNoiseScale > 0) {
      const k = p.shotNoiseScale * 0.018;
      lR += gaussianRand(rng) * k * Math.sqrt(Math.max(0.01, lR));
      lG += gaussianRand(rng) * k * Math.sqrt(Math.max(0.01, lG));
      lB += gaussianRand(rng) * k * Math.sqrt(Math.max(0.01, lB));
    }

    let rF = linearToSrgb(lR) * 255;
    let gF = linearToSrgb(lG) * 255;
    let bF = linearToSrgb(lB) * 255;

    // Independent per-channel RGGB sensor read noise (fixes correlated luminance-only cancellation!)
    if (p.noiseSigma > 0) {
      rF += gaussianRand(rng) * p.noiseSigma;
      gF += gaussianRand(rng) * p.noiseSigma;
      bF += gaussianRand(rng) * p.noiseSigma;
    }

    const idx = i * 4;
    rgba[idx] = Math.max(0, Math.min(255, Math.round(rF)));
    rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(gF)));
    rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(bF)));
    rgba[idx + 3] = 255;
  }

  // Optional YUV 4:2:0 2×2 chroma subsampling (BT.709-like luma preserved, R-Y & B-Y averaged in 2×2 blocks)
  if (p.chromaSubsample420) {
    for (let y = 0; y < size - 1; y += 2) {
      for (let x = 0; x < size - 1; x += 2) {
        const i00 = (y * size + x) * 4;
        const i10 = i00 + 4;
        const i01 = ((y + 1) * size + x) * 4;
        const i11 = i01 + 4;
        const y00 = 0.2126 * rgba[i00] + 0.7152 * rgba[i00 + 1] + 0.0722 * rgba[i00 + 2];
        const y10 = 0.2126 * rgba[i10] + 0.7152 * rgba[i10 + 1] + 0.0722 * rgba[i10 + 2];
        const y01 = 0.2126 * rgba[i01] + 0.7152 * rgba[i01 + 1] + 0.0722 * rgba[i01 + 2];
        const y11 = 0.2126 * rgba[i11] + 0.7152 * rgba[i11 + 1] + 0.0722 * rgba[i11 + 2];
        const cb = 0.25 * (
          (rgba[i00 + 2] - y00) + (rgba[i10 + 2] - y10) +
          (rgba[i01 + 2] - y01) + (rgba[i11 + 2] - y11)
        );
        const cr = 0.25 * (
          (rgba[i00] - y00) + (rgba[i10] - y10) +
          (rgba[i01] - y01) + (rgba[i11] - y11)
        );
        const cg = -(0.2126 * cr + 0.0722 * cb) / 0.7152;
        const indices = [i00, i10, i01, i11];
        const ys = [y00, y10, y01, y11];
        for (let k = 0; k < 4; k++) {
          const idx = indices[k];
          const yv = ys[k];
          rgba[idx] = Math.max(0, Math.min(255, Math.round(yv + cr)));
          rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(yv + cg)));
          rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(yv + cb)));
        }
      }
    }
  }

  return rgba;
}
