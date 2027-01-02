import { OrbEllipse, ParticleCloudDecoder, ROI_SIZE } from './cvPipeline.ts';

let decoder = new ParticleCloudDecoder();

export type WorkerInboundMessage =
  | { type: 'init'; slotDurationMs: number }
  | { type: 'reset' }
  | { type: 'frame'; buffer: ArrayBuffer; timeMs: number; size: number }
  | { type: 'polarFrame'; buffer: ArrayBuffer; timeMs: number; ellipse: OrbEllipse };

self.onmessage = async (ev: MessageEvent<WorkerInboundMessage>) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    decoder = new ParticleCloudDecoder(msg.slotDurationMs);
    return;
  }
  if (msg.type === 'reset') {
    decoder.reset();
    return;
  }
  if (msg.type === 'frame') {
    const rgba = new Uint8ClampedArray(msg.buffer);
    const telemetry = await decoder.processFrame(rgba, msg.timeMs, msg.size || ROI_SIZE);
    self.postMessage({ type: 'telemetry', telemetry });
    return;
  }
  if (msg.type === 'polarFrame') {
    const polarRgba = new Uint8ClampedArray(msg.buffer);
    const telemetry = await decoder.processPolarFrame(polarRgba, msg.timeMs, msg.ellipse);
    self.postMessage({ type: 'telemetry', telemetry });
  }
};
