import { DEFAULT_SLOT_DURATION_MS } from '../core/modem.ts';
import { FrameTelemetry, OrbEllipse, ROI_SIZE } from '../decoder/cvPipeline.ts';
import { GpuPolarUnwarper } from '../decoder/glUnwarp.ts';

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
  gpuPolarAvailable: boolean;
  rvfcSupported: boolean;
  trackLabel: string;
}

export interface ScannerFrameMeta {
  measuredFps: number;
  measuredSlotsPerSec: number;
  usedGpuPolar: boolean;
  droppedFrameBursts: number;
  frameIntervalMs: number;
  captureSource: 'rVFC' | 'rAF';
  totalFrames: number;
  totalSlots: number;
  captureMs?: number;
  workerMs?: number;
  geomSyncMs?: number;
  gpuRoiUsed?: boolean;
  isGeomSyncTick?: boolean;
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
  private readonly slotDurationMs: number;

  private readonly roiCanvas: HTMLCanvasElement;
  private readonly roiCtx: CanvasRenderingContext2D;

  private stream: MediaStream | null = null;
  private worker: Worker | null = null;
  private gpuUnwarper: GpuPolarUnwarper | null = null;
  private lastValidEllipse: OrbEllipse | null = null;
  private lastPilotLocked = false;
  private polarFrameCounter = 0;
  private lastPresentedFrames = -1;
  private rvfcId: number | null = null;
  private rafId: number | null = null;
  private busy = false;
  private active = false;
  private completed = false;
  private lastDispatchUsedGpuPolar = false;
  private lastDispatchGpuRoiUsed = false;
  private lastDispatchIsGeomSync = false;
  private lastCaptureMs = 0;
  private lastWorkerMs: number | undefined = undefined;
  private lastGeomSyncMs: number | undefined = undefined;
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

