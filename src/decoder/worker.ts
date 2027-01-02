import { OrbEllipse, ParticleCloudDecoder, ROI_SIZE } from './cvPipeline.ts';

let decoder = new ParticleCloudDecoder();

export type WorkerInboundMessage =
  | { type: 'init'; slotDurationMs: number }
  | { type: 'reset' }
  | { type: 'frame'; buffer: ArrayBuffer; timeMs: number; size: number }
  | { type: 'polarFrame'; buffer: ArrayBuffer; timeMs: number; ellipse: OrbEllipse }
  | {
      type: 'syncPolarFrame';
      roiBuffer: ArrayBuffer;
      roiSize: number;
      polarBuffer: ArrayBuffer;
      timeMs: number;
      ellipse: OrbEllipse;
    };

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
    const t0 = performance.now();
    const rgba = new Uint8ClampedArray(msg.buffer);
    const telemetry = await decoder.processFrame(rgba, msg.timeMs, msg.size || ROI_SIZE);
    const workerMs = performance.now() - t0;
    self.postMessage({ type: 'telemetry', telemetry, workerMs });
    return;
  }
  if (msg.type === 'polarFrame') {
    const t0 = performance.now();
    const polarRgba = new Uint8ClampedArray(msg.buffer);
    const telemetry = await decoder.processPolarFrame(polarRgba, msg.timeMs, msg.ellipse);
    const workerMs = performance.now() - t0;
    self.postMessage({ type: 'telemetry', telemetry, workerMs });
    return;
  }
  if (msg.type === 'syncPolarFrame') {
    const t0 = performance.now();
    const roiRgba = new Uint8ClampedArray(msg.roiBuffer);
    const updatedEllipse = decoder.updateGeometryOnly(roiRgba, msg.timeMs, msg.roiSize || ROI_SIZE);
    const geomSyncMs = performance.now() - t0;
    const polarRgba = new Uint8ClampedArray(msg.polarBuffer);
    // Pass the exact projK used by the GPU shader (msg.ellipse.projK) as appliedKOverride so
    // polar pixels are never attributed to the post-update geometry, while returning updatedEllipse for the next frame.
    const appliedK = Number.isFinite(msg.ellipse.projK) ? msg.ellipse.projK! : 0;
    const telemetry = await decoder.processPolarFrame(polarRgba, msg.timeMs, updatedEllipse, appliedK);
    const workerMs = performance.now() - t0;
    self.postMessage({ type: 'telemetry', telemetry, workerMs, geomSyncMs });
  }
};
