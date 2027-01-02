import { GeometryKalmanTracker } from '../src/decoder/tracker.ts';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SLOT_DURATION_MS, FAST_60FPS_SLOT_DURATION_MS } from '../src/core/modem.ts';
import { encodeMessage } from '../src/core/protocol.ts';
import { fitOrbEllipse, OrbEllipse, ParticleCloudDecoder, ROI_SIZE } from '../src/decoder/cvPipeline.ts';
import { POLAR_HEIGHT, POLAR_WIDTH } from '../src/decoder/glUnwarp.ts';
import { RING_SPECS } from '../src/core/zones.ts';
import { OpticalChannelParams, synthesizeCameraFrame } from '../src/simulator/opticalChannel.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function runOpticalLoopback(
  text: string,
  fps: number,
  params: Partial<OpticalChannelParams>,
  maxSeconds = 8
) {
  const encoded = await encodeMessage(text, 1, true);
  const slotMs = params.slotDurationMs ?? DEFAULT_SLOT_DURATION_MS;
  const decoder = new ParticleCloudDecoder(slotMs);
  const rng = mulberry32(4242);

  const frameDt = 1000 / fps;
  const totalFrames = Math.ceil((maxSeconds * 1000) / frameDt);
  // Start at a non-zero random phase offset to prove unsynchronized lock
  const t0 = 137;

  let decodedText: string | null = null;
  let lockTimeSec = -1;
  let lastRotationDeg = 0;

  for (let f = 0; f < totalFrames; f++) {
    const timeMs = t0 + f * frameDt;
    const rgba = synthesizeCameraFrame(encoded, timeMs, params, rng);
    const telemetry = await decoder.processFrame(rgba, timeMs);
    lastRotationDeg = telemetry.rotationDeg;

    if (telemetry.assembler.complete && telemetry.assembler.text !== null) {
      decodedText = telemetry.assembler.text;
      lockTimeSec = (f * frameDt) / 1000;
      break;
    }
  }

  return { decodedText, lockTimeSec, lastRotationDeg, totalBlocks: encoded.totalBlocks };
}

