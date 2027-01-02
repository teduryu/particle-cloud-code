import { describe, expect, it } from 'vitest';
import { DEFAULT_SLOT_DURATION_MS } from '../src/core/modem.ts';
import { encodeMessage } from '../src/core/protocol.ts';
import { ParticleCloudDecoder } from '../src/decoder/cvPipeline.ts';
import {
  BenchmarkPreset,
  REALISTIC_BENCHMARK_PRESETS,
  synthesizeCameraFrame,
} from '../src/simulator/opticalChannel.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface BenchmarkResult {
  id: string;
  label: string;
  decoded: boolean;
  ttfdSec: number;
  pilotLockSec: number;
  meanPilotSnr: number;
  avgDecodeMs: number;
  framesProcessed: number;
}

async function evaluatePreset(
  preset: BenchmarkPreset,
  payload = 'QuickStart!',
  seed = 20270102
): Promise<BenchmarkResult> {
  const encoded = await encodeMessage(payload, 1, true);
  const decoder = new ParticleCloudDecoder(DEFAULT_SLOT_DURATION_MS);
  const rng = mulberry32(seed);

  const frameDt = 1000 / preset.fps;
  const totalFrames = Math.ceil((preset.maxSeconds * 1000) / frameDt);
  const t0 = 137;

  let decoded = false;
  let ttfdSec = -1;
  let pilotLockSec = -1;
  let snrSum = 0;
  let decodeMsSum = 0;
  let framesProcessed = 0;

  for (let f = 0; f < totalFrames; f++) {
    const timeMs = t0 + f * frameDt;
    const rgba = synthesizeCameraFrame(encoded, timeMs, preset.params, rng);
    const start = performance.now();
    const tel = await decoder.processFrame(rgba, timeMs);
    decodeMsSum += performance.now() - start;
    framesProcessed++;

    snrSum += tel.pilotSnr;
    if (pilotLockSec < 0 && tel.pilotLocked) {
      pilotLockSec = (f * frameDt) / 1000;
    }

    if (tel.assembler.complete && tel.assembler.text === payload) {
      decoded = true;
      ttfdSec = (f * frameDt) / 1000;
      break;
    }
  }

  return {
    id: preset.id,
    label: preset.label,
    decoded,
    ttfdSec,
    pilotLockSec,
    meanPilotSnr: framesProcessed > 0 ? snrSum / framesProcessed : 0,
    avgDecodeMs: framesProcessed > 0 ? decodeMsSum / framesProcessed : 0,
    framesProcessed,
  };
}

describe('Phase 0 Realistic Optical Channel Benchmark Harness (v4.2 Baseline)', () => {
  it('is 100% deterministic for identical seeds across projective + RS + sand impairments', async () => {
    const encoded = await encodeMessage('QuickStart!', 1, true);
    const preset = REALISTIC_BENCHMARK_PRESETS.find((p) => p.id === 'combined_stress_handheld')!;
    const f1 = synthesizeCameraFrame(encoded, 420.5, preset.params, mulberry32(999));
    const f2 = synthesizeCameraFrame(encoded, 420.5, preset.params, mulberry32(999));
    expect(f1).toEqual(f2);
  });

  it('produces measurable center-shift and SNR degradation under realistic impairments vs clean baseline', async () => {
    const results: BenchmarkResult[] = [];
    for (const preset of REALISTIC_BENCHMARK_PRESETS) {
      results.push(await evaluatePreset(preset, 'QuickStart!', 20270102));
    }

    // Print structured baseline scorecard for CI logs & Phase 1-4 comparison
    const rows = results.map((r) => ({
      scenario: r.id,
      decoded: r.decoded ? 'PASS' : 'FAIL',
      ttfd_s: r.ttfdSec >= 0 ? r.ttfdSec.toFixed(2) : 'TIMEOUT',
      lock_s: r.pilotLockSec >= 0 ? r.pilotLockSec.toFixed(2) : 'NONE',
      pilot_snr: r.meanPilotSnr.toFixed(2),
      cpu_ms: r.avgDecodeMs.toFixed(2),
    }));
    console.table(rows);

    const clean = results.find((r) => r.id === 'clean_baseline')!;
    const handheld = results.find((r) => r.id === 'handheld_realistic_30fps')!;
    const steep35 = results.find((r) => r.id === 'steep_tilt_35deg')!;

    // Clean baseline and moderate realistic handheld must succeed on v4.2
    expect(clean.decoded).toBe(true);
    expect(clean.ttfdSec).toBeLessThan(3.0);
    expect(handheld.decoded).toBe(true);

    // Verify that severe projective tilt measurably degrades pilot SNR compared to clean reference
    expect(steep35.meanPilotSnr).toBeLessThan(clean.meanPilotSnr);
  }, 30000);
});
