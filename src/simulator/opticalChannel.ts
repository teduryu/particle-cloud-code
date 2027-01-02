import {
  computeZoneModulation,
  DEFAULT_RAMP_MS,
  DEFAULT_SLOT_DURATION_MS,
  modulatedColorRgb,
} from '../core/modem.ts';
import { EncodedMessage } from '../core/protocol.ts';
import { sampleZoneIndex, TOTAL_ZONES } from '../core/zones.ts';
import { ROI_SIZE } from '../decoder/cvPipeline.ts';

/**
 * Phase 0 Deterministic Realistic Optical Channel Simulator (v5.0 Rev.2).
 *
 * Models real-world iPhone-to-iPhone optical impairments on a 128x128 RGBA camera ROI:
 * - Exact 3D projective tilt homography (true circle-center shift + keystone foreshortening)
 * - CMOS rolling shutter readout skew across image rows (10-30 ms)
 * - Boxcar camera exposure integration / asynchronous slot frame-mixing (16.7-33.3 ms)
 * - Particle sand & Beer-Lambert optical thickness texture (decoupled coverage floor)
 * - Optical defocus blur (separable Gaussian kernel)
 * - Hard AND soft specular screen glare (including non-clipped RGB 210..244 reflections)
 * - Night Shift / AWB warm gain matrix drift
 * - Handheld translational tremor + continuous roll drift
 * - Photon shot noise (proportional to sqrt(luminance)) + Gaussian sensor read noise
 *
 * Backward-compatible with existing tests/loopback.test.ts and src/main.ts Tab 3.
 */

export interface OpticalChannelParams {
  rotationDeg: number;        // 0..360 initial in-plane roll
  tiltDeg: number;            // 0..45 out-of-plane 3D tilt angle
  tiltAxisDeg: number;        // 0..180 tilt axis orientation
  tremorPx: number;           // max handheld translational shift in px (e.g. 0..8)
  noiseSigma: number;         // 0..25 (8-bit Gaussian sensor read noise)
  nightShift: number;         // 0..1 (1 = heavy Night Shift warm tint)
  glareIntensity: number;     // 0..1 (localized specular reflection spot)
  chromaDepth: number;        // 0..1
  lumAssist: number;          // 0..0.04
  theme: 'light' | 'dark';
  slotDurationMs: number;

  // --- Phase 0 Realistic Optical Channel Extensions (default off/neutral for v4.2 compat) ---
  /** Use true 3D projective tilt homography instead of legacy symmetric 2D affine foreshortening. */
  projectiveTilt: boolean;
  /** Camera distance-to-orb-radius ratio (Z / R) for projective foreshortening (typical phone: 2.2-3.0). */
  focalRatio: number;
  /** CMOS rolling shutter readout time across the ROI height in ms (typical iPhone: 12-24 ms). */
  rollingShutterMs: number;
  /** Camera shutter exposure integration window in ms (indoor 30fps: 16.7-33.3 ms). */
  exposureMs: number;
  /** Quadrature samples across exposureMs (default 4 when exposureMs > 0). */
  exposureSamples: number;
  /** Simulate Beer-Lambert particle sand + swirling filament optical density variation. */
  particleSand: boolean;
  /** Minimum particle mist coverage floor in [0, 1] when particleSand is enabled (default 0.72). */
  coverageFloor: number;
  /** Separable Gaussian optical defocus blur sigma in px (0 = crisp, 0.8-1.8 = realistic defocus). */
  blurSigmaPx: number;
  /** Glare hotspot Gaussian radius in px (default 9; soft broad glare: 18-26). */
  glareRadiusPx: number;
  /** Soft glare cap in 8-bit levels (e.g. 238 creates soft non-clipped glare bypassing >246 masks). */
  glareSoftCap: number;
  /** Continuous handheld angular roll drift in deg/sec (e.g. 0..10). */
  rollDriftDegPerSec: number;
  /** Photon shot noise scale (0 = off, 1.0 = realistic sqrt(Y) mobile CMOS shot noise). */
  shotNoiseScale: number;
  /** Extra AWB red/blue gain imbalance (0 = neutral, >0 = warm indoor tungsten AWB shift). */
  awbWarmShift: number;
}

