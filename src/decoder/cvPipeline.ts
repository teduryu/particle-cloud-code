import { SLOT_DURATIONS_MS } from '../core/modem.ts';
import { ReceiverStatus, StreamReceiver } from '../core/protocol.ts';
import { DATA_ZONES, wrapAngle } from '../core/zones.ts';
import { demodulate } from './demodulator.ts';
import { fitOrbEllipse, OrbEllipse, ROI_SIZE } from './orbDetector.ts';
import {
  buildCellMap,
  cellDelays,
  CellMap,
  findOrientations,
  Orientation,
  rowDelay,
} from './orientation.ts';
import { createPolarFrame, PolarFrame, POLAR_TEXELS, samplePolar } from './polar.ts';
import { GeometryKalmanTracker, RollingShutterCompensator } from './tracker.ts';

export type { OrbEllipse } from './orbDetector.ts';
export { fitOrbEllipse, ROI_SIZE } from './orbDetector.ts';

export interface FrameTelemetry {
  ellipse: OrbEllipse;
  rotationDeg: number;
  /** Perspective strength currently assumed. */
  projK: number;
  /** Pilot match relative to the average over all rotations. */
  pilotSnr: number;
  pilotLocked: boolean;
  /** Typical pilot amplitude in linear R - G. */
  pilotAmp: number;
  /** True on the frame that completed a slot and ran the decoder. */
  slotFired: boolean;
  /** Time spent on demodulation and decoding in ms (when slotFired). */
  decodeMs?: number;
  /** Slot length (ms) recognised from the pilot tone. */
  slotMs: number;
  rsSkewMs: number;
  invalidEllipseCount: number;
  /** LLRs of the newest complete slot, one per data cell. */
  slotLlr: Float32Array;
  receiver: ReceiverStatus;
}

/** Raw frames are kept this long and re-read whenever the orientation estimate improves. */
const BUFFER_MS = 2000;
/** Window for the orientation estimate; longer resists noise, shorter follows a turning hand. */
const ORIENTATION_MS = 1300;
const MAX_FRAMES = 260;
/** Pilot match above which the orientation counts as found. */
export const LOCK_SCORE = 3.2;
/** Agreeing evaluations after which the slot length is no longer questioned. */
const SPEED_VOTES = 4;
/** Seconds without an orb after which everything collected is dropped. */
const FORGET_MS = 4000;

/**
 * Camera frames in, text out.
 *
 * frame -> ellipse -> polar colour map -> ring buffer
 * once per slot: pilots -> rotation, perspective, slot clock -> cell histories -> LLRs -> receiver
 *
 * LLRs are stored per pattern cell and slot, so they stay valid when the camera turns, moves or
 * loses the orb for a moment.
 */
export class ParticleCloudDecoder {
  private readonly tracker = new GeometryKalmanTracker();
  private readonly shutter = new RollingShutterCompensator();
  private readonly receiver = new StreamReceiver();
  private readonly pool: PolarFrame[] = [];
  private frames: PolarFrame[] = [];
  private readonly delay = new Float32Array(POLAR_TEXELS);
  private readonly cellMap: CellMap = {
    cell: new Int16Array(POLAR_TEXELS),
    weight: new Float32Array(POLAR_TEXELS),
  };
  private orientation: Orientation | null = null;
  private originMs: number | null = null;
  private lastEvaluatedSlot = -Infinity;
  private lastTimeMs = -Infinity;
  private lastOrbMs = -Infinity;
  private lastEllipse: OrbEllipse | null = null;
  private pilotAmp = 0;
  private invalidEllipseCount = 0;
  private slotLlr: Float32Array = new Float32Array(DATA_ZONES);

  /** Slot length in use; only a guess until `speedVotes` reaches SPEED_VOTES. */
  private slotMs: number;
  private speedVotes = 0;

  /** @param speeds slot lengths (ms) the sender may be using */
  constructor(private readonly speeds: readonly number[] = SLOT_DURATIONS_MS) {
    this.slotMs = Math.min(...speeds);
  }

  reset(): void {
    this.tracker.reset();
    this.shutter.reset();
    this.receiver.reset();
    this.pool.push(...this.frames);
    this.frames = [];
    this.orientation = null;
    this.originMs = null;
    this.lastEvaluatedSlot = -Infinity;
    this.lastTimeMs = -Infinity;
    this.lastOrbMs = -Infinity;
    this.lastEllipse = null;
    this.pilotAmp = 0;
    this.slotMs = Math.min(...this.speeds);
    this.speedVotes = 0;
    this.invalidEllipseCount = 0;
    this.slotLlr = new Float32Array(DATA_ZONES);
  }

  /** One square RGBA crop of the camera picture. */
  processFrame(rgba: Uint8ClampedArray, timeMs: number, size = ROI_SIZE): FrameTelemetry {
    const ellipse = this.findOrb(rgba, timeMs, size);
    if (!ellipse.valid || timeMs <= this.lastTimeMs) return this.telemetry(ellipse, false);
    const frame = this.pool.pop() ?? createPolarFrame();
    samplePolar(rgba, size, ellipse, frame);
    return this.push(frame, timeMs, ellipse);
  }

  private findOrb(rgba: Uint8ClampedArray, timeMs: number, size: number): OrbEllipse {
    const raw = fitOrbEllipse(rgba, size, this.lastEllipse);
    if (!raw.valid) {
      this.invalidEllipseCount++;
      this.lastEllipse = null;
      if (this.lastOrbMs > 0 && timeMs - this.lastOrbMs > FORGET_MS) this.reset();
      return raw;
    }
    const ellipse = this.tracker.update(raw, timeMs);
    this.lastEllipse = ellipse;
    this.lastOrbMs = timeMs;
    return ellipse;
  }