  constructor(
    video: HTMLVideoElement,
    callbacks: CameraScannerCallbacks,
    slotDurationMs = DEFAULT_SLOT_DURATION_MS
  ) {
    this.video = video;
    this.callbacks = callbacks;
    this.slotDurationMs = slotDurationMs;

    this.roiCanvas = document.createElement('canvas');
    this.roiCanvas.width = ROI_SIZE;
    this.roiCanvas.height = ROI_SIZE;
    this.roiCtx = this.roiCanvas.getContext('2d', { willReadFrequently: true })!;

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

  public async start(): Promise<void> {
    try {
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

      this.worker?.terminate();
      const worker = new Worker(new URL('../decoder/worker.ts', import.meta.url), { type: 'module' });
      this.worker = worker;
      this.busy = false;
      this.completed = false;
      worker.postMessage({ type: 'init', slotDurationMs: this.slotDurationMs });
      worker.onmessage = (
        ev: MessageEvent<{ type: string; telemetry: FrameTelemetry; workerMs?: number; geomSyncMs?: number }>
      ) => {
        if (worker !== this.worker) return;
        this.busy = false;
        if (ev.data.type === 'telemetry') {
          const tel = ev.data.telemetry;
          this.lastWorkerMs = ev.data.workerMs;
          this.lastGeomSyncMs = ev.data.geomSyncMs;
          this.lastPilotLocked = tel.pilotLocked;
          if (tel.ellipse.valid) {
            this.lastValidEllipse = tel.ellipse;
          } else {
            this.lastValidEllipse = null;
            this.gpuUnwarper?.resetPbo();
          }
          this.handleTelemetry(tel);
        }
      };

      if (!this.gpuUnwarper) {
        try {
          this.gpuUnwarper = new GpuPolarUnwarper();
        } catch {
          this.gpuUnwarper = null;
        }
      } else {
        this.gpuUnwarper.resetPbo();
      }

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
        gpuPolarAvailable: this.gpuUnwarper !== null,
        rvfcSupported: 'requestVideoFrameCallback' in HTMLVideoElement.prototype,
        trackLabel: videoTrack?.label || '',
      };

      this.callbacks.onStart?.(this.streamInfo);
      this.scheduleNextVideoFrame();
    } catch (err) {
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null;
      this.video.srcObject = null;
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
    this.gpuUnwarper?.destroy();
    this.gpuUnwarper = null;
    this.streamInfo = null;
    this.resetCounters();

    this.callbacks.onStop?.();
  }

  public reset(): void {
    this.completed = false;
    this.resetCounters();
    this.gpuUnwarper?.resetPbo();
    this.worker?.postMessage({ type: 'reset' });
  }

  public destroy(): void {
    window.removeEventListener('pagehide', this.handlePageHide);
    this.stop();
  }

  private resetCounters(): void {
    this.lastValidEllipse = null;
    this.lastPilotLocked = false;
    this.polarFrameCounter = 0;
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
    this.lastDispatchUsedGpuPolar = false;
    this.lastDispatchGpuRoiUsed = false;
    this.lastDispatchIsGeomSync = false;
    this.lastCaptureMs = 0;
    this.lastWorkerMs = undefined;
    this.lastGeomSyncMs = undefined;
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

    if (tel.assembler.complete && tel.assembler.text !== null) {
      this.completed = true;
    }

    this.callbacks.onTelemetry(tel, {
      measuredFps: this.measuredFps,
      measuredSlotsPerSec: this.measuredSlotsPerSec,
      usedGpuPolar: this.lastDispatchUsedGpuPolar,
      droppedFrameBursts: this.droppedFrameBursts,
      frameIntervalMs: this.lastFrameIntervalMs,
      captureSource: this.lastCaptureSource,
      totalFrames: this.totalFrames,
      totalSlots: this.totalSlots,
      captureMs: this.lastCaptureMs,
      workerMs: this.lastWorkerMs,
      geomSyncMs: this.lastGeomSyncMs,
      gpuRoiUsed: this.lastDispatchGpuRoiUsed,
      isGeomSyncTick: this.lastDispatchIsGeomSync,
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
        this.polarFrameCounter = 0;
      }
      this.lastPresentedFrames = meta.presentedFrames;
    }

    if (!this.completed && !this.busy && this.video.readyState >= 2 && this.video.videoWidth > 0) {
      const hasGpuAndEllipse = this.gpuUnwarper !== null && this.lastValidEllipse !== null;
      // Adaptive geometry sync cadence: fast 5-frame cadence before lock, ~200-266ms wall-clock when locked
      const lockedSyncInterval =
        this.lastFrameIntervalMs > 0 && this.lastFrameIntervalMs < 22 ? 12 : 8;
      const geomSyncInterval = this.lastPilotLocked ? lockedSyncInterval : 5;
      const isGeomSyncTick = this.polarFrameCounter % geomSyncInterval === 0;
      this.polarFrameCounter++;

      if (hasGpuAndEllipse) {
        const tCap0 = performance.now();
        const polar = this.gpuUnwarper!.capturePolarFrame(
          this.video,
          frameTimeMs,
          this.lastValidEllipse!,
          ROI_SIZE,
          isGeomSyncTick
        );
        if (polar) {
          this.lastDispatchUsedGpuPolar = true;
          this.lastDispatchIsGeomSync = isGeomSyncTick;
          this.busy = true;
          if (isGeomSyncTick) {
            // Geometry-only 128×128 ROI sync paired with full-res GPU polar frame:
            // reuses the already-uploaded WebGL2 videoTex (zero Canvas2D drawImage/getImageData stall).
            let roiBuffer: ArrayBuffer;
            if (polar.roiRgba) {
              this.lastDispatchGpuRoiUsed = true;
              roiBuffer = polar.roiRgba.buffer as ArrayBuffer;
            } else {
              this.lastDispatchGpuRoiUsed = false;
              const vw = this.video.videoWidth;
              const vh = this.video.videoHeight;
              const side = Math.min(vw, vh);
              const sx = (vw - side) * 0.5;
              const sy = (vh - side) * 0.5;
              this.roiCtx.drawImage(this.video, sx, sy, side, side, 0, 0, ROI_SIZE, ROI_SIZE);
              roiBuffer = this.roiCtx.getImageData(0, 0, ROI_SIZE, ROI_SIZE).data.buffer as ArrayBuffer;
            }
            this.lastCaptureMs = performance.now() - tCap0;
            this.worker.postMessage(
              {
                type: 'syncPolarFrame',
                roiBuffer,
                roiSize: ROI_SIZE,
                polarBuffer: polar.polarRgba.buffer,
                timeMs: polar.timeMs,
                ellipse: polar.ellipse,
              },
              [roiBuffer, polar.polarRgba.buffer]
            );
          } else {
            this.lastDispatchGpuRoiUsed = false;
            this.lastCaptureMs = performance.now() - tCap0;
            this.worker.postMessage(
              {
                type: 'polarFrame',
                buffer: polar.polarRgba.buffer,
                timeMs: polar.timeMs,
                ellipse: polar.ellipse,
              },
              [polar.polarRgba.buffer]
            );
          }
        }
      } else {
        const tCap0 = performance.now();
        this.gpuUnwarper?.resetPbo();
        this.lastDispatchUsedGpuPolar = false;
        this.lastDispatchGpuRoiUsed = false;
        this.lastDispatchIsGeomSync = false;

        const vw = this.video.videoWidth;
        const vh = this.video.videoHeight;
        const side = Math.min(vw, vh);
        const sx = (vw - side) * 0.5;
        const sy = (vh - side) * 0.5;

        this.roiCtx.drawImage(this.video, sx, sy, side, side, 0, 0, ROI_SIZE, ROI_SIZE);
        const imgData = this.roiCtx.getImageData(0, 0, ROI_SIZE, ROI_SIZE);
        this.lastCaptureMs = performance.now() - tCap0;
        this.busy = true;
        this.worker.postMessage(
          { type: 'frame', buffer: imgData.data.buffer, timeMs: frameTimeMs, size: ROI_SIZE },
          [imgData.data.buffer]
        );
      }
    }

    this.scheduleNextVideoFrame();
  }
}
