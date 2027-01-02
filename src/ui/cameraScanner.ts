import { FrameTelemetry, ROI_SIZE } from '../decoder/cvPipeline.ts';
import { GpuCropper } from '../decoder/gpuCrop.ts';
import type { WorkerInboundMessage, WorkerOutboundMessage } from '../decoder/worker.ts';

interface VideoFrameMeta {
  presentationTime?: number;
  captureTime?: number;
  mediaTime: number;
  presentedFrames?: number;
}

export interface CameraStreamInfo {
  videoWidth: number;
  videoHeight: number;
  frameRate: number | null;
  facingMode: string | null;
  focusMode: string | null;
  exposureMode: string | null;
  whiteBalanceMode: string | null;
  gpuCropAvailable: boolean;
  rvfcSupported: boolean;
  trackLabel: string;
}

export interface ScannerFrameMeta {
  measuredFps: number;
  measuredSlotsPerSec: number;
  usedGpuCrop: boolean;
  droppedFrameBursts: number;
  frameIntervalMs: number;
  captureSource: 'rVFC' | 'rAF';
  totalFrames: number;
  totalSlots: number;
  captureMs?: number;
  workerMs?: number;
}

export interface CameraScannerCallbacks {
  onTelemetry: (tel: FrameTelemetry, meta: ScannerFrameMeta) => void;
  onStart?: (info: CameraStreamInfo) => void;
  onStop?: () => void;
  onError?: (err: unknown) => void;
}

export class CameraScannerController {
  private readonly video: HTMLVideoElement;
  private readonly callbacks: CameraScannerCallbacks;

  private readonly roiCanvas: HTMLCanvasElement;
  private readonly roiCtx: CanvasRenderingContext2D;

  private stream: MediaStream | null = null;
  private worker: Worker | null = null;
  private gpuCropper: GpuCropper | null = null;
  private lastPresentedFrames = -1;
  private rvfcId: number | null = null;
  private rafId: number | null = null;
  private busy = false;
  private active = false;
  private completed = false;
  private usedGpuCrop = false;
  private lastCaptureMs = 0;
  private lastWorkerMs: number | undefined = undefined;
  private lastCaptureSource: 'rVFC' | 'rAF' = 'rAF';
  private lastFrameTimeMs = 0;
  private lastFrameIntervalMs = 0;
  private droppedFrameBursts = 0;

  private diagWindowStart = 0;
  private windowFrameCount = 0;
  private windowSlotCount = 0;
  private measuredFps = 0;
  private measuredSlotsPerSec = 0;
  private totalFrames = 0;
  private totalSlots = 0;
  private streamInfo: CameraStreamInfo | null = null;

  private readonly handlePageHide = () => {
    if (this.active) this.stop();
  };

  constructor(video: HTMLVideoElement, callbacks: CameraScannerCallbacks) {
    this.video = video;
    this.callbacks = callbacks;

    this.roiCanvas = document.createElement('canvas');
    this.roiCanvas.width = ROI_SIZE;
    this.roiCanvas.height = ROI_SIZE;
    this.roiCtx = this.roiCanvas.getContext('2d', { willReadFrequently: true })!;
    this.roiCtx.imageSmoothingQuality = 'high';

    window.addEventListener('pagehide', this.handlePageHide);
  }

  public isActive(): boolean {
    return this.active;
  }

  public isCompleted(): boolean {
    return this.completed;
  }

  public setCompleted(done: boolean): void {
    this.completed = done;
  }

  public getStreamInfo(): CameraStreamInfo | null {
    return this.streamInfo;
  }

