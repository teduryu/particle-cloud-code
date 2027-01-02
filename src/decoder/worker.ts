import { FrameTelemetry, ParticleCloudDecoder } from './cvPipeline.ts';
import { warmUp } from './warmUp.ts';

export type WorkerInboundMessage =
  | { type: 'reset' }
  | { type: 'frame'; buffer: ArrayBuffer; timeMs: number };

export interface WorkerOutboundMessage {
  telemetry: FrameTelemetry;
  workerMs: number;
}

warmUp();
const decoder = new ParticleCloudDecoder();

self.onmessage = (ev: MessageEvent<WorkerInboundMessage>) => {
  const msg = ev.data;
  if (msg.type === 'reset') {
    decoder.reset();
    return;
  }
  const t0 = performance.now();
  const telemetry = decoder.processFrame(new Uint8ClampedArray(msg.buffer), msg.timeMs);
  const out: WorkerOutboundMessage = { telemetry, workerMs: performance.now() - t0 };
  self.postMessage(out);
};