  private push(frame: PolarFrame, timeMs: number, ellipse: OrbEllipse): FrameTelemetry {
    frame.timeMs = timeMs;
    this.shutter.observeFrameTime(timeMs);
    this.lastTimeMs = timeMs;
    this.frames.push(frame);
    while (this.frames.length > MAX_FRAMES || timeMs - this.frames[0].timeMs > BUFFER_MS) {
      this.pool.push(this.frames.shift()!);
    }
    if (this.receiver.getStatus().complete) return this.telemetry(ellipse, false);

    // Run once per slot; before the clock is known, once per slot length.
    const slotNow =
      this.originMs === null
        ? Math.floor(timeMs / this.slotMs)
        : Math.floor((timeMs - this.originMs) / this.slotMs);
    if (slotNow === this.lastEvaluatedSlot) return this.telemetry(ellipse, false);
    if (timeMs - this.frames[0].timeMs < 2.8 * this.slotMs) return this.telemetry(ellipse, false);
    this.lastEvaluatedSlot = slotNow;
    const t0 = performance.now();
    this.evaluate(timeMs, ellipse);
    return this.telemetry(ellipse, true, performance.now() - t0);
  }

  private evaluate(timeMs: number, ellipse: OrbEllipse): void {
    rowDelay(ellipse, ROI_SIZE, this.shutter.getSkewMs(), this.delay);
    const recent = this.frames.filter((f) => timeMs - f.timeMs <= ORIENTATION_MS);
    const guesses = this.orientations(recent, ellipse);
    if (guesses.length === 0) return;
    this.orientation = guesses[0];
    this.originMs = this.alignOrigin(guesses[0].slotOriginMs, timeMs);

    const main = this.readSlots(guesses[0], this.originMs, timeMs, ellipse);
    if (main) {
      this.pilotAmp = main.pilotAmp;
      main.llr.forEach((llr, i) => this.receiver.setSlot(main.firstSlot + i, llr));
      this.slotLlr = main.llr[main.llr.length - 1];
      if (this.receiver.decode().complete) return;
    }

    // While the pilots are ambiguous, also read the buffer as the runner-up orientations.
    if (this.receiver.getStatus().frameBytes !== null) return;
    for (const g of guesses.slice(1)) {
      if (g.score < 0.72 * guesses[0].score) break;
      const origin = this.alignOrigin(g.slotOriginMs, timeMs);
      const alt = this.readSlots(g, origin, timeMs, ellipse);
      if (!alt) continue;
      const trial = new StreamReceiver();
      alt.llr.forEach((llr, i) => trial.setSlot(alt.firstSlot + i, llr));
      if (trial.decode().frameBytes !== null) {
        this.receiver.reset();
        alt.llr.forEach((llr, i) => this.receiver.setSlot(alt.firstSlot + i, llr));
        this.receiver.decode();
        this.orientation = g;
        this.originMs = origin;
        return;
      }
    }
  }

  /** Orientation candidates; while the sender's speed is unknown, all speeds compete. */
  private orientations(recent: PolarFrame[], ellipse: OrbEllipse): Orientation[] {
    const known = this.speedVotes >= SPEED_VOTES || this.receiver.getStatus().frameBytes !== null;
    const span = recent[recent.length - 1].timeMs - recent[0].timeMs;
    let best: Orientation[] = [];
    let bestSpeed = this.slotMs;
    for (const speed of known ? [this.slotMs] : this.speeds) {
      if (span < 2.8 * speed) continue;
      const found = findOrientations(recent, this.delay, ellipse, speed, 3);
      if (found.length > 0 && (best.length === 0 || found[0].score > best[0].score)) {
        best = found;
        bestSpeed = speed;
      }
    }
    if (best.length === 0) return best;
    if (bestSpeed === this.slotMs) {
      if (best[0].score >= LOCK_SCORE) this.speedVotes++;
    } else {
      // Slots cut with another length are meaningless.
      this.slotMs = bestSpeed;
      this.speedVotes = 1;
      this.originMs = null;
      this.lastEvaluatedSlot = -Infinity;
      this.receiver.reset();
    }
    return best;
  }

  private readSlots(o: Orientation, originMs: number, timeMs: number, ellipse: OrbEllipse) {
    buildCellMap(o, ellipse.phi, this.cellMap);
    const lastSlot = Math.floor((timeMs - originMs) / this.slotMs) - 1;
    return demodulate(
      this.frames,
      this.cellMap,
      cellDelays(this.cellMap, this.delay),
      originMs,
      this.slotMs,
      lastSlot
    );
  }

  /** Keep slot numbers continuous: pick the even-slot start closest to the previous clock. */
  private alignOrigin(measured: number, timeMs: number): number {
    const cycle = 2 * this.slotMs;
    const reference = this.originMs ?? timeMs;
    return measured + Math.round((reference - measured) / cycle) * cycle;
  }

  private telemetry(ellipse: OrbEllipse, slotFired: boolean, decodeMs?: number): FrameTelemetry {
    const receiver = this.receiver.getStatus();
    const score = this.orientation?.score ?? 0;
    return {
      ellipse,
      rotationDeg: (wrapAngle(this.orientation?.thetaRad ?? 0) * 180) / Math.PI,
      projK: this.orientation?.projK ?? 0,
      pilotSnr: score,
      pilotLocked: ellipse.valid && (score >= LOCK_SCORE || receiver.frameBytes !== null),
      pilotAmp: this.pilotAmp,
      slotFired,
      decodeMs,
      slotMs: this.slotMs,
      rsSkewMs: this.shutter.getSkewMs(),
      invalidEllipseCount: this.invalidEllipseCount,
      slotLlr: this.slotLlr,
      receiver,
    };
  }
}
