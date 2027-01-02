/**
 * Phase 3: Decoupled Geometry Kalman Tracker, Phase-Wrapped [φ, ω] PLL, and
 * Bounded Rolling-Shutter Compensator.
 *
 * - GeometryKalmanTracker: Constant-velocity linear KF on image-space center [cx, cy, vx, vy]
 *   with damped transition covariance consistency, continuous unwrapped phi (snap on flat->tilted
 *   transition), GPU polar-frame predict(), and zero-GC preallocated output ellipse.
 * - PhaseWrappedPll: 2-state phase-wrapped PLL [phaseRad, omegaRadPerMs] with innovations
 *   wrapped strictly to [-π, π), continuous-time dt-proportional frequency integration,
 *   NaN sentinel crossing reset, and dip-safe prevSin2 preservation.
 * - RollingShutterCompensator: Bounded readout-fraction prior α_rs = 0.45 (clamped [0, 0.9],
 *   max skew 28 ms) for row-time skew compensation without unconstrained online overfitting.
 */

import { OrbEllipse } from './cvPipeline.ts';
import { composeProjectiveBoost } from './geometry.ts';

export function wrapPi(rad: number): number {
  let r = (rad + Math.PI) % (2 * Math.PI);
  if (r < 0) r += 2 * Math.PI;
  return r - Math.PI;
}

const VEL_DAMP = 0.88;

/**
 * Decoupled linear constant-velocity Kalman tracker for ellipse geometry + projective boost.
 */
export class GeometryKalmanTracker {
  private initialized = false;
  private lastTimeMs = -Infinity;

  // Constant-velocity state for geometric center (cx, cy, vx, vy)
  private cx = 64;
  private cy = 64;
  private vx = 0;
  private vy = 0;
  // Diagonal 2x2 position/velocity covariance (shared for x and y)
  private pPos = 4.0;
  private pVel = 1.0;
  private pPosVel = 0.0;

  // Damped semi-axes and unwrapped orientation phi in [0, 2*PI)
  private a = 48;
  private b = 48;
  private phi = 0;
  private prevEcc = 0;

  // Tracked signed projective boost k along minor axis (-sin(phi), cos(phi))
  private projK = 0;
  private projKConfidence = 0;
  private projKLockedAr = 1.0;
  private projKCandidate = 0;
  private projKConfirmStreak = 0;
  private lowSnrProjStreak = 0;
  private tiltWarnActive = false;

  // Preallocated output ellipse (zero-GC hot path)
  private readonly outEllipse: OrbEllipse = {
    valid: false,
    cx: 64,
    cy: 64,
    a: 48,
    b: 48,
    phi: 0,
    aspectRatio: 1,
    tiltWarning: false,
    inkStrength: 0,
    bgLum: 220,
    bgR: 220,
    bgG: 220,
    bgB: 220,
    projK: 0,
    trueCx: 64,
    trueCy: 64,
  };

  reset(): void {
    this.initialized = false;
    this.lastTimeMs = -Infinity;
    this.vx = 0;
    this.vy = 0;
    this.pPos = 4.0;
    this.pVel = 1.0;
    this.pPosVel = 0.0;
    this.prevEcc = 0;
    this.projK = 0;
    this.projKConfidence = 0;
    this.projKLockedAr = 1.0;
    this.projKCandidate = 0;
    this.projKConfirmStreak = 0;
    this.lowSnrProjStreak = 0;
    this.tiltWarnActive = false;
  }

  getProjK(): number {
    return this.projK;
  }

  getProjKConfidence(): number {
    return this.projKConfidence;
  }

  private fillOut(meas: OrbEllipse, aspectRatio: number): OrbEllipse {
    const out = this.outEllipse;
    out.valid = meas.valid;
    out.cx = this.cx;
    out.cy = this.cy;
    out.a = this.a;
    out.b = this.b;
    out.phi = this.phi;
    out.aspectRatio = aspectRatio;
    this.tiltWarnActive = this.tiltWarnActive ? aspectRatio < 0.75 : aspectRatio < 0.72;
    out.tiltWarning = this.tiltWarnActive;
    out.inkStrength = meas.inkStrength;
    out.bgLum = meas.bgLum;
    out.bgR = meas.bgR;
    out.bgG = meas.bgG;
    out.bgB = meas.bgB;
    out.projK = this.projK;
    out.trueCx = meas.trueCx;
    out.trueCy = meas.trueCy;
    return out;
  }