  private startWorker(): void {
    this.worker?.terminate();
    const worker = new Worker(new URL('../decoder/worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;
    this.busy = false;
    this.completed = false;
    worker.onmessage = (ev: MessageEvent<WorkerOutboundMessage>) => {
      if (worker !== this.worker) return;
      this.busy = false;
      this.lastWorkerMs = ev.data.workerMs;
      this.handleTelemetry(ev.data.telemetry);
    };
  }

  private post(msg: WorkerInboundMessage, transfer: Transferable[] = []): void {
    this.worker?.postMessage(msg, transfer);
  }

  public async start(): Promise<void> {
    try {
      // Before the permission prompt, so the decoder warms up while the camera starts.
      this.startWorker();
      if (!this.gpuCropper) {
        try {
          this.gpuCropper = new GpuCropper(ROI_SIZE);
        } catch {
          this.gpuCropper = null;
        }
      }

      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 60, min: 24 },
        },
        audio: false,
      });

      const videoTrack = this.stream.getVideoTracks()[0];
      if (videoTrack && typeof videoTrack.applyConstraints === 'function') {
        try {
          await videoTrack.applyConstraints({
            advanced: [{ focusMode: 'continuous', exposureMode: 'continuous' } as MediaTrackConstraintSet],
          });
        } catch {
          // Ignore on browsers that do not expose advanced AF/AE constraints
        }
      }

      this.video.srcObject = this.stream;
      await this.video.play();

      this.resetCounters();
      this.active = true;

      const settings = (videoTrack?.getSettings?.() ?? {}) as MediaTrackSettings & {
        focusMode?: string;
        exposureMode?: string;
        whiteBalanceMode?: string;
      };
      this.streamInfo = {
        videoWidth: this.video.videoWidth || settings.width || 0,
        videoHeight: this.video.videoHeight || settings.height || 0,
        frameRate: typeof settings.frameRate === 'number' ? settings.frameRate : null,
        facingMode: typeof settings.facingMode === 'string' ? settings.facingMode : null,
        focusMode: typeof settings.focusMode === 'string' ? settings.focusMode : null,
        exposureMode: typeof settings.exposureMode === 'string' ? settings.exposureMode : null,
        whiteBalanceMode: typeof settings.whiteBalanceMode === 'string' ? settings.whiteBalanceMode : null,
        gpuCropAvailable: this.gpuCropper !== null,
        rvfcSupported: 'requestVideoFrameCallback' in HTMLVideoElement.prototype,
        trackLabel: videoTrack?.label || '',
      };

