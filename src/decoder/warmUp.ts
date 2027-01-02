import { computeZoneModulation, DEFAULT_RAMP_MS, DEFAULT_SLOT_DURATION_MS } from '../core/modem.ts';
import { encodeMessage } from '../core/protocol.ts';
import { sampleModField, TOTAL_ZONES } from '../core/zones.ts';
import { ParticleCloudDecoder, ROI_SIZE } from './cvPipeline.ts';

/**
 * Read one drawn message with a throw-away decoder, so that the JavaScript engine has compiled the
 * hot loops before the first camera frame arrives. Returns whether the message was read.
 */
export function warmUp(): boolean {
  const { slotStates } = encodeMessage('https://example.com/');
  const decoder = new ParticleCloudDecoder([DEFAULT_SLOT_DURATION_MS]);
  const frameMs = DEFAULT_SLOT_DURATION_MS / 2;
  const mod = new Float32Array(TOTAL_ZONES);
  const center = ROI_SIZE / 2;
  const radius = 0.38 * ROI_SIZE;
  const rgba = new Uint8ClampedArray(ROI_SIZE * ROI_SIZE * 4).fill(255);

  for (let f = 0; f < 24; f++) {
    const timeMs = 1000 + f * frameMs;
    computeZoneModulation(slotStates, timeMs, DEFAULT_SLOT_DURATION_MS, DEFAULT_RAMP_MS, mod);
    for (let y = 0; y < ROI_SIZE; y++) {
      for (let x = 0; x < ROI_SIZE; x++) {
        const u = (x - center) / radius;
        const v = (y - center) / radius;
        const i = (y * ROI_SIZE + x) * 4;
        const inside = Math.hypot(u, v) < 1;
        const m = inside ? sampleModField(mod, u, v) : 0;
        rgba[i] = inside ? 88 + 40 * m : 240;
        rgba[i + 1] = inside ? 150 - 20 * m : 240;
        rgba[i + 2] = inside ? 245 : 240;
      }
    }
    if (decoder.processFrame(rgba, timeMs).receiver.complete) return true;
  }
  return false;
}
