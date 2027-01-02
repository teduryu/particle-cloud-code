import { describe, expect, it } from 'vitest';
import { SLOT_DURATIONS_MS } from '../src/core/modem.ts';
import { encodeMessage } from '../src/core/protocol.ts';
import { FrameTelemetry, ParticleCloudDecoder, ROI_SIZE } from '../src/decoder/cvPipeline.ts';
import { warmUp } from '../src/decoder/warmUp.ts';
import {
  BenchmarkPreset,
  createSimulatorScratch,
  OpticalChannelParams,
  REALISTIC_BENCHMARK_PRESETS,
  synthesizeCameraFrame,
} from '../src/simulator/opticalChannel.ts';
import { seeded } from './random.ts';

const SHORT_TEXT = 'QuickStart!';
const URL_TEXT = 'https://teduryu.github.io/particle-cloud-code/';

// More trials for a proper measurement: BENCH_TRIALS=20 npx vitest run tests/camera.test.ts
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
const TRIALS = Math.max(1, Number(env?.BENCH_TRIALS ?? 3));

interface Shot {
  text?: string | null;
  params?: Partial<OpticalChannelParams>;
}

/** Simulated camera pointed at the sender; `scene` says what is in front of it after t seconds. */
function film(
  preset: BenchmarkPreset,
  seed: number,
  scene: (seconds: number) => Shot,
  maxSeconds = preset.maxSeconds
): { seconds: number; text: string; last: FrameTelemetry } | null {
  const rng = seeded(seed);
  const decoder = new ParticleCloudDecoder();
  const scratch = createSimulatorScratch(ROI_SIZE);
  const params = { ...preset.params, rotationDeg: rng() * 360 };
  const start = 60 + rng() * 5000;
  const jitter = preset.frameJitterMs ?? 0;
  let last = -Infinity;
  for (let f = 0; f < maxSeconds * preset.fps; f++) {
    const seconds = f / preset.fps;
    last = Math.max(last + 4, start + seconds * 1000 + (rng() - 0.5) * 2 * jitter);
    const shot = scene(seconds);
    const frame =
      shot.text == null
        ? new Uint8ClampedArray(ROI_SIZE * ROI_SIZE * 4).fill(205)
        : synthesizeCameraFrame(
            encodeMessage(shot.text), last, { ...params, ...shot.params }, rng, scratch
          );
    const tel = decoder.processFrame(frame, last);
    if (tel.receiver.complete) return { seconds, text: tel.receiver.text!, last: tel };
  }
  return null;
}

const preset = (id: string) => REALISTIC_BENCHMARK_PRESETS.find((p) => p.id === id)!;

describe('reading through a simulated camera', () => {
  for (const p of REALISTIC_BENCHMARK_PRESETS) {
    it(`${p.id}: reads the demo link every time, typically within a second`, () => {
      const times: number[] = [];
      for (let trial = 0; trial < TRIALS; trial++) {
        const result = film(p, 1000 + 97 * trial, () => ({ text: URL_TEXT }));
        expect(result?.text).toBe(URL_TEXT);
        times.push(result!.seconds);
      }
      times.sort((a, b) => a - b);
      const median = times[times.length >> 1];
      console.log(`${p.id.padEnd(26)} median ${median.toFixed(2)} s, worst ${times[times.length - 1].toFixed(2)} s`);
      expect(median).toBeLessThan(1);
    }, 60_000);
  }

  it('recognises the speed of the sender by itself', () => {
    for (const slotDurationMs of SLOT_DURATIONS_MS) {
      for (let seed = 1; seed <= 3; seed++) {
        const result = film(preset('handheld_realistic_30fps'), seed, () => ({
          text: URL_TEXT,
          params: { slotDurationMs },
        }));
        expect(result?.text).toBe(URL_TEXT);
        expect(result!.last.slotMs).toBe(slotDurationMs);
      }
    }
  }, 60_000);

  it('reads the calmest and the strongest colours and the dark theme', () => {
    const looks: Partial<OpticalChannelParams>[] = [
      { chromaDepth: 0.35 },
      { chromaDepth: 1 },
      { theme: 'dark' },
    ];
    for (const params of looks) {
      const result = film(preset('handheld_realistic_30fps'), 21, () => ({ text: URL_TEXT, params }));
      expect(result?.text).toBe(URL_TEXT);
    }
  }, 60_000);

  it('carries on after the cloud was out of view', () => {
    const result = film(preset('handheld_realistic_30fps'), 31, (s) => ({
      text: s > 0.2 && s < 1 ? null : URL_TEXT,
    }));
    expect(result?.text).toBe(URL_TEXT);
    expect(result!.seconds).toBeLessThan(1.6);
  }, 60_000);

  it('follows when the message changes while reading', () => {
    const result = film(preset('handheld_realistic_30fps'), 41, (s) => ({
      text: s < 0.2 ? 'https://example.org/a/first/message/that/takes/a/little/longer' : SHORT_TEXT,
    }));
    expect(result?.text).toBe(SHORT_TEXT);
  }, 60_000);

  it('reads nothing when there is no cloud or only a plain blue disc', () => {
    expect(film(preset('clean_baseline'), 51, () => ({ text: null }), 3)).toBe(null);
    const still = film(
      preset('handheld_realistic_30fps'),
      52,
      () => ({ text: URL_TEXT, params: { chromaDepth: 0 } }),
      5
    );
    expect(still).toBe(null);
  }, 60_000);

  it('warms up on a message it can read', () => {
    expect(warmUp()).toBe(true);
  });

  it('can be reset and used again', () => {
    const decoder = new ParticleCloudDecoder();
    const rng = seeded(61);
    const scratch = createSimulatorScratch(ROI_SIZE);
    for (const text of [SHORT_TEXT, URL_TEXT]) {
      const msg = encodeMessage(text);
      let read: string | null = null;
      for (let f = 0; f < 60 && read === null; f++) {
        const t = 500 + (f * 1000) / 30;
        read = decoder.processFrame(synthesizeCameraFrame(msg, t, {}, rng, scratch), t).receiver.text;
      }
      expect(read).toBe(text);
      decoder.reset();
    }
  }, 60_000);
});
