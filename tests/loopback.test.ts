import { describe, expect, it } from 'vitest';
import { DEFAULT_SLOT_DURATION_MS, FAST_60FPS_SLOT_DURATION_MS } from '../src/core/modem.ts';
import { encodeMessage } from '../src/core/protocol.ts';
import { ParticleCloudDecoder } from '../src/decoder/cvPipeline.ts';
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
});