  /**
   * Lightweight constant-velocity prediction for GPU polar frames (5 of 6 frames)
   * so position tracks handheld tremor and `lastTimeMs` never expires between ROI refreshes.
   */
  predict(fallback: OrbEllipse, timeMs: number): OrbEllipse {
    if (!this.initialized || !fallback.valid) {
      return fallback;
    }
    const dtMs = timeMs - this.lastTimeMs;
    if (dtMs > 0 && dtMs <= 120) {
      const dt = dtMs / 1000;
      this.cx += this.vx * dt;
      this.cy += this.vy * dt;
      this.vx *= VEL_DAMP;
      this.vy *= VEL_DAMP;
      this.lastTimeMs = timeMs;
    }
    const aspectRatio = this.b / Math.max(1, this.a);
    return this.fillOut(fallback, aspectRatio);
  }

  /**
   * Update geometry KF with a new raw 128×128 ROI ellipse measurement.
   * Returns a borrowed preallocated OrbEllipse with continuous phi and tracked projK.
   */
  update(meas: OrbEllipse, timeMs: number): OrbEllipse {
    if (!meas.valid) return meas;

    const dtMs = this.initialized ? timeMs - this.lastTimeMs : 0;
    const jumpDist = this.initialized ? Math.hypot(meas.cx - this.cx, meas.cy - this.cy) : 0;

    // Hard reset only on initial frame, long dropout (>750 ms), or extreme scene jump (>45 px)
    if (!this.initialized || dtMs <= 0 || dtMs > 750 || jumpDist > 45) {
      this.cx = meas.cx;
      this.cy = meas.cy;
      this.vx = 0;
      this.vy = 0;
      this.pPos = 4.0;
      this.pVel = 1.0;
      this.pPosVel = 0.0;
      this.a = meas.a;
      this.b = meas.b;
      this.phi = ((meas.phi % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
      this.prevEcc = 1 - Math.min(1, this.b / Math.max(1, this.a));
      this.projK = 0;
      this.projKConfidence = 0;
      this.projKLockedAr = meas.aspectRatio;
      this.projKCandidate = 0;
      this.projKConfirmStreak = 0;
      this.lowSnrProjStreak = 0;
      this.tiltWarnActive = false;
      this.initialized = true;
      this.lastTimeMs = timeMs;
      return this.fillOut(meas, meas.aspectRatio);
    }

    // Moderate handheld pan jump (28..45 px): re-center position without wiping locked projK
    if (jumpDist > 28) {
      this.cx = meas.cx;
      this.cy = meas.cy;
      this.vx = 0;
      this.vy = 0;
      this.pPos = 4.0;
      this.pVel = 1.0;
      this.pPosVel = 0.0;
      this.lastTimeMs = timeMs;
      const aspectRatio = this.b / Math.max(1, this.a);
      return this.fillOut(meas, aspectRatio);
    }

    const dt = Math.max(0.005, Math.min(0.25, dtMs / 1000));
    this.lastTimeMs = timeMs;

    // 1. Predict constant-velocity center with consistent damped transition F = [[1, dt], [0, d]]
    const predCx = this.cx + this.vx * dt;
    const predCy = this.cy + this.vy * dt;
    const predVx = this.vx * VEL_DAMP;
    const predVy = this.vy * VEL_DAMP;

    const qPos = 18.0 * dt * dt;
    const qVel = 140.0 * dt;
    const p00 = this.pPos + 2 * dt * this.pPosVel + dt * dt * this.pVel + qPos;
    const p01 = VEL_DAMP * (this.pPosVel + dt * this.pVel);
    const p11 = VEL_DAMP * VEL_DAMP * this.pVel + qVel;

    const rMeas = meas.aspectRatio < 0.85 ? 2.2 : 1.4;
    const sInv = 1 / (p00 + rMeas);
    const k0 = p00 * sInv;
    const k1 = p01 * sInv;

    const innovX = meas.cx - predCx;
    const innovY = meas.cy - predCy;
    this.cx = predCx + k0 * innovX;
    this.cy = predCy + k0 * innovY;
    this.vx = predVx + k1 * innovX;
    this.vy = predVy + k1 * innovY;

    this.pPos = (1 - k0) * p00;
    this.pPosVel = (1 - k0) * p01;
    this.pVel = Math.max(0.1, p11 - k1 * p01);

    // 2. Smooth semi-axes (a, b)
    const axisAlpha = 0.45;
    this.a = (1 - axisAlpha) * this.a + axisAlpha * meas.a;
    this.b = (1 - axisAlpha) * this.b + axisAlpha * meas.b;

    // 3. Unwrap major-axis angle phi continuously against previous phi so the
    //    minor-axis direction (-sin(phi), cos(phi)) NEVER flips sign across ±π/2!
    let candPhi = ((meas.phi % Math.PI) + Math.PI) % Math.PI;
    const d0 = Math.abs(wrapPi(candPhi - this.phi));
    const d1 = Math.abs(wrapPi(candPhi + Math.PI - this.phi));
    if (d1 < d0) {
      candPhi += Math.PI;
    }
    const prevEccBefore = this.prevEcc;
    const aspectRatio = this.b / Math.max(1, this.a);
    const ecc = 1 - Math.min(1, aspectRatio);
    if (prevEccBefore <= 0.06 && ecc > 0.06 && this.projKConfidence < 0.5) {
      // Flat -> tilted transition: snap directly to true tilt axis instead of blending from noise
      this.phi = ((candPhi % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    } else {
      const phiAlpha = ecc > 0.06 ? 0.42 : 0.15;
      this.phi = (((this.phi + phiAlpha * wrapPi(candPhi - this.phi)) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    }
    this.prevEcc = ecc;

    // Match Stage-B physical projK bound and relax lock confidence on large tilt transitions
    // (e.g. raising phone from AR=0.74 to steady AR=0.94) while preserving genuine 12°-20° foreshortening.
    if (aspectRatio >= 0.985) {
      this.projK *= 0.75;
      if (Math.abs(this.projK) < 0.01) this.projK = 0;
      this.projKConfidence = Math.max(0, this.projKConfidence - 0.20);
      if (this.projKConfidence < 0.5) this.projKConfirmStreak = 0;
    } else {
      const sinTilt = Math.sqrt(Math.max(0, 1 - aspectRatio * aspectRatio));
      const maxPhysK = Math.min(0.28, sinTilt * 0.42);
      if (Math.abs(this.projK) > maxPhysK) {
        this.projK = Math.sign(this.projK) * (0.75 * Math.abs(this.projK) + 0.25 * maxPhysK);
      }
      // Relax projK lock whenever cumulative aspect-ratio change exceeds 0.06
      // (catches slow user posture transitions like AR=0.74 -> AR=0.94 over 1-2s).
      if (this.projKConfidence >= 0.5 && Math.abs(aspectRatio - this.projKLockedAr) > 0.06) {
        this.projKConfidence = 0.35;
        this.projKConfirmStreak = 0;
      }
    }

    return this.fillOut(meas, aspectRatio);
  }

  /**
   * Fuse a Stage-B pilot-driven residual projective boost update Δk into the tracked projK.
   */
  updateProjK(appliedK: number, deltaK: number, snr: number): number {
    const targetK = composeProjectiveBoost(appliedK, deltaK);
    if (snr < 1.15) return this.projK;

    const aspectRatio = this.b / Math.max(1, this.a);
    const sinTilt = Math.sqrt(Math.max(0, 1 - aspectRatio * aspectRatio));
    const maxPhysK = Math.min(0.28, sinTilt * 0.42);
    const clampedTarget = Math.max(-maxPhysK, Math.min(maxPhysK, targetK));

    if (this.projKConfidence < 0.5) {
      // Require 2 consecutive consistent Stage-B detections before locking projKConfidence = 1.0
      if (this.projKConfirmStreak > 0 && Math.abs(clampedTarget - this.projKCandidate) <= 0.05) {
        this.projKConfirmStreak++;
        this.projK = 0.5 * (this.projKCandidate + clampedTarget);
        this.projKConfidence = 1.0;
        this.projKLockedAr = aspectRatio;
        this.lowSnrProjStreak = 0;
      } else {
        this.projKCandidate = clampedTarget;
        this.projKConfirmStreak = 1;
        this.projK = 0.5 * this.projK + 0.5 * clampedTarget;
        this.projKConfidence = 0.40;
      }
    } else {
      const alpha = snr > 1.7 ? 0.35 : 0.20;
      this.projK = Math.max(-maxPhysK, Math.min(maxPhysK, (1 - alpha) * this.projK + alpha * clampedTarget));
      this.projKConfidence = Math.min(1.0, this.projKConfidence + 0.1);
    }
    return this.projK;
  }

  /**
   * Self-heal a trapped/bad projK lock when sustained low pilot SNR persists at steady tilt.
   */
  noteSlotSnr(snr: number): void {
    if (this.projKConfidence >= 0.5 && Math.abs(this.projK) > 0.04) {
      if (snr < 1.85) {
        this.lowSnrProjStreak++;
        if (this.lowSnrProjStreak >= 4) {
          this.projKConfidence = 0.35;
          this.projKConfirmStreak = 0;
          this.projK *= 0.6;
          this.lowSnrProjStreak = 0;
        }
      } else {
        this.lowSnrProjStreak = 0;
      }
    } else {
      this.lowSnrProjStreak = 0;
    }
  }
}

/**
 * Decoupled 2-state phase-wrapped PLL [phaseRad, omegaRadPerMs] for slot-clock recovery.
 * Innovations are strictly wrapped to [-π, π). Fires slots on positive-going crossings of
 * sin(2 * phaseRad) (equivalent to Re * Im crossing 0+ at phase = 0 and phase = π).
 */
export class PhaseWrappedPll {
  private readonly omega0: number;
  private readonly minOmega: number;
  private readonly maxOmega: number;
  private readonly maxDeltaOmega: number;
  private readonly refractoryMs: number;

  private initialized = false;
  private lastTimeMs = -Infinity;
  private lastSlotFireMs = -1e9;
  private phaseRad = 0;
  private unwrappedPhase = 0;
  private lastFiredSlotIdx = -1e9;
  private omegaRadPerMs: number;
  private crossingArmed = false;
  private dipFrames = 0;

  constructor(slotDurationMs: number) {
    this.omega0 = Math.PI / slotDurationMs; // π rad per slot (2π per 2*slotMs period)
    this.omegaRadPerMs = this.omega0;
    this.minOmega = this.omega0 * 0.96;
    this.maxOmega = this.omega0 * 1.04;
    this.maxDeltaOmega = this.omega0 * 0.004;
    this.refractoryMs = slotDurationMs * 0.78;
  }

  reset(): void {
    this.initialized = false;
    this.lastTimeMs = -Infinity;
    this.lastSlotFireMs = -1e9;
    this.phaseRad = 0;
    this.unwrappedPhase = 0;
    this.lastFiredSlotIdx = -1e9;
    this.omegaRadPerMs = this.omega0;
    this.crossingArmed = false;
    this.dipFrames = 0;
  }

  resetCrossing(): void {
    this.crossingArmed = false;
    this.dipFrames = 0;
  }

  /**
   * Step the phase-wrapped PLL with the current sliding-window complex DFT observation.
   * Uses unwrapped integer-π phase crossing (immune to 120°–150°/frame aliasing at 24–30 fps
   * with 100 ms slots) and exact linear sub-frame interpolation alpha in [0, 1].
   * Writes [slotFired ? 1 : 0, alpha] into `outPair`.
   */
  step(
    timeMs: number,
    pllRe: number,
    pllIm: number,
    pllMag: number,
    pllCount: number,
    minPllMag: number,
    outPair: Float32Array
  ): boolean {
    const obsPhase = Math.atan2(pllIm, pllRe);

    if (!this.initialized || timeMs <= this.lastTimeMs || timeMs - this.lastTimeMs > 400) {
      if (pllMag > minPllMag * 0.5 && pllCount >= 4) {
        this.phaseRad = obsPhase;
        this.unwrappedPhase = obsPhase;
        this.lastFiredSlotIdx = Math.floor(obsPhase / Math.PI);
        this.omegaRadPerMs = this.omega0;
        this.initialized = true;
        this.crossingArmed = true;
        this.dipFrames = 0;
        this.lastTimeMs = timeMs;
      }
      outPair[0] = 0;
      outPair[1] = 0.5;
      return false;
    }

    const dtMs = Math.max(1, timeMs - this.lastTimeMs);
    this.lastTimeMs = timeMs;

    // 1. Predict phase from angular velocity
    const nomStep = this.omegaRadPerMs * dtMs;
    const predPhase = wrapPi(this.phaseRad + nomStep);
    let stepDelta = nomStep;

    // 2. Update if pilot observation has sufficient SNR
    if (pllMag > minPllMag * 0.5) {
      this.dipFrames = 0;
      // Phase-wrapped innovation strictly in [-π, π)
      const err = wrapPi(obsPhase - predPhase);
      const gainP = pllMag > minPllMag * 2.0 ? 0.24 : 0.14;
      // Continuous-time integral gain proportional to dtMs (frame-rate invariant across 24–60 fps)
      const ki = 3e-7;
      const dOmega = Math.max(-this.maxDeltaOmega, Math.min(this.maxDeltaOmega, ki * err * dtMs));
      const corr = gainP * err;
      this.phaseRad = wrapPi(predPhase + corr);
      stepDelta = nomStep + corr;
      this.omegaRadPerMs = Math.max(
        this.minOmega,
        Math.min(this.maxOmega, this.omegaRadPerMs + dOmega)
      );
    } else {
      // Coast on frequency estimate during brief signal dips (up to 3 frames)
      this.dipFrames++;
      this.phaseRad = predPhase;
    }

    const prevUnwrapped = this.unwrappedPhase;
    const clampedStep = Math.max(-0.5, Math.min(Math.PI * 1.4, stepDelta));
    this.unwrappedPhase = prevUnwrapped + clampedStep;

    let slotFired = false;
    let alpha = 0.5;

    if (!this.crossingArmed) {
      this.lastFiredSlotIdx = Math.floor(this.unwrappedPhase / Math.PI);
      if (pllMag > minPllMag) {
        this.crossingArmed = true;
      }
    } else if (this.dipFrames <= 2 && pllCount >= 5) {
      const currSlotIdx = Math.floor(this.unwrappedPhase / Math.PI);
      if (
        currSlotIdx > this.lastFiredSlotIdx &&
        timeMs - this.lastSlotFireMs >= this.refractoryMs
      ) {
        slotFired = true;
        this.lastFiredSlotIdx = currSlotIdx;
        const targetPhase = currSlotIdx * Math.PI;
        if (prevUnwrapped >= targetPhase) {
          // Refractory-delayed fire: crossing already occurred at/before the previous frame
          alpha = 0.0;
        } else {
          alpha =
            clampedStep > 1e-9
              ? Math.max(0, Math.min(1, (targetPhase - prevUnwrapped) / clampedStep))
              : 0.5;
        }
        // Stamp lastSlotFireMs at the interpolated crossing time so a near-zero-alpha fire
        // never shifts the refractory window +1 frame late and deadlocks subsequent slots.
        this.lastSlotFireMs = timeMs - (1 - alpha) * dtMs;
      }
    } else if (this.dipFrames > 2) {
      this.crossingArmed = false;
    }

    outPair[0] = slotFired ? 1 : 0;
    outPair[1] = alpha;
    return slotFired;
  }
}

/**
 * Bounded Rolling-Shutter Skew Compensator.
 * Uses a fixed bounded readout-fraction prior α_rs = 0.45 (clamped to [0, 0.9], max 28 ms)
 * scaled by smoothed frame period so top-to-bottom CMOS scan skew is compensated per angular
 * bin without unstable online overfitting (online gradient adaptation deferred to Phase 4 outer pilots).
 */
export class RollingShutterCompensator {
  private readonly alphaRs = 0.45; // Bounded prior (~15 ms at 30 fps, ~7.5 ms at 60 fps)
  private frameDtEmaMs = 33.33;
  private lastTimeMs = -Infinity;

  reset(): void {
    this.frameDtEmaMs = 33.33;
    this.lastTimeMs = -Infinity;
  }

  observeFrameTime(timeMs: number): void {
    if (this.lastTimeMs > -1e8) {
      const dt = timeMs - this.lastTimeMs;
      if (dt >= 8 && dt <= 100) {
        this.frameDtEmaMs = 0.9 * this.frameDtEmaMs + 0.1 * dt;
      }
    }
    this.lastTimeMs = timeMs;
  }

  /**
   * Current bounded rolling-shutter readout duration across the ROI height in ms (clamped [0, 28 ms]).
   */
  getSkewMs(): number {
    return Math.max(0, Math.min(28, this.alphaRs * this.frameDtEmaMs));
  }
}