describe('Phase 1 Synthetic Optical Channel Loopback', () => {
  it('decodes short text at arbitrary 135° rotation + 25° perspective tilt + tremor + noise', async () => {
    const target = 'QuickStart!';
    const res = await runOpticalLoopback(
      target,
      30,
      {
        rotationDeg: 135,
        tiltDeg: 25,
        tiltAxisDeg: 40,
        tremorPx: 4.5,
        noiseSigma: 8,
        theme: 'light',
      },
      6
    );
    expect(res.decodedText).toBe(target);
    expect(res.lockTimeSec).toBeLessThan(3.5);
  });

  it('decodes under heavy Night Shift + specular glare + dark mode + 24fps thermal throttle', async () => {
    const target = 'https://apple.com';
    const res = await runOpticalLoopback(
      target,
      24,
      {
        rotationDeg: 285,
        tiltDeg: 20,
        tremorPx: 3.5,
        noiseSigma: 6,
        nightShift: 0.75,
        glareIntensity: 0.8,
        theme: 'dark',
      },
      10
    );
    expect(res.decodedText).toBe(target);
  });

  it('decodes a multi-block long Japanese URL string end-to-end', async () => {
    const target =
      'https://teduryu.github.io/particle-cloud-code/?hello=青いパーティクルクラウドで長文テスト';
    const res = await runOpticalLoopback(
      target,
      30,
      {
        rotationDeg: 45,
        tiltDeg: 15,
        tremorPx: 3.0,
        noiseSigma: 5,
        theme: 'light',
      },
      25
    );
    expect(res.totalBlocks).toBeGreaterThan(2);
    expect(res.decodedText).toBe(target);
  });

  it('decodes 16-byte payload under 60fps fast profile (66.7ms DBPSK) in under 1.0s', async () => {
    const target = 'QuickStart-v5.0!';
    expect(new TextEncoder().encode(target).length).toBe(16);
    const res = await runOpticalLoopback(
      target,
      60,
      {
        slotDurationMs: FAST_60FPS_SLOT_DURATION_MS,
        rotationDeg: 215,
        tiltDeg: 20,
        tiltAxisDeg: 15,
        tremorPx: 3.0,
        noiseSigma: 6,
        theme: 'light',
      },
      4
    );
    expect(res.decodedText).toBe(target);
    expect(res.lockTimeSec).toBeLessThan(1.0);
  });

  it('decodes cleanly via processPolarFrame using synthetic 120×12 GPU polar-unwarp buffers', async () => {
    const target = 'PolarPathOK!';
    const encoded = await encodeMessage(target, 1, true);
    const slotMs = DEFAULT_SLOT_DURATION_MS;
    const decoder = new ParticleCloudDecoder(slotMs);
    const rng = mulberry32(7777);

    // Mirror glUnwarp.ts fragment shader sampling on CPU to verify processPolarFrame parity
    const synthPolarFromRoi = (rgba: Uint8ClampedArray, e: OrbEllipse): Uint8ClampedArray => {
      const out = new Uint8ClampedArray(POLAR_WIDTH * POLAR_HEIGHT * 4);
      const c = Math.cos(e.phi);
      const s = Math.sin(e.phi);
      const k = Math.max(-0.5, Math.min(0.5, e.projK ?? 0));
      const s1k2 = Math.sqrt(Math.max(1e-6, 1 - k * k));
      const rowsPerRing = POLAR_HEIGHT / 3;
      const bgLum = e.bgLum ?? 220;
      const isDarkBg = bgLum < 85;

      for (let rIdx = 0; rIdx < 3; rIdx++) {
        const rMin = rIdx === 0 ? Math.max(0.08, RING_SPECS[0].rMin + 0.03) : RING_SPECS[rIdx].rMin + 0.03;
        const rMax = RING_SPECS[rIdx].rMax - 0.03;
        for (let dr = 0; dr < rowsPerRing; dr++) {
          const r = rMin + ((dr + 0.5) / rowsPerRing) * (rMax - rMin);
          const pyOut = rIdx * rowsPerRing + dr;
          for (let bin = 0; bin < POLAR_WIDTH; bin++) {
            const theta = ((bin + 0.5) / POLAR_WIDTH) * Math.PI * 2;
            const u = r * Math.cos(theta);
            const v = r * Math.sin(theta);
            const uD = c * u + s * v;
            const vD = -s * u + c * v;
            const invDen = 1 / Math.max(0.25, 1 - k * vD);
            const xe = s1k2 * uD * invDen;
            const ye = (vD - k) * invDen;
            const px = Math.round(e.cx + c * (xe * e.a) - s * (ye * e.b));
            const py = Math.round(e.cy + s * (xe * e.a) + c * (ye * e.b));
            const dst = (pyOut * POLAR_WIDTH + bin) * 4;
            if (px < 0 || px >= ROI_SIZE || py < 0 || py >= ROI_SIZE) {
              out[dst + 3] = 0;
              continue;
            }
            const src = (py * ROI_SIZE + px) * 4;
            const R = rgba[src];
            const G = rgba[src + 1];
            const B = rgba[src + 2];
            const lum = 0.299 * R + 0.587 * G + 0.114 * B;
            const chroma = Math.max(R, G, B) - Math.min(R, G, B);
            const clippedGlare =
              (R >= 253 && G >= 253 && B >= 253) ||
              (!isDarkBg && lum > Math.max(226, bgLum * 0.93) && chroma < 16);
            if (clippedGlare) {
              out[dst + 3] = 0;
              continue;
            }
            const sig = Math.max(-1, Math.min(1, (R - G) / Math.max(72, R + G + 0.35 * B)));
            const u16 = Math.round(Math.max(0, Math.min(65535, (sig * 0.5 + 0.5) * 65535)));
            out[dst] = (u16 >> 8) & 0xff;
            out[dst + 1] = u16 & 0xff;
            out[dst + 2] = 0;
            out[dst + 3] = 255;
          }
        }
      }
      return out;
    };

    const frameDt = 1000 / 30;
    let lastEllipse: OrbEllipse | null = null;
    let decodedText: string | null = null;
    let polarFramesUsed = 0;

    for (let f = 0; f < 150; f++) {
      const timeMs = 137 + f * frameDt;
      const rgba = synthesizeCameraFrame(
        encoded,
        timeMs,
        { rotationDeg: 110, tiltDeg: 25, tiltAxisDeg: 30, tremorPx: 2.0, noiseSigma: 5, theme: 'light' },
        rng
      );

      let tel;
      if (lastEllipse !== null && f % 6 !== 0) {
        const polar = synthPolarFromRoi(rgba, lastEllipse);
        tel = await decoder.processPolarFrame(polar, timeMs, lastEllipse);
        polarFramesUsed++;
      } else {
        tel = await decoder.processFrame(rgba, timeMs);
      }
      if (tel.ellipse.valid) {
        lastEllipse = tel.ellipse;
      } else {
        const fallback = fitOrbEllipse(rgba, ROI_SIZE);
        if (fallback.valid) lastEllipse = fallback;
      }

      if (tel.assembler.complete && tel.assembler.text !== null) {
        decodedText = tel.assembler.text;
        break;
      }
    }

    expect(polarFramesUsed).toBeGreaterThan(15);
    expect(decodedText).toBe(target);
  });

  it('clears pilotLocked on ellipse loss and rapidly re-locks at a rotated orientation without hanging', async () => {
    const target = 'RECOVER-AFTER-LOSS';
    const encoded = await encodeMessage(target, 3, true);
    const decoder = new ParticleCloudDecoder(DEFAULT_SLOT_DURATION_MS);
    const rng = mulberry32(20270102);

    const blankWhite = new Uint8ClampedArray(ROI_SIZE * ROI_SIZE * 4);
    blankWhite.fill(245);

    const frameDt = 1000 / 30;
    let timeMs = 137;

    // 1. Lock at 72° for 25 frames (~0.83s)
    let lockedInitially = false;
    for (let f = 0; f < 25; f++) {
      timeMs += frameDt;
      const rgba = synthesizeCameraFrame(
        encoded,
        timeMs,
        { rotationDeg: 72, tiltDeg: 15, tremorPx: 1.5, noiseSigma: 4, theme: 'light' },
        rng
      );
      const tel = await decoder.processFrame(rgba, timeMs);
      if (tel.pilotLocked) lockedInitially = true;
    }
    expect(lockedInitially).toBe(true);

    // 2. Lose ellipse for 3 blank frames (100ms)
    for (let f = 0; f < 3; f++) {
      timeMs += frameDt;
      const tel = await decoder.processFrame(blankWhite, timeMs);
      expect(tel.ellipse.valid).toBe(false);
      expect(tel.pilotLocked).toBe(false);
    }

    // 3. Re-acquire at 0° (72° jump away) — first re-acquired frame must NOT falsely report pilotLocked=true at SNR=0
    timeMs += frameDt;
    const firstBack = synthesizeCameraFrame(
      encoded,
      timeMs,
      { rotationDeg: 0, tiltDeg: 12, tremorPx: 1.5, noiseSigma: 4, theme: 'light' },
      rng
    );
    const firstBackTel = await decoder.processFrame(firstBack, timeMs);
    expect(firstBackTel.ellipse.valid).toBe(true);
    expect(firstBackTel.pilotLocked).toBe(false);

    // 4. Continue at 0° and verify rapid decode (< 3.5s)
    let decodedText: string | null = null;
    for (let f = 0; f < 105; f++) {
      timeMs += frameDt;
      const rgba = synthesizeCameraFrame(
        encoded,
        timeMs,
        { rotationDeg: 0, tiltDeg: 12, tremorPx: 1.5, noiseSigma: 4, theme: 'light' },
        rng
      );
      const tel = await decoder.processFrame(rgba, timeMs);
      if (tel.assembler.complete && tel.assembler.text !== null) {
        decodedText = tel.assembler.text;
        break;
      }
    }
    expect(decodedText).toBe(target);
  });

  it('defers initial pilot lock while ellipse.tiltWarning (AR < 0.72) is active and locks cleanly once framed', async () => {
    const target = 'https://teduryu.github.io/particle-cloud-code/';
    const encoded = await encodeMessage(target, 3, true);
    const decoder = new ParticleCloudDecoder(DEFAULT_SLOT_DURATION_MS);
    const rng = mulberry32(20270103);

    const frameDt = 1000 / 30;
    let timeMs = 137;

    // 1. Feed 20 frames of severely tilted/cropped orb (55° -> AR ≈ 0.57 < 0.72 -> tiltWarning=true)
    let sawTiltWarning = false;
    for (let f = 0; f < 20; f++) {
      timeMs += frameDt;
      const rgba = synthesizeCameraFrame(
        encoded,
        timeMs,
        { rotationDeg: 42, tiltDeg: 55, tremorPx: 1.0, noiseSigma: 4, theme: 'light' },
        rng
      );
      const tel = await decoder.processFrame(rgba, timeMs);
      if (tel.ellipse.valid && tel.ellipse.tiltWarning) {
        sawTiltWarning = true;
        expect(tel.pilotLocked).toBe(false);
      }
    }
    expect(sawTiltWarning).toBe(true);

    // 2. Frame the orb properly (tiltDeg=10°, default tiltAxisDeg=25° -> effective rot ≈ 25°) and verify rapid lock & 3-block decode
    let lockedFrame = -1;
    let finalRotDeg = -1;
    let decodedText: string | null = null;
    for (let f = 0; f < 180; f++) {
      timeMs += frameDt;
      const rgba = synthesizeCameraFrame(
        encoded,
        timeMs,
        { rotationDeg: 0, tiltDeg: 10, tremorPx: 1.5, noiseSigma: 4, theme: 'light' },
        rng
      );
      const tel = await decoder.processFrame(rgba, timeMs);
      if (lockedFrame === -1 && tel.pilotLocked) {
        lockedFrame = f;
      }
      if (tel.assembler.complete && tel.assembler.text !== null) {
        finalRotDeg = tel.rotationDeg;
        decodedText = tel.assembler.text;
        break;
      }
    }
    expect(lockedFrame).toBeGreaterThanOrEqual(0);
    expect(lockedFrame).toBeLessThan(15);
    expect(Math.abs(finalRotDeg - 25)).toBeLessThan(5);
    expect(decodedText).toBe(target);
  });

  it('requires 2 consistent Stage-B detections to lock projK and self-heals on sustained low SNR', () => {
    const tracker = new GeometryKalmanTracker();
    tracker.update(
      {
        valid: true,
        cx: 64,
        cy: 64,
        a: 44,
        b: 40.8,
        phi: 0.5,
        aspectRatio: 40.8 / 44,
        tiltWarning: false,
        inkStrength: 5.0,
      },
      100
    );

    // First Stage-B detection should NOT lock confidence >= 0.5 immediately
    tracker.updateProjK(0, -0.10, 2.6);
    expect(tracker.getProjKConfidence()).toBeLessThan(0.5);

    // Second consistent detection locks projKConfidence = 1.0
    const lockedK = tracker.updateProjK(-0.05, -0.05, 2.6);
    expect(tracker.getProjKConfidence()).toBe(1.0);
    expect(Math.abs(lockedK)).toBeLessThanOrEqual(0.16);

    // Sustained low SNR (< 1.85 for 4 slots) must relax projKConfidence < 0.5 and damp projK
    for (let i = 0; i < 4; i++) tracker.noteSlotSnr(1.60);
    expect(tracker.getProjKConfidence()).toBeLessThan(0.5);
    expect(Math.abs(tracker.getProjK())).toBeLessThan(Math.abs(lockedK));
  });

  it('normalizes Ring 0/1/2 LLRs onto a unified dimensionless scale within [-2.5, 2.5]', async () => {
    const encoded = await encodeMessage('PHASE1-LLR-NORM-CHECK');
    const decoder = new ParticleCloudDecoder();
    const rng = mulberry32(4242);
    const frameDt = 1000 / 30;
    let timeMs = 100;

    let lockedSlots = 0;
    const ringSum = [0, 0, 0];
    let maxAbsLlrSeen = 0;

    for (let f = 0; f < 60; f++) {
      timeMs += frameDt;
      const rgba = synthesizeCameraFrame(
        encoded,
        timeMs,
        { rotationDeg: 18, tiltDeg: 12, tremorPx: 1.0, noiseSigma: 3, theme: 'light' },
        rng
      );
      const tel = await decoder.processFrame(rgba, timeMs);
      if (tel.pilotLocked && tel.slotFired && tel.ringStats) {
        lockedSlots++;
        for (let r = 0; r < 3; r++) {
          ringSum[r] += tel.ringStats[r].meanAbsLlr;
          if (tel.ringStats[r].meanAbsLlr > maxAbsLlrSeen) {
            maxAbsLlrSeen = tel.ringStats[r].meanAbsLlr;
          }
        }
      }
    }

    expect(lockedSlots).toBeGreaterThanOrEqual(8);
    const r0 = ringSum[0] / lockedSlots;
    const r1 = ringSum[1] / lockedSlots;
    const r2 = ringSum[2] / lockedSlots;
    expect(maxAbsLlrSeen).toBeLessThanOrEqual(2.5);
    expect(r0).toBeGreaterThan(0.25);
    expect(r1).toBeGreaterThan(0.25);
    expect(r2).toBeGreaterThan(0.25);
    // R0/R2 meanAbsLlr ratio must be equalized near 1.0 (not 2.2x+ raw amplitude disparity)
    const r0ToR2 = r0 / r2;
    expect(r0ToR2).toBeGreaterThan(0.6);
    expect(r0ToR2).toBeLessThan(1.5);
  });

  it('applies tiltWarning hysteresis (enter <0.72, exit >=0.75) cleanly in GeometryKalmanTracker', () => {
    const tracker = new GeometryKalmanTracker();
    const mk = (ar: number) => ({
      valid: true,
      cx: 64,
      cy: 64,
      a: 40,
      b: 40 * ar,
      phi: 0,
      aspectRatio: ar,
      tiltWarning: ar < 0.72,
      inkStrength: 5.0,
    });
    // Start well-framed (AR=0.90) -> tiltWarning false
    expect(tracker.update(mk(0.90), 100).tiltWarning).toBe(false);
    // Drop sharply into tilted region (AR=0.62) until smoothed AR < 0.72 -> enters tiltWarning
    let entered = false;
    let t = 100;
    for (let i = 0; i < 6; i++) {
      t += 33;
      if (tracker.update(mk(0.62), t).tiltWarning) {
        entered = true;
        break;
      }
    }
    expect(entered).toBe(true);
    // Recover gradually to AR=0.74 -> hysteresis must keep tiltWarning true until smoothed AR >= 0.75
    t += 33;
    const mid = tracker.update(mk(0.74), t);
    expect(mid.aspectRatio).toBeLessThan(0.75);
    expect(mid.tiltWarning).toBe(true);
    // Recover cleanly to AR=0.88 -> exits tiltWarning
    let exited = false;
    for (let i = 0; i < 6; i++) {
      t += 33;
      if (!tracker.update(mk(0.88), t).tiltWarning) {
        exited = true;
        break;
      }
    }
    expect(exited).toBe(true);
  });

  it('populates Phase 4 additive telemetry (slotDecodeMs, biasScale, softSlotCount, invalidEllipseCount) and resets cleanly', async () => {
    const encoded = await encodeMessage('PHASE4-TELEMETRY-TEST');
    const decoder = new ParticleCloudDecoder();
    const rng = mulberry32(9001);
    const frameDt = 1000 / 30;
    let timeMs = 100;

    // 1. Feed 2 blank frames -> invalidEllipseCount increments to 2
    const blank = new Uint8ClampedArray(128 * 128 * 4).fill(255);
    const telInv1 = await decoder.processFrame(blank, timeMs);
    expect(telInv1.ellipse.valid).toBe(false);
    expect(telInv1.invalidEllipseCount).toBe(1);
    timeMs += frameDt;
    const telInv2 = await decoder.processFrame(blank, timeMs);
    expect(telInv2.invalidEllipseCount).toBe(2);

    // 2. Feed valid frames until at least one locked slot fires
    let sawSlotTiming = false;
    let maxSoftSlots = 0;
    let sawBiasScale = false;
    for (let f = 0; f < 45; f++) {
      timeMs += frameDt;
      const rgba = synthesizeCameraFrame(
        encoded,
        timeMs,
        { rotationDeg: 24, tiltDeg: 10, tremorPx: 1.0, noiseSigma: 3, theme: 'light' },
        rng
      );
      const tel = await decoder.processFrame(rgba, timeMs);
      expect(tel.invalidEllipseCount).toBe(2);
      if (tel.slotFired) {
        expect(typeof tel.slotDecodeMs).toBe('number');
        expect(tel.slotDecodeMs!).toBeGreaterThanOrEqual(0);
        sawSlotTiming = true;
      } else {
        expect(tel.slotDecodeMs).toBeUndefined();
      }
      if (tel.softSlotCount !== undefined && tel.softSlotCount > maxSoftSlots) {
        maxSoftSlots = tel.softSlotCount;
      }
      if (tel.ringStats && tel.ringStats.length === 3) {
        for (const r of tel.ringStats) {
          expect(r.biasScale).toBeGreaterThanOrEqual(0.75);
          expect(r.biasScale).toBeLessThanOrEqual(1.25);
        }
        sawBiasScale = true;
      }
      expect(typeof tel.tiltWarnStreak).toBe('number');
      expect(typeof tel.projKConfidence).toBe('number');
    }

    expect(sawSlotTiming).toBe(true);
    expect(sawBiasScale).toBe(true);
    expect(maxSoftSlots).toBeGreaterThan(0);

    // 3. Reset clears invalidEllipseCount and softSlotCount
    decoder.reset();
    timeMs += frameDt;
    const telAfterReset = await decoder.processFrame(blank, timeMs);
    expect(telAfterReset.invalidEllipseCount).toBe(1);
    expect(telAfterReset.softSlotCount).toBe(0);
  });
});