export const DEFAULT_CHANNEL_PARAMS: OpticalChannelParams = {
  rotationDeg: 0,
  tiltDeg: 0,
  tiltAxisDeg: 25,
  tremorPx: 2.0,
  noiseSigma: 6.0,
  nightShift: 0.0,
  glareIntensity: 0.0,
  chromaDepth: 1.0,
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
};

export interface BenchmarkPreset {
  id: string;
  label: string;
  fps: number;
  maxSeconds: number;
  params: Partial<OpticalChannelParams>;
}

/**
 * Deterministic Phase 0 CI benchmark presets covering ideal baseline through severe real-world impairments.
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
    label: 'Broad Soft Specular Glare (non-clipped RGB ~235, 22px radius)',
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
    label: 'Heavy Night Shift + Warm Tungsten AWB (Light Mode)',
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
      tremorPx: 4.5,
      rollDriftDegPerSec: 4.0,
      noiseSigma: 7.0,
      shotNoiseScale: 0.8,
      theme: 'light',
    },
  },
];

function gaussianRand(rng: () => number): number {
  const u1 = Math.max(1e-6, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Deterministic 2D value hash for repeatable micro-particle sand grain texture.
 */
function sandHash(x: number, y: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

/**
 * Compute time-averaged zone modulation over a boxcar shutter window [tCenter - exp/2, tCenter + exp/2].
 */
function computeExposureAveragedModulation(
  msg: EncodedMessage,
  tCenterMs: number,
  slotDurationMs: number,
  exposureMs: number,
  samples: number,
  out: Float32Array
): void {
  out.fill(0);
  const n = exposureMs > 0 ? Math.max(1, samples) : 1;
  const invN = 1 / n;

  for (let s = 0; s < n; s++) {
    const frac = n === 1 ? 0 : (s + 0.5) / n - 0.5;
    const t = Math.max(0, tCenterMs + frac * exposureMs);
    const slotIdx = Math.floor(t / slotDurationMs) % msg.slots.length;
    const mod = computeZoneModulation(
      msg.slots[slotIdx],
      t,
      slotDurationMs,
      DEFAULT_RAMP_MS
    );
    for (let z = 0; z < TOTAL_ZONES; z++) {
      out[z] += mod[z] * invN;
    }
  }
}

/**
 * Separable Gaussian blur on a float RGB buffer (size x size x 3) for realistic camera defocus.
 */
function applySeparableBlur(buf: Float32Array, size: number, sigma: number): void {
  if (sigma <= 0.05) return;
  const radius = Math.min(6, Math.max(1, Math.ceil(sigma * 2.5)));
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  const inv2s2 = 1 / (2 * sigma * sigma);
  for (let k = -radius; k <= radius; k++) {
    const w = Math.exp(-k * k * inv2s2);
    kernel[k + radius] = w;
    sum += w;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const tmp = new Float32Array(buf.length);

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

/**
 * Synthesize a single degraded 128x128 RGBA camera frame at timestamp timeMs.
 */
export function synthesizeCameraFrame(
  msg: EncodedMessage,
  timeMs: number,
  params: Partial<OpticalChannelParams> = {},
  rng: () => number = Math.random
): Uint8ClampedArray {
  const p = { ...DEFAULT_CHANNEL_PARAMS, ...params };
  const size = ROI_SIZE;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const rgbFloat = new Float32Array(size * size * 3);

  // Quantize rolling shutter into 16 horizontal bands (8 rows/band -> <1.5 ms error, very fast)
  const rsBands = p.rollingShutterMs > 0 ? 16 : 1;
  const bandMods: Float32Array[] = new Array(rsBands);
  for (let b = 0; b < rsBands; b++) {
    const bandFrac = rsBands === 1 ? 0 : (b + 0.5) / rsBands - 0.5;
    const tBand = timeMs + bandFrac * p.rollingShutterMs;
    const modVec = new Float32Array(TOTAL_ZONES);
    computeExposureAveragedModulation(
      msg,
      tBand,
      p.slotDurationMs,
      p.exposureMs,
      p.exposureSamples,
      modVec
    );
    bandMods[b] = modVec;
  }

  // Simulated handheld tremor (smoothly drifting + small jitter)
  const dx = Math.sin(timeMs * 0.0045) * p.tremorPx + (rng() - 0.5) * p.tremorPx * 0.35;
  const dy = Math.cos(timeMs * 0.0038) * p.tremorPx + (rng() - 0.5) * p.tremorPx * 0.35;
  const cx = size * 0.5 + dx;
  const cy = size * 0.5 + dy;

  const baseR = size * 0.39;
  const tiltRad = (p.tiltDeg * Math.PI) / 180;
  const cosT = Math.cos(tiltRad);
  const sinT = Math.sin(tiltRad);
  const dProj = Math.max(1.5, p.focalRatio);

  const a = baseR;
  const bAxis = baseR * cosT;
  const phi = (p.tiltAxisDeg * Math.PI) / 180;
  const cosP = Math.cos(phi);
  const sinP = Math.sin(phi);
  const rotRad = ((p.rotationDeg + (p.rollDriftDegPerSec * timeMs) / 1000) * Math.PI) / 180;

  const bgR = p.theme === 'dark' ? 12 : 252;
  const bgG = p.theme === 'dark' ? 15 : 252;
  const bgB = p.theme === 'dark' ? 22 : 252;

  // Glare hotspot position (top-right quadrant of orb)
  const gx = cx + baseR * 0.35;
  const gy = cy - baseR * 0.30;
  const inv2GlareSigma2 = 1 / (2 * p.glareRadiusPx * p.glareRadiusPx);

  // DEEP reference pair (v4.2 Beer-Lambert sand cores) for realistic sand-stacking color coupling
  const deepPlusR = 0x42 / 255;
  const deepPlusG = 0x76 / 255;
  const deepPlusB = 0xff / 255;
  const deepMinusR = 0x06 / 255;
  const deepMinusG = 0x7d / 255;
  const deepMinusB = 0xf4 / 255;

  for (let y = 0; y < size; y++) {
    const bandIdx = rsBands === 1 ? 0 : Math.min(rsBands - 1, Math.floor((y * rsBands) / size));
    const zoneMod = bandMods[bandIdx];

    for (let x = 0; x < size; x++) {
      const rx = x - cx;
      const ry = y - cy;

      // Rotate into tilt-axis frame
      const tx = cosP * rx + sinP * ry;
      const ty = -sinP * rx + cosP * ry;

      let u: number;
      let v: number;
      if (p.projectiveTilt && p.tiltDeg > 0.1) {
        // Exact closed-form inverse 3D projective homography for a tilted disk at distance Z = dProj * R:
        // Forward: x' = d * u / (d - v*sinT), y' = d * v*cosT / (d - v*sinT)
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
        // Legacy symmetric 2D affine foreshortening
        u = tx / a;
        v = ty / bAxis;
      }

      const dist = Math.hypot(u, v);

      let rF = bgR;
      let gF = bgG;
      let bF = bgB;

      if (dist <= 1.04) {
        const zIdx = sampleZoneIndex(u, v, rotRad, 0.0);
        const modVal = zIdx >= 0 ? zoneMod[zIdx] : 0;
        const [cr, cg, cb] = modulatedColorRgb(modVal, p.chromaDepth, p.lumAssist);

        if (p.particleSand) {
          // Realistic Beer-Lambert sand-stacking density: mist floor + curl filaments + grain sparkle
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
          const cov = Math.min(1, Math.max(p.coverageFloor * edgeScale, rawCov));

          // Blend MID and DEEP in dense filament cores (matches v4.2 two-pass Beer-Lambert behavior)
          const rich = Math.max(0, Math.min(1, (opticalDepth - 0.20) / 0.55));
          const tMod = Math.max(0, Math.min(1, 0.5 + 0.5 * modVal * p.chromaDepth));
          const dR = deepMinusR + (deepPlusR - deepMinusR) * tMod;
          const dG = deepMinusG + (deepPlusG - deepMinusG) * tMod;
          const dB = deepMinusB + (deepPlusB - deepMinusB) * tMod;

          const sR = cr * (1 - rich * 0.55) + dR * (rich * 0.55);
          const sG = cg * (1 - rich * 0.55) + dG * (rich * 0.55);
          const sB = cb * (1 - rich * 0.55) + dB * (rich * 0.55);

          rF = bgR * (1 - cov) + sR * 255 * cov;
          gF = bgG * (1 - cov) + sG * 255 * cov;
          bF = bgB * (1 - cov) + sB * 255 * cov;
        } else {
          // Legacy smooth alpha disk
          let alpha = 0.70;
          if (dist > 0.94) alpha = Math.max(0, alpha * (1 - (dist - 0.94) / 0.12));
          const swirl = 0.05 * Math.sin(dist * 12 + Math.atan2(v, u) * 3 - timeMs * 0.002);
          alpha = Math.max(0, Math.min(1, alpha + swirl));

          rF = bgR * (1 - alpha) + cr * 255 * alpha;
          gF = bgG * (1 - alpha) + cg * 255 * alpha;
          bF = bgB * (1 - alpha) + cb * 255 * alpha;
        }
      }

      // Specular glare spot (optical reflection before lens blur & sensor AWB/noise)
      if (p.glareIntensity > 0) {
        const gd2 = (x - gx) * (x - gx) + (y - gy) * (y - gy);
        const glare = p.glareIntensity * 220 * Math.exp(-gd2 * inv2GlareSigma2);
        if (p.glareSoftCap < 255) {
          // Soft veiling reflection: blends toward glareSoftCap without hard >246 clipping
          const gAlpha = Math.min(0.92, glare / 220);
          rF = rF * (1 - gAlpha) + p.glareSoftCap * gAlpha;
          gF = gF * (1 - gAlpha) + p.glareSoftCap * gAlpha;
          bF = bF * (1 - gAlpha) + p.glareSoftCap * gAlpha;
        } else {
          rF += glare;
          gF += glare;
          bF += glare;
        }
      }

      const fIdx = (y * size + x) * 3;
      rgbFloat[fIdx] = rF;
      rgbFloat[fIdx + 1] = gF;
      rgbFloat[fIdx + 2] = bF;
    }
  }

  // Optical defocus blur (applied in optical domain before CMOS AWB/read noise)
  if (p.blurSigmaPx > 0.05) {
    applySeparableBlur(rgbFloat, size, p.blurSigmaPx);
  }

  // Sensor ISP domain: Night Shift, AWB gain shift, photon shot noise, and Gaussian read noise
  for (let i = 0, px = 0; i < size * size; i++, px += 3) {
    let rF = rgbFloat[px];
    let gF = rgbFloat[px + 1];
    let bF = rgbFloat[px + 2];

    // Night Shift warm color cast (cuts blue by up to ~40%, shifts warm)
    if (p.nightShift > 0) {
      bF *= 1 - 0.40 * p.nightShift;
      gF *= 1 - 0.08 * p.nightShift;
      rF = Math.min(255, rF + 14 * p.nightShift);
    }

    // Warm indoor tungsten AWB gain shift (multiplicative R boost + B attenuation)
    if (p.awbWarmShift > 0) {
      rF *= 1 + 0.16 * p.awbWarmShift;
      gF *= 1 + 0.03 * p.awbWarmShift;
      bF *= 1 - 0.22 * p.awbWarmShift;
    }

    // Photon shot noise (variance proportional to sqrt(Y))
    if (p.shotNoiseScale > 0) {
      const yNorm = Math.max(0.01, (0.2126 * rF + 0.7152 * gF + 0.0722 * bF) / 255);
      const shotSigma = p.shotNoiseScale * 5.0 * Math.sqrt(yNorm);
      rF += gaussianRand(rng) * shotSigma;
      gF += gaussianRand(rng) * shotSigma;
      bF += gaussianRand(rng) * shotSigma;
    }

    // Gaussian sensor read noise
    if (p.noiseSigma > 0) {
      const n = gaussianRand(rng) * p.noiseSigma;
      rF += n;
      gF += n;
      bF += n;
    }

    const idx = i * 4;
    rgba[idx] = Math.max(0, Math.min(255, Math.round(rF)));
    rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(gF)));
    rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(bF)));
    rgba[idx + 3] = 255;
  }

  return rgba;
}
