/**
 * Phase 3: Decoupled Geometry Kalman Tracker, Phase-Wrapped [φ, ω] PLL, and
 * Bounded Rolling-Shutter Compensator.
 *
 * - GeometryKalmanTracker: Constant-velocity linear KF on image-space center [cx, cy, vx, vy]
 *   plus damped tracking of semi-axes [a, b], continuous major-axis angle phi (unwrapped so the
 *   minor-axis orientation never flips sign across ±π/2), and projective boost k.
 * - PhaseWrappedPll: 2-state phase-wrapped PLL [phaseRad, omegaRadPerMs] with innovations
 *   wrapped strictly to [-π, π), completely decoupled from the geometry KF.
 * - RollingShutterCompensator: Bounded prior α_rs ∈ [0, 0.9] with heavy EMA damping for
 *   row-time skew compensation without unconstrained online overfitting.
 */

import { OrbEllipse } from './cvPipeline.ts';
import { composeProjectiveBoost } from './geometry.ts';

export function wrapPi(rad: number): number {
  let r = (rad + Math.PI) % (2 * Math.PI);
  if (r < 0) r += 2 * Math.PI;
  return r - Math.PI;
}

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

  // Tracked signed projective boost k along minor axis (-sin(phi), cos(phi))
  private projK = 0;
  private projKConfidence = 0;

  reset(): void {
    this.initialized = false;
    this.lastTimeMs = -Infinity;
    this.vx = 0;
    this.vy = 0;
    this.pPos = 4.0;
    this.pVel = 1.0;
    this.pPosVel = 0.0;
    this.projK = 0;
    this.projKConfidence = 0;
  }

  getProjK(): number {
    return this.projK;
  }

  getProjKConfidence(): number {
    return this.projKConfidence;
  }

  /**
   * Update geometry KF with a new raw ellipse measurement.
   * Returns a smoothed OrbEllipse with continuous phi and tracked projK.
   */
  update(meas: OrbEllipse, timeMs: number): OrbEllipse {
    if (!meas.valid) return meas;

    const dtMs = this.initialized ? timeMs - this.lastTimeMs : 0;
    const jumpDist = this.initialized ? Math.hypot(meas.cx - this.cx, meas.cy - this.cy) : 0;

    if (!this.initialized || dtMs <= 0 || dtMs > 300 || jumpDist > 28) {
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
      this.projK = 0;
      this.projKConfidence = 0;
      this.initialized = true;
      this.lastTimeMs = timeMs;
      return {
        ...meas,
        phi: this.phi,
        projK: this.projK,
      };
    }

    const dt = Math.max(0.005, Math.min(0.2, dtMs / 1000));
    this.lastTimeMs = timeMs;

    // 1. Predict constant-velocity center
    const predCx = this.cx + this.vx * dt;
    const predCy = this.cy + this.vy * dt;

    // Process noise (tuned for handheld tremor ~2-6 px at 30fps)
    const qPos = 18.0 * dt * dt;
    const qVel = 140.0 * dt;
    const p00 = this.pPos + 2 * dt * this.pPosVel + dt * dt * this.pVel + qPos;
    const p01 = this.pPosVel + dt * this.pVel;
    const p11 = this.pVel + qVel;

    // Measurement noise (lower when orb is clean, slightly higher when heavily tilted)
    const rMeas = meas.aspectRatio < 0.85 ? 2.2 : 1.4;
    const sInv = 1 / (p00 + rMeas);
    const k0 = p00 * sInv;
    const k1 = p01 * sInv;

    const innovX = meas.cx - predCx;
    const innovY = meas.cy - predCy;
    this.cx = predCx + k0 * innovX;
    this.cy = predCy + k0 * innovY;
    this.vx = (this.vx + k1 * innovX) * 0.88; // gentle velocity damping
    this.vy = (this.vy + k1 * innovY) * 0.88;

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
    const ecc = 1 - Math.min(1, this.b / Math.max(1, this.a));
    // Faster angle tracking when ellipse is clearly eccentric, softer when nearly circular
    const phiAlpha = ecc > 0.06 ? 0.42 : 0.15;
    this.phi = (((this.phi + phiAlpha * wrapPi(candPhi - this.phi)) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);

    // Gently decay projK toward 0 if ellipse becomes nearly circular (flat fronto-parallel view)
    const maxPhysK = Math.min(0.45, Math.sqrt(Math.max(0, 1 - (this.b / Math.max(1, this.a)) ** 2)) * 0.85 + 0.06);
    if (Math.abs(this.projK) > maxPhysK) {
      this.projK = Math.sign(this.projK) * (0.85 * Math.abs(this.projK) + 0.15 * maxPhysK);
    }

    const aspectRatio = this.b / Math.max(1, this.a);
    return {
      ...meas,
      cx: this.cx,
      cy: this.cy,
      a: this.a,
      b: this.b,
      phi: this.phi,
      aspectRatio,
      tiltWarning: aspectRatio < 0.72,
      projK: this.projK,
    };
  }

  /**
   * Fuse a Stage-B pilot-driven residual projective boost update Δk into the tracked projK.
   */
  updateProjK(appliedK: number, deltaK: number, snr: number): number {
    const targetK = composeProjectiveBoost(appliedK, deltaK);
    if (snr < 1.15) return this.projK;

    if (this.projKConfidence < 0.5) {
      // Fast acquisition lock on first confident Stage-B detection
      this.projK = targetK;
      this.projKConfidence = 1.0;
    } else {
      const alpha = snr > 1.7 ? 0.35 : 0.20;
      this.projK = Math.max(-0.48, Math.min(0.48, (1 - alpha) * this.projK + alpha * targetK));
      this.projKConfidence = Math.min(1.0, this.projKConfidence + 0.1);
    }
    return this.projK;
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
  private readonly refractoryMs: number;

  private initialized = false;
  private lastTimeMs = -Infinity;
  private lastSlotFireMs = -1e9;
  private phaseRad = 0;
  private omegaRadPerMs: number;
  private prevSin2 = 0;

  constructor(slotDurationMs: number) {
    this.omega0 = Math.PI / slotDurationMs; // π rad per slot (2π per 2*slotMs period)
    this.omegaRadPerMs = this.omega0;
    this.minOmega = this.omega0 * 0.96;
    this.maxOmega = this.omega0 * 1.04;
    this.refractoryMs = slotDurationMs * 0.72;
  }

  reset(): void {
    this.initialized = false;
    this.lastTimeMs = -Infinity;
    this.lastSlotFireMs = -1e9;
    this.phaseRad = 0;
    this.omegaRadPerMs = this.omega0;
    this.prevSin2 = 0;
  }

  resetCrossing(): void {
    this.prevSin2 = 0;
  }

  /**
   * Step the phase-wrapped PLL with the current sliding-window complex DFT observation.
   * Returns { slotFired, alpha } where alpha in [0, 1] is the sub-frame interpolation factor.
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

    if (!this.initialized || timeMs - this.lastTimeMs > 400) {
      if (pllMag > minPllMag * 0.5 && pllCount >= 4) {
        this.phaseRad = obsPhase;
        this.omegaRadPerMs = this.omega0;
        this.prevSin2 = Math.sin(2 * this.phaseRad);
        this.initialized = true;
        this.lastTimeMs = timeMs;
      }
      outPair[0] = 0;
      outPair[1] = 0.5;
      return false;
    }

    const dtMs = Math.max(1, timeMs - this.lastTimeMs);
    this.lastTimeMs = timeMs;

    // Predict phase forward
    const predPhase = wrapPi(this.phaseRad + this.omegaRadPerMs * dtMs);

    if (pllMag > minPllMag * 0.5) {
      // Phase-wrapped innovation strictly in [-π, π)
      const err = wrapPi(obsPhase - predPhase);
      const gainP = pllMag > minPllMag * 2.0 ? 0.55 : 0.35;
      const gainW = 0.015;
      this.phaseRad = wrapPi(predPhase + gainP * err);
      this.omegaRadPerMs = Math.max(
        this.minOmega,
        Math.min(this.maxOmega, this.omegaRadPerMs + (gainW * err) / dtMs)
      );
    } else {
      // Coast on frequency estimate during brief signal dips
      this.phaseRad = predPhase;
    }

    const currSin2 = Math.sin(2 * this.phaseRad);
    let slotFired = false;
    let alpha = 0.5;

    if (
      pllCount >= 6 &&
      pllMag > minPllMag &&
      this.prevSin2 <= 0 &&
      currSin2 > 0 &&
      timeMs - this.lastSlotFireMs >= this.refractoryMs
    ) {
      slotFired = true;
      this.lastSlotFireMs = timeMs;
      const span = currSin2 - this.prevSin2;
      alpha = span > 1e-12 ? Math.max(0, Math.min(1, -this.prevSin2 / span)) : 0.5;
    }

    this.prevSin2 = currSin2;
    outPair[0] = slotFired ? 1 : 0;
    outPair[1] = alpha;
    return slotFired;
  }
}

/**
 * Bounded Rolling-Shutter Skew Compensator.
 * Maintains a heavily damped, bounded readout-fraction prior α_rs ∈ [0, 0.9]
 * (representing rollingShutterMs / framePeriodMs) so top-to-bottom CMOS scan skew
 * is compensated per angular bin without unstable online overfitting.
 */
export class RollingShutterCompensator {
  private alphaRs = 0.45; // Default bounded prior (~15 ms at 30 fps)
  private frameDtEmaMs = 33.33;
  private lastTimeMs = -Infinity;

  reset(): void {
    this.alphaRs = 0.45;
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
   * Gently update bounded α_rs ∈ [0, 0.9] from an observed vertical readout skew estimate (in ms).
   */
  updateEstimate(measuredSkewMs: number): void {
    if (!Number.isFinite(measuredSkewMs)) return;
    const rawAlpha = Math.max(0, Math.min(0.9, measuredSkewMs / Math.max(10, this.frameDtEmaMs)));
    this.alphaRs = 0.94 * this.alphaRs + 0.06 * rawAlpha;
  }

  /**
   * Current bounded rolling-shutter readout duration across the ROI height in ms (clamped [0, 28 ms]).
   */
  getSkewMs(): number {
    return Math.max(0, Math.min(28, this.alphaRs * this.frameDtEmaMs));
  }

  getAlphaRs(): number {
    return this.alphaRs;
  }
}