      this.callbacks.onStart?.(this.streamInfo);
      this.scheduleNextVideoFrame();
    } catch (err) {
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null;
      this.video.srcObject = null;
      this.worker?.terminate();
      this.worker = null;
      this.active = false;
      this.callbacks.onError?.(err);
    }
  }

  public stop(): void {
    this.active = false;
    this.busy = false;
    this.completed = false;

    if (this.rvfcId !== null && 'cancelVideoFrameCallback' in HTMLVideoElement.prototype) {
      (
        this.video as HTMLVideoElement & { cancelVideoFrameCallback: (id: number) => void }
      ).cancelVideoFrameCallback(this.rvfcId);
      this.rvfcId = null;
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.worker?.terminate();
    this.worker = null;
    this.gpuCropper?.destroy();
    this.gpuCropper = null;
    this.streamInfo = null;
    this.resetCounters();

    this.callbacks.onStop?.();
  }

  public reset(): void {
    this.completed = false;
    this.resetCounters();
    this.post({ type: 'reset' });
  }

  public destroy(): void {
    window.removeEventListener('pagehide', this.handlePageHide);
    this.stop();
  }

  private resetCounters(): void {
    this.lastPresentedFrames = -1;
    this.diagWindowStart = 0;
    this.windowFrameCount = 0;
    this.windowSlotCount = 0;
    this.measuredFps = 0;
    this.measuredSlotsPerSec = 0;
    this.totalFrames = 0;
    this.totalSlots = 0;
    this.droppedFrameBursts = 0;
    this.lastFrameTimeMs = 0;
    this.lastFrameIntervalMs = 0;
    this.usedGpuCrop = false;
    this.lastCaptureMs = 0;
    this.lastWorkerMs = undefined;
  }

  private handleTelemetry(tel: FrameTelemetry): void {
    const now = performance.now();
    if (this.diagWindowStart === 0) this.diagWindowStart = now;
    this.windowFrameCount++;
    this.totalFrames++;
    if (tel.slotFired) {
      this.windowSlotCount++;
      this.totalSlots++;
    }
    const elapsed = now - this.diagWindowStart;
    if (elapsed >= 1000) {
      this.measuredFps = (this.windowFrameCount * 1000) / elapsed;
      this.measuredSlotsPerSec = (this.windowSlotCount * 1000) / elapsed;
      this.diagWindowStart = now;
      this.windowFrameCount = 0;
      this.windowSlotCount = 0;
    }

    if (tel.receiver.complete && tel.receiver.text !== null) {
      this.completed = true;
    }

    this.callbacks.onTelemetry(tel, {
      measuredFps: this.measuredFps,
      measuredSlotsPerSec: this.measuredSlotsPerSec,
      usedGpuCrop: this.usedGpuCrop,
      droppedFrameBursts: this.droppedFrameBursts,
      frameIntervalMs: this.lastFrameIntervalMs,
      captureSource: this.lastCaptureSource,
      totalFrames: this.totalFrames,
      totalSlots: this.totalSlots,
      captureMs: this.lastCaptureMs,
      workerMs: this.lastWorkerMs,
    });
  }

  private scheduleNextVideoFrame(): void {
    if (!this.active) return;
    if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
      this.lastCaptureSource = 'rVFC';
      this.rvfcId = (
        this.video as HTMLVideoElement & {
          requestVideoFrameCallback: (cb: (now: number, meta: VideoFrameMeta) => void) => number;
        }
      ).requestVideoFrameCallback((now, frameMeta) => {
        this.rvfcId = null;
        this.captureAndDispatchFrame(now, frameMeta);
      });
    } else {
      this.lastCaptureSource = 'rAF';
      this.rafId = requestAnimationFrame((now) => {
        this.rafId = null;
        this.captureAndDispatchFrame(now);
      });
    }
  }

  private captureAndDispatchFrame(nowMs: number, meta?: VideoFrameMeta): void {
    if (!this.active || !this.worker) return;

    const frameTimeMs =
      meta?.captureTime && meta.captureTime > 0
        ? meta.captureTime
        : meta?.presentationTime && meta.presentationTime > 0
          ? meta.presentationTime
          : nowMs;

    if (this.lastFrameTimeMs > 0) {
      const dt = frameTimeMs - this.lastFrameTimeMs;
      if (dt > 0 && dt < 2000) this.lastFrameIntervalMs = dt;
    }
    this.lastFrameTimeMs = frameTimeMs;

    if (meta?.presentedFrames !== undefined) {
      if (this.lastPresentedFrames >= 0 && meta.presentedFrames - this.lastPresentedFrames > 2) {
        this.droppedFrameBursts++;
      }
      this.lastPresentedFrames = meta.presentedFrames;
    }

    if (!this.completed && !this.busy && this.video.readyState >= 2 && this.video.videoWidth > 0) {
      const t0 = performance.now();
      const gpu = this.gpuCropper?.capture(this.video) ?? null;
      const buffer = gpu ? (gpu.buffer as ArrayBuffer) : this.captureWithCanvas();
      this.usedGpuCrop = gpu !== null;
      this.lastCaptureMs = performance.now() - t0;
      this.busy = true;
      this.post({ type: 'frame', buffer, timeMs: frameTimeMs }, [buffer]);
    }

    this.scheduleNextVideoFrame();
  }

  private captureWithCanvas(): ArrayBuffer {
    const { videoWidth: w, videoHeight: h } = this.video;
    const side = Math.min(w, h);
    this.roiCtx.drawImage(
      this.video, (w - side) / 2, (h - side) / 2, side, side, 0, 0, ROI_SIZE, ROI_SIZE
    );
    return this.roiCtx.getImageData(0, 0, ROI_SIZE, ROI_SIZE).data.buffer as ArrayBuffer;
  }
}
