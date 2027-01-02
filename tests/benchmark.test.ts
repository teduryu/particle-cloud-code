import { describe, expect, it } from 'vitest';
import { DEFAULT_SLOT_DURATION_MS } from '../src/core/modem.ts';
import { encodeMessage } from '../src/core/protocol.ts';
import { DATA_ZONE_LIST } from '../src/core/zones.ts';
import { ParticleCloudDecoder, ROI_SIZE } from '../src/decoder/cvPipeline.ts';
import {
  BenchmarkPreset,
  createSimulatorScratch,
  REALISTIC_BENCHMARK_PRESETS,
  SimulatedFrameMeta,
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

export interface TrialResult {
  decoded: boolean;
  ttfdSec: number;
  pilotLockSec: number;
  meanPilotSnr: number;
  rawZoneBer: number;
  meanSoftMargin: number;
  meanCenterShiftErrPx: number;
  avgDecodeMs: number;
  framesProcessed: number;
}

export interface AggregatedBenchmarkResult {
  id: string;
  trials: number;
  passRate: number;
  medianTtfdSec: number;
  meanPilotSnr: number;
  meanRawZoneBer: number;
  meanSoftMargin: number;
  meanCenterShiftErrPx: number;
  avgDecodeMs: number;
}

async function runSingleTrial(
  preset: BenchmarkPreset,
  payload: string,
  seed: number,
  t0: number
): Promise<TrialResult> {
  const encoded = await encodeMessage(payload, 1, true);
  const slotMs = preset.params.slotDurationMs ?? DEFAULT_SLOT_DURATION_MS;
  const decoder = new ParticleCloudDecoder(slotMs);
  const rng = mulberry32(seed);
  const scratch = createSimulatorScratch(ROI_SIZE);
  const meta: SimulatedFrameMeta = {
    trueOriginPx: [0, 0],
    ellipseMidpointPx: [0, 0],
    glareCenterPx: [0, 0],
    rotationDegEffective: 0,
  };

  const frameDt = 1000 / preset.fps;
  const totalFrames = Math.ceil((preset.maxSeconds * 1000) / frameDt);

  let decoded = false;
  let ttfdSec = -1;
  let pilotLockSec = -1;
  let snrSum = 0;
  let decodeMsSum = 0;
  let framesProcessed = 0;

  let bitErrors = 0;
  let totalBits = 0;
  let softMarginSum = 0;
  let centerErrSum = 0;
  let centerErrCount = 0;

  const jitterMs = preset.frameJitterMs ?? 0;
  let lastTimeMs = t0 - frameDt;
  for (let f = 0; f < totalFrames; f++) {
    const rawTimeMs = t0 + f * frameDt + (jitterMs > 0 ? (rng() - 0.5) * 2 * jitterMs : 0);
    const timeMs = Math.max(lastTimeMs + 4, rawTimeMs);
    lastTimeMs = timeMs;
    const rgba = synthesizeCameraFrame(encoded, timeMs, preset.params, rng, scratch, meta);
    const start = performance.now();
    const tel = await decoder.processFrame(rgba, timeMs);
    decodeMsSum += performance.now() - start;
    framesProcessed++;

    snrSum += tel.pilotSnr;
    if (pilotLockSec < 0 && tel.pilotLocked) {
      pilotLockSec = (f * frameDt) / 1000;
    }

    if (tel.ellipse.valid) {
      const dx = tel.ellipse.cx - meta.trueOriginPx[0];
      const dy = tel.ellipse.cy - meta.trueOriginPx[1];
      centerErrSum += Math.hypot(dx, dy);
      centerErrCount++;
    }

    // Measure raw zone BER & signed soft-decision margin on every fired slot
    if (tel.slotFired && tel.pilotLocked) {
      // Diagnostic raw-BER alignment: decoder integrates over [timeMs - slotMs, timeMs],
      // centered approximately half a slot earlier (static offset; small PLL jitter may shift boundary frames)
      const slotCenterMs = timeMs - slotMs * 0.5;
      const slotIdx =
        ((Math.floor(slotCenterMs / slotMs) % encoded.slots.length) + encoded.slots.length) %
        encoded.slots.length;
      const gtBytes = encoded.slots[slotIdx];

      for (let i = 0; i < DATA_ZONE_LIST.length; i++) {
        const dz = DATA_ZONE_LIST[i];
        const gtBit = (gtBytes[i >> 3] >> (7 - (i & 7))) & 1;
        const expectedSign = gtBit === 1 ? 1 : -1;
        const measured = tel.zoneDiffs[dz.id];
        if ((measured >= 0 ? 1 : -1) !== expectedSign) {
          bitErrors++;
        }
        softMarginSum += expectedSign * measured;
        totalBits++;
      }
    }

    if (tel.assembler.complete && tel.assembler.text === payload) {
      decoded = true;
      ttfdSec = (f * frameDt) / 1000;
      break;
    }
  }

  return {
    decoded,
    ttfdSec,
    pilotLockSec,
    meanPilotSnr: framesProcessed > 0 ? snrSum / framesProcessed : 0,
    rawZoneBer: totalBits > 0 ? bitErrors / totalBits : 1.0,
    meanSoftMargin: totalBits > 0 ? softMarginSum / totalBits : 0,
    meanCenterShiftErrPx: centerErrCount > 0 ? centerErrSum / centerErrCount : -1,
    avgDecodeMs: framesProcessed > 0 ? decodeMsSum / framesProcessed : 0,
    framesProcessed,
  };
}

async function evaluatePresetMultiTrial(
  preset: BenchmarkPreset,
  payload: string,
  trials: number
): Promise<AggregatedBenchmarkResult> {
  const slotMs = preset.params.slotDurationMs ?? DEFAULT_SLOT_DURATION_MS;
  const runs: TrialResult[] = [];
  for (let t = 0; t < trials; t++) {
    // Stratified phase offsets across [0, slotMs) + distinct seeds
    const t0 = 60 + ((t * Math.floor(slotMs / trials) + 37) % slotMs);
    runs.push(await runSingleTrial(preset, payload, 20270102 + t * 7919, t0));
  }

  const passed = runs.filter((r) => r.decoded);
  const ttfds = passed.map((r) => r.ttfdSec).sort((a, b) => a - b);
  const medianTtfdSec = ttfds.length > 0 ? ttfds[Math.floor(ttfds.length / 2)] : -1;

  return {
    id: preset.id,
    trials,
    passRate: passed.length / trials,
    medianTtfdSec,
    meanPilotSnr: runs.reduce((s, r) => s + r.meanPilotSnr, 0) / trials,
    meanRawZoneBer: runs.reduce((s, r) => s + r.rawZoneBer, 0) / trials,
    meanSoftMargin: runs.reduce((s, r) => s + r.meanSoftMargin, 0) / trials,
    meanCenterShiftErrPx: runs.reduce((s, r) => s + r.meanCenterShiftErrPx, 0) / trials,
    avgDecodeMs: runs.reduce((s, r) => s + r.avgDecodeMs, 0) / trials,
  };
}

const BENCH_TRIALS = Math.max(1, Number(process.env.BENCH_TRIALS ?? 3));
const NOISE_STRESS_FRAMES = Math.max(60, Number(process.env.BENCH_NOISE_FRAMES ?? 300));

describe('Realistic Optical Channel Benchmark Harness (v5 Phase 4 — Audited)', () => {
  it('is 100% deterministic for identical seeds and guards invalid parameters', async () => {
    const encoded = await encodeMessage('QuickStart!', 1, true);
    const preset = REALISTIC_BENCHMARK_PRESETS.find((p) => p.id === 'combined_stress_handheld')!;
    const f1 = synthesizeCameraFrame(encoded, 420.5, preset.params, mulberry32(999));
    const f2 = synthesizeCameraFrame(encoded, 420.5, preset.params, mulberry32(999));
    expect(f1).toEqual(f2);

    // Defensive parameter guard check (NaN / div-by-zero)
    expect(() => synthesizeCameraFrame(encoded, 100, { slotDurationMs: 0 })).toThrow();
    const edgeFrame = synthesizeCameraFrame(
      encoded,
      100,
      { glareIntensity: 0.5, glareRadiusPx: 0, tiltDeg: 120, exposureSamples: Number.NaN },
      mulberry32(7)
    );
    expect(edgeFrame.length).toBe(ROI_SIZE * ROI_SIZE * 4);
  });

  it('produces repeatable multi-trial BER, TTFD, soft margin, and center-shift scores across 8 presets', async () => {
    const results: AggregatedBenchmarkResult[] = [];
    for (const preset of REALISTIC_BENCHMARK_PRESETS) {
      results.push(await evaluatePresetMultiTrial(preset, 'QuickStart!', BENCH_TRIALS));
    }

    const rows = results.map((r) => ({
      scenario: r.id,
      pass_rate: `${Math.round(r.passRate * 100)}%`,
      med_ttfd_s: r.medianTtfdSec >= 0 ? r.medianTtfdSec.toFixed(2) : 'TIMEOUT',
      raw_ber: `${(r.meanRawZoneBer * 100).toFixed(1)}%`,
      soft_mgn: r.meanSoftMargin.toFixed(4),
      ctr_err_px: r.meanCenterShiftErrPx.toFixed(2),
      pilot_snr: r.meanPilotSnr.toFixed(2),
      cpu_ms: r.avgDecodeMs.toFixed(2),
    }));
    console.table(rows);

    const byId = new Map(results.map((r) => [r.id, r]));
    const clean = byId.get('clean_baseline')!;
    const handheld = byId.get('handheld_realistic_30fps')!;
    const steep30 = byId.get('steep_tilt_30deg')!;
    const steep35 = byId.get('steep_tilt_35deg')!;
    const glare = byId.get('soft_specular_glare')!;
    const nightShift = byId.get('heavy_night_shift_awb')!;

    // Core v5 pass assertions
    expect(clean.passRate).toBe(1);
    expect(clean.medianTtfdSec).toBeLessThan(1.2);
    expect(clean.meanRawZoneBer).toBeLessThan(0.05);
    expect(handheld.passRate).toBeGreaterThanOrEqual(0.66);

    // Quantify real projective center-shift error under 30°/35° tilt (target for Phase 3 homography)
    expect(steep30.meanCenterShiftErrPx).toBeGreaterThan(clean.meanCenterShiftErrPx + 2.0);
    expect(steep35.meanCenterShiftErrPx).toBeGreaterThan(steep30.meanCenterShiftErrPx);

    // Phase 3 steep-tilt projective homography resilience (30° and 35° perspective tilt)
    expect(steep30.passRate).toBe(1);
    expect(steep35.passRate).toBe(1);

    // Phase 2/3 glare & warm AWB resilience: Night Shift maintains clean-level margin and 100% pass rate
    expect(glare.meanRawZoneBer).toBeGreaterThan(clean.meanRawZoneBer);
    expect(nightShift.passRate).toBe(1);
    expect(nightShift.meanSoftMargin).toBeGreaterThan(clean.meanSoftMargin * 0.70);
  }, 60000);

  it('measures multi-block 45 B URL TTFD baseline and verifies 0 false accepts under pure noise', async () => {
    const url45 = 'https://teduryu.github.io/particle-cloud-code';
    expect(new TextEncoder().encode(url45).length).toBe(45);

    const cleanPreset = REALISTIC_BENCHMARK_PRESETS.find((p) => p.id === 'clean_baseline')!;
    const urlRun = await runSingleTrial(
      { ...cleanPreset, maxSeconds: 12 },
      url45,
      20270102,
      137
    );
    expect(urlRun.decoded).toBe(true);
    expect(urlRun.ttfdSec).toBeLessThan(3.8); // Phase 4 v5: 2-block 45 B URL (~2.4s cycle + lock, ~2x faster than v4.2 4.8-6.4s)

    // Zero-signal pure-noise false-accept stress test (Phase 4 CRC-24 gate baseline)
    const decoder = new ParticleCloudDecoder(DEFAULT_SLOT_DURATION_MS);
    const rng = mulberry32(1337);
    const noiseRgba = new Uint8ClampedArray(ROI_SIZE * ROI_SIZE * 4);
    let falseAccepts = 0;
    for (let f = 0; f < NOISE_STRESS_FRAMES; f++) {
      for (let i = 0; i < noiseRgba.length; i += 4) {
        noiseRgba[i] = Math.floor(rng() * 256);
        noiseRgba[i + 1] = Math.floor(rng() * 256);
        noiseRgba[i + 2] = Math.floor(rng() * 256);
        noiseRgba[i + 3] = 255;
      }
      const tel = await decoder.processFrame(noiseRgba, f * (1000 / 30));
      if (tel.assembler.complete) {
        falseAccepts++;
        decoder.reset();
      }
    }
    expect(falseAccepts).toBe(0);
  }, 30000);

  it('decodes 46 B URL under realistic iPhone 60fps impairments (dynamic AWB, 50Hz flicker, 4:2:0, jitter)', async () => {
    const url46 = 'https://teduryu.github.io/particle-cloud-code/';
    expect(new TextEncoder().encode(url46).length).toBe(46);

    const iphonePreset: BenchmarkPreset = {
      id: 'real_iphone_60fps_46url',
      label: 'Real iPhone 60fps 46B URL (15° proj tilt, dynamic AWB, 50Hz flicker, 4:2:0, jitter)',
      fps: 60,
      maxSeconds: 14,
      frameJitterMs: 2.5,
      params: {
        rotationDeg: 352,
        tiltDeg: 15,
        tiltAxisDeg: 30,
        projectiveTilt: true,
        focalRatio: 3.0,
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
    };

    const run = await runSingleTrial(iphonePreset, url46, 20270102, 211);
    console.log(
      `[real_iphone_60fps_46url] decoded=${run.decoded} ttfd=${run.ttfdSec.toFixed(2)}s lock=${run.pilotLockSec.toFixed(2)}s ber=${(run.rawZoneBer * 100).toFixed(1)}% snr=${run.meanPilotSnr.toFixed(2)}`
    );
    expect(run.decoded).toBe(true);
    expect(run.ttfdSec).toBeLessThan(10.0);
  }, 45000);
});
