import { DEFAULT_SLOT_DURATION_MS } from './core/modem.ts';
import { EncodedMessage, encodeMessage } from './core/protocol.ts';
import { PILOT_ZONE_LIST, ZONES } from './core/zones.ts';
import { FrameTelemetry, OrbEllipse, ParticleCloudDecoder, ROI_SIZE } from './decoder/cvPipeline.ts';
import { GpuPolarUnwarper } from './decoder/glUnwarp.ts';
import { ParticleOrbRenderer } from './renderer/particleOrb.ts';
import { synthesizeCameraFrame } from './simulator/opticalChannel.ts';

// --- Shared State ---
let currentMsgId = 0;
let activeEncoded: EncodedMessage | null = null;
let orbRenderer: ParticleOrbRenderer | null = null;

// --- Tab Navigation ---
const tabButtons = document.querySelectorAll<HTMLButtonElement>('.tab-btn');
const panels = document.querySelectorAll<HTMLElement>('.panel');

tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    tabButtons.forEach((b) => {
      const active = b.dataset.tab === target;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    panels.forEach((p) => {
      p.classList.toggle('active', p.id === `panel-${target}`);
    });
    if (orbRenderer) {
      if (target === 'emit') {
        startOrbRenderer();
      } else {
        orbRenderer.stop();
      }
    }
  });
});

// --- TAB 1: EMIT ---
const emitStage = document.getElementById('emit-stage') as HTMLDivElement;
const orbCanvas = document.getElementById('orb-canvas') as HTMLCanvasElement;
const emitTextarea = document.getElementById('emit-text') as HTMLTextAreaElement;
const statBytes = document.getElementById('stat-bytes') as HTMLSpanElement;
const statBlocks = document.getElementById('stat-blocks') as HTMLSpanElement;
const statEta = document.getElementById('stat-eta') as HTMLSpanElement;
const statCarousel = document.getElementById('stat-carousel') as HTMLSpanElement;

const optTheme = document.getElementById('opt-theme') as HTMLSelectElement;
const optChroma = document.getElementById('opt-chroma') as HTMLInputElement;
const valChroma = document.getElementById('val-chroma') as HTMLElement;
const optLum = document.getElementById('opt-lum') as HTMLInputElement;
const valLum = document.getElementById('val-lum') as HTMLElement;
const optReduced = document.getElementById('opt-reduced') as HTMLInputElement;

// Honor ?text=... query param and OS prefers-reduced-motion
const urlParams = new URLSearchParams(window.location.search);
if (urlParams.has('text')) {
  emitTextarea.value = urlParams.get('text') || '';
}
const osReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
optReduced.checked = osReduced;

async function updateEncodedMessage() {
  const text = emitTextarea.value;
  currentMsgId = (currentMsgId + 1) & 0x03;
  try {
    activeEncoded = await encodeMessage(text, currentMsgId, true);
    orbRenderer?.setMessage(activeEncoded);

    const compTag = activeEncoded.compressed ? ' (deflate圧縮)' : '';
    statBytes.textContent = `${activeEncoded.rawByteLength} B → ${activeEncoded.encodedByteLength} B${compTag}`;
    statBlocks.textContent = `${activeEncoded.totalBlocks} ブロック`;
    const etaSec = (activeEncoded.slots.length * DEFAULT_SLOT_DURATION_MS) / 1000;
    statEta.textContent = `推定 ${etaSec.toFixed(1)} 秒`;
  } catch (err) {
    statBytes.textContent = err instanceof Error ? err.message : 'エンコードエラー';
  }
}

function startOrbRenderer() {
  orbRenderer?.start((nowMs) => {
    const info = orbRenderer!.getCurrentSlotInfo(nowMs);
    if (info.totalBlocks > 0) {
      statCarousel.textContent = `Block ${info.blockIndex + 1} / ${info.totalBlocks}`;
    }
  });
}

try {
  orbRenderer = new ParticleOrbRenderer(orbCanvas, {
    theme: 'light',
    chromaDepth: 1.0,
    lumAssist: 0.0,
    slotDurationMs: DEFAULT_SLOT_DURATION_MS,
    reducedMotion: osReduced,
  });

  startOrbRenderer();
} catch (err) {
  emitStage.innerHTML = `<p style="color:#ff3b30">WebGL2初期化に失敗しました: ${String(err)}</p>`;
}

emitTextarea.addEventListener('input', () => {
  void updateEncodedMessage();
});

optTheme.addEventListener('change', () => {
  const isDark = optTheme.value === 'dark';
  emitStage.classList.toggle('dark', isDark);
  orbRenderer?.setOptions({ theme: isDark ? 'dark' : 'light' });
});

optChroma.addEventListener('input', () => {
  valChroma.textContent = `${optChroma.value}%`;
  orbRenderer?.setOptions({ chromaDepth: Number(optChroma.value) / 100 });
});

optLum.addEventListener('input', () => {
  const pct = Number(optLum.value) / 10;
  valLum.textContent = `${pct.toFixed(1)}%`;
  orbRenderer?.setOptions({ lumAssist: pct / 100 });
});

optReduced.addEventListener('change', () => {
  orbRenderer?.setOptions({ reducedMotion: optReduced.checked });
});

void updateEncodedMessage();

// --- Debug HUD Drawing Helper ---
function drawDebugHud(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  tel: FrameTelemetry,
  clearFirst = true,
  diagText?: string
) {
  if (clearFirst) ctx.clearRect(0, 0, w, h);
  if (!tel.ellipse.valid) return;

  const sx = w / ROI_SIZE;
  const sy = h / ROI_SIZE;
  const e = tel.ellipse;

  ctx.save();
  // Draw fitted covariance ellipse
  ctx.strokeStyle = e.tiltWarning ? '#ff9500' : 'rgba(52, 199, 89, 0.9)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.ellipse(e.cx * sx, e.cy * sy, e.a * sx, e.b * sy, e.phi, 0, Math.PI * 2);
  ctx.stroke();

  // Draw 36 zone temporal difference dots
  const c = Math.cos(e.phi);
  const s = Math.sin(e.phi);
  const m00 = c * c * e.a + s * s * e.b;
  const m01 = c * s * (e.a - e.b);
  const m10 = m01;
  const m11 = s * s * e.a + c * c * e.b;
  const rotRad = (tel.rotationDeg * Math.PI) / 180;

  for (const z of ZONES) {
    const theta = z.thetaCenter + rotRad;
    const u = z.rCenter * Math.cos(theta);
    const v = z.rCenter * Math.sin(theta);
    const px = (e.cx + m00 * u + m01 * v) * sx;
    const py = (e.cy + m10 * u + m11 * v) * sy;

    if (z.isPilot) {
      ctx.strokeStyle = '#ffd60a';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, 5 * (w / 128), 0, Math.PI * 2);
      ctx.stroke();
    } else {
      const val = tel.zoneDiffs[z.id] || 0;
      const mag = Math.min(1, Math.abs(val) * 5.0);
      ctx.fillStyle =
        val >= 0
          ? `rgba(10, 132, 255, ${(0.25 + 0.75 * mag).toFixed(2)})`
          : `rgba(255, 69, 58, ${(0.25 + 0.75 * mag).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(px, py, 3.2 * (w / 128), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Highlight pilot 0° orientation ray
  if (PILOT_ZONE_LIST.length > 0) {
    const u0 = 0.95 * Math.cos(rotRad);
    const v0 = 0.95 * Math.sin(rotRad);
    ctx.strokeStyle = '#ffd60a';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(e.cx * sx, e.cy * sy);
    ctx.lineTo((e.cx + m00 * u0 + m01 * v0) * sx, (e.cy + m10 * u0 + m11 * v0) * sy);
    ctx.stroke();
  }

  if (diagText) {
    ctx.font = '600 10px -apple-system, BlinkMacSystemFont, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    const padX = 6;
    const textW = ctx.measureText(diagText).width;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
    ctx.fillRect(w * 0.5 - textW * 0.5 - padX, h - 38, textW + padX * 2, 15);
    ctx.fillStyle = '#f5f7ff';
    ctx.fillText(diagText, w * 0.5, h - 25);
  }
  ctx.restore();
}

// --- TAB 2: WEBRTC CAMERA SCANNER ---
const viewfinderWrap = document.getElementById('viewfinder-wrap') as HTMLDivElement;
const scanVideo = document.getElementById('scan-video') as HTMLVideoElement;
const scanOverlay = document.getElementById('scan-overlay') as HTMLCanvasElement;
const scanOverlayCtx = scanOverlay.getContext('2d')!;
const scanProgressArc = document.getElementById('scan-progress-arc') as unknown as SVGCircleElement;
const scanHint = document.getElementById('scan-hint') as HTMLParagraphElement;

const btnStartScan = document.getElementById('btn-start-scan') as HTMLButtonElement;
const btnStopScan = document.getElementById('btn-stop-scan') as HTMLButtonElement;
const btnResetScan = document.getElementById('btn-reset-scan') as HTMLButtonElement;
const optHud = document.getElementById('opt-hud') as HTMLInputElement;

const scanStatusBadge = document.getElementById('scan-status-badge') as HTMLSpanElement;
const telRot = document.getElementById('tel-rot') as HTMLElement;
const telSnr = document.getElementById('tel-snr') as HTMLElement;
const telBlocks = document.getElementById('tel-blocks') as HTMLElement;
const telRs = document.getElementById('tel-rs') as HTMLElement;
const scanBlockPills = document.getElementById('scan-block-pills') as HTMLDivElement;
const scanOutput = document.getElementById('scan-output') as HTMLPreElement;
const btnCopyResult = document.getElementById('btn-copy-result') as HTMLButtonElement;
const btnOpenUrl = document.getElementById('btn-open-url') as HTMLAnchorElement;

// Single 128x128 ROI canvas with willReadFrequently (Safari 18+ optimized)
const roiCanvas = document.createElement('canvas');
roiCanvas.width = ROI_SIZE;
roiCanvas.height = ROI_SIZE;
const roiCtx = roiCanvas.getContext('2d', { willReadFrequently: true })!;

let scanStream: MediaStream | null = null;
let scanWorker: Worker | null = null;
let gpuUnwarper: GpuPolarUnwarper | null = null;
let lastValidEllipse: OrbEllipse | null = null;
let polarFrameCounter = 0;
let lastPresentedFrames = -1;
let scanRvfcId: number | null = null;
let scanRafId: number | null = null;
let scanBusy = false;
let scanActive = false;
let scanCompleted = false;
let lastDecodedText = '';
let hudDiagWindowStart = 0;
let hudFrameCount = 0;
let hudSlotCount = 0;
let hudMeasuredFps = 0;
let hudMeasuredSlotsPerSec = 0;

function updateScanUi(tel: FrameTelemetry) {
  const now = performance.now();
  if (hudDiagWindowStart === 0) hudDiagWindowStart = now;
  hudFrameCount++;
  if (tel.slotFired) hudSlotCount++;
  const elapsed = now - hudDiagWindowStart;
  if (elapsed >= 1000) {
    hudMeasuredFps = (hudFrameCount * 1000) / elapsed;
    hudMeasuredSlotsPerSec = (hudSlotCount * 1000) / elapsed;
    hudDiagWindowStart = now;
    hudFrameCount = 0;
    hudSlotCount = 0;
  }

  if (optHud.checked) {
    const ampStr = (tel.pilotAmp ?? 0).toFixed(3);
    const onesPct = Math.round((tel.onesRatio ?? 0) * 100);
    const diag = `${hudMeasuredFps.toFixed(0)}fps ${hudMeasuredSlotsPerSec.toFixed(1)}sl/s A=${ampStr} 1s=${onesPct}%`;
    drawDebugHud(scanOverlayCtx, scanOverlay.width, scanOverlay.height, tel, true, diag);
  } else {
    scanOverlayCtx.clearRect(0, 0, scanOverlay.width, scanOverlay.height);
  }

  telRot.textContent = tel.pilotLocked ? `${tel.rotationDeg.toFixed(0)}°` : '--°';
  telSnr.textContent = tel.pilotSnr.toFixed(2);
  telBlocks.textContent = `${tel.assembler.receivedCount} / ${tel.assembler.totalBlocks}`;
  telRs.textContent = `${tel.assembler.lastErrorsCorrected} B`;

  // Progress arc (circumference = 2 * PI * 102 ≈ 641)
  const frac =
    tel.assembler.totalBlocks > 0
      ? tel.assembler.receivedCount / tel.assembler.totalBlocks
      : 0;
  scanProgressArc.style.strokeDashoffset = String(641 * (1 - frac));
  scanProgressArc.style.stroke = tel.assembler.complete ? '#34c759' : '#0a84ff';

  // Block pills
  if (tel.assembler.totalBlocks > 0 && scanBlockPills.children.length !== tel.assembler.totalBlocks) {
    scanBlockPills.innerHTML = '';
    for (let i = 0; i < tel.assembler.totalBlocks; i++) {
      const pill = document.createElement('span');
      pill.className = 'block-pill';
      scanBlockPills.appendChild(pill);
    }
  }
  tel.assembler.receivedMask.forEach((ok, idx) => {
    const el = scanBlockPills.children[idx];
    if (el) el.classList.toggle('ok', ok);
  });

  if (tel.assembler.complete && tel.assembler.text !== null) {
    scanCompleted = true;
    lastDecodedText = tel.assembler.text;
    viewfinderWrap.classList.remove('locking');
    viewfinderWrap.classList.add('done');
    scanStatusBadge.textContent = '復号完了';
    scanStatusBadge.className = 'status-badge done';
    scanHint.textContent = '読み取り完了！';
    scanOutput.textContent = lastDecodedText;
    btnCopyResult.disabled = false;

    const isHttp = /^https?:\/\/\S+$/i.test(lastDecodedText.trim());
    if (isHttp) {
      btnOpenUrl.href = lastDecodedText.trim();
      btnOpenUrl.classList.remove('disabled');
    } else {
      btnOpenUrl.classList.add('disabled');
    }
  } else if (tel.ellipse.tiltWarning) {
    viewfinderWrap.classList.remove('locking', 'done');
    scanStatusBadge.textContent = '傾き注意';
    scanStatusBadge.className = 'status-badge';
    scanHint.textContent = '画面に対してもう少し正面に近づけてください';
  } else if (tel.pilotLocked) {
    viewfinderWrap.classList.remove('done');
    viewfinderWrap.classList.add('locking');
    scanStatusBadge.textContent = '受信中';
    scanStatusBadge.className = 'status-badge locked';
    scanHint.textContent =
      tel.assembler.totalBlocks > 1
        ? `受信中 (${tel.assembler.receivedCount}/${tel.assembler.totalBlocks}) — そのまま動かさずにお待ちください`
        : 'パイロットロック完了 — 復号中...';
  } else if (tel.ellipse.valid) {
    viewfinderWrap.classList.remove('locking', 'done');
    scanStatusBadge.textContent = 'クラウド検出';
    scanStatusBadge.className = 'status-badge';
    scanHint.textContent = 'パイロット同期中...（距離 20〜30cm）';
  } else {
    viewfinderWrap.classList.remove('locking', 'done');
    scanStatusBadge.textContent = 'スキャン中';
    scanStatusBadge.className = 'status-badge';
    scanHint.textContent = 'パターンを円の中に合わせてください（距離 20〜30cm）';
  }
}

interface VideoFrameMeta {
  presentationTime?: number;
  captureTime?: number;
  mediaTime: number;
  presentedFrames?: number;
}

function scheduleNextVideoFrame() {
  if (!scanActive) return;
  if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    scanRvfcId = (
      scanVideo as HTMLVideoElement & {
        requestVideoFrameCallback: (cb: (now: number, meta: VideoFrameMeta) => void) => number;
      }
    ).requestVideoFrameCallback((now, frameMeta) => {
      scanRvfcId = null;
      captureAndDispatchFrame(now, frameMeta);
    });
  } else {
    scanRafId = requestAnimationFrame((now) => {
      scanRafId = null;
      captureAndDispatchFrame(now);
    });
  }
}

function captureAndDispatchFrame(nowMs: number, meta?: VideoFrameMeta) {
  if (!scanActive || !scanWorker) return;

  // Prefer positive hardware captureTime / presentationTime from rVFC (never VOD mediaTime or 0)
  const frameTimeMs =
    meta?.captureTime && meta.captureTime > 0
      ? meta.captureTime
      : meta?.presentationTime && meta.presentationTime > 0
        ? meta.presentationTime
        : nowMs;
  if (meta?.presentedFrames !== undefined) {
    if (lastPresentedFrames >= 0 && meta.presentedFrames - lastPresentedFrames > 2) {
      // Explicit dropped-frame burst detected; force a fresh ellipse sync next frame
      polarFrameCounter = 0;
    }
    lastPresentedFrames = meta.presentedFrames;
  }

  if (!scanCompleted && !scanBusy && scanVideo.readyState >= 2 && scanVideo.videoWidth > 0) {
    // Use zero-stall GPU 120×12 polar unwarp FBO on 5 of 6 frames once ellipse is locked;
    // refresh 128×128 ellipse geometry every 6th frame (or when unlocked / fallback).
    // Note: lastValidEllipse already carries the worker KF-predicted geometry (cx, cy, rx, ry, angle, projK).
    const useGpuPolar = gpuUnwarper !== null && lastValidEllipse !== null && polarFrameCounter % 6 !== 0;
    polarFrameCounter++;

    if (useGpuPolar) {
      const polar = gpuUnwarper!.capturePolarFrame(scanVideo, frameTimeMs, lastValidEllipse!, ROI_SIZE);
      if (polar) {
        scanBusy = true;
        scanWorker.postMessage(
          {
            type: 'polarFrame',
            buffer: polar.polarRgba.buffer,
            timeMs: polar.timeMs,
            ellipse: polar.ellipse,
          },
          [polar.polarRgba.buffer]
        );
      }
    } else {
      // Discard any 1-frame-delayed PBO slot before dispatching a 0-latency ROI frame
      // to guarantee strictly monotonic timestamps into the decoder worker.
      gpuUnwarper?.resetPbo();

      const vw = scanVideo.videoWidth;
      const vh = scanVideo.videoHeight;
      const side = Math.min(vw, vh);
      const sx = (vw - side) * 0.5;
      const sy = (vh - side) * 0.5;

      roiCtx.drawImage(scanVideo, sx, sy, side, side, 0, 0, ROI_SIZE, ROI_SIZE);
      const imgData = roiCtx.getImageData(0, 0, ROI_SIZE, ROI_SIZE);
      scanBusy = true;
      scanWorker.postMessage(
        { type: 'frame', buffer: imgData.data.buffer, timeMs: frameTimeMs, size: ROI_SIZE },
        [imgData.data.buffer]
      );
    }
  }

  scheduleNextVideoFrame();
}

btnStartScan.addEventListener('click', async () => {
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 60, min: 24 },
      },
      audio: false,
    });
    const videoTrack = scanStream.getVideoTracks()[0];
    if (videoTrack && typeof videoTrack.applyConstraints === 'function') {
      try {
        await videoTrack.applyConstraints({
          advanced: [{ focusMode: 'continuous', exposureMode: 'continuous' } as MediaTrackConstraintSet],
        });
      } catch {
        // Ignore on browsers that do not expose advanced AF/AE constraints
      }
    }
    scanVideo.srcObject = scanStream;
    await scanVideo.play();

    scanWorker?.terminate();
    const worker = new Worker(new URL('./decoder/worker.ts', import.meta.url), { type: 'module' });
    scanWorker = worker;
    scanBusy = false;
    scanCompleted = false;
    worker.postMessage({ type: 'init', slotDurationMs: DEFAULT_SLOT_DURATION_MS });
    worker.onmessage = (ev: MessageEvent<{ type: string; telemetry: FrameTelemetry }>) => {
      if (worker !== scanWorker) return;
      scanBusy = false;
      if (ev.data.type === 'telemetry') {
        if (ev.data.telemetry.ellipse.valid) {
          lastValidEllipse = ev.data.telemetry.ellipse;
        } else {
          lastValidEllipse = null;
          gpuUnwarper?.resetPbo();
        }
        updateScanUi(ev.data.telemetry);
      }
    };

    if (!gpuUnwarper) {
      try {
        gpuUnwarper = new GpuPolarUnwarper();
      } catch {
        gpuUnwarper = null;
      }
    } else {
      gpuUnwarper.resetPbo();
    }
    lastValidEllipse = null;
    polarFrameCounter = 0;
    lastPresentedFrames = -1;

    scanActive = true;
    btnStartScan.disabled = true;
    btnStopScan.disabled = false;
    scanStatusBadge.textContent = 'スキャン中';
    scheduleNextVideoFrame();
  } catch (err) {
    scanStream?.getTracks().forEach((t) => t.stop());
    scanStream = null;
    scanVideo.srcObject = null;
    scanHint.textContent = `カメラ起動エラー（HTTPS環境が必要です）: ${String(err)}`;
  }
});

function stopCamera() {
  scanActive = false;
  scanBusy = false;
  scanCompleted = false;
  if (scanRvfcId !== null && 'cancelVideoFrameCallback' in HTMLVideoElement.prototype) {
    (
      scanVideo as HTMLVideoElement & { cancelVideoFrameCallback: (id: number) => void }
    ).cancelVideoFrameCallback(scanRvfcId);
    scanRvfcId = null;
  }
  if (scanRafId !== null) {
    cancelAnimationFrame(scanRafId);
    scanRafId = null;
  }
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
  scanVideo.srcObject = null;
  scanWorker?.terminate();
  scanWorker = null;
  gpuUnwarper?.destroy();
  gpuUnwarper = null;
  lastValidEllipse = null;
  polarFrameCounter = 0;
  lastPresentedFrames = -1;
  btnStartScan.disabled = false;
  btnStopScan.disabled = true;
  viewfinderWrap.classList.remove('locking', 'done');
  scanStatusBadge.textContent = '停止';
  scanStatusBadge.className = 'status-badge';
}

btnStopScan.addEventListener('click', stopCamera);
window.addEventListener('pagehide', () => {
  if (scanActive) stopCamera();
});

btnResetScan.addEventListener('click', () => {
  scanCompleted = false;
  lastDecodedText = '';
  lastValidEllipse = null;
  polarFrameCounter = 0;
  lastPresentedFrames = -1;
  hudDiagWindowStart = 0;
  hudFrameCount = 0;
  hudSlotCount = 0;
  hudMeasuredFps = 0;
  hudMeasuredSlotsPerSec = 0;
  gpuUnwarper?.resetPbo();
  scanWorker?.postMessage({ type: 'reset' });
  viewfinderWrap.classList.remove('locking', 'done');
  scanOverlayCtx.clearRect(0, 0, scanOverlay.width, scanOverlay.height);
  scanProgressArc.style.strokeDashoffset = '641';
  scanProgressArc.style.stroke = '#0a84ff';
  scanBlockPills.innerHTML = '';
  telRot.textContent = '--°';
  telSnr.textContent = '0.0';
  telBlocks.textContent = '0 / 0';
  telRs.textContent = '0 B';
  scanHint.textContent = 'パターンを円の中に合わせてください（距離 20〜30cm）';
  scanOutput.textContent = 'ここに読み取ったテキストが表示されます';
  btnCopyResult.disabled = true;
  btnOpenUrl.classList.add('disabled');
  scanStatusBadge.textContent = scanActive ? 'スキャン中' : '待機中';
  scanStatusBadge.className = 'status-badge';
});

btnCopyResult.addEventListener('click', async () => {
  if (!lastDecodedText) return;
  await navigator.clipboard.writeText(lastDecodedText);
  btnCopyResult.textContent = 'コピーしました';
  setTimeout(() => {
    btnCopyResult.textContent = 'コピー';
  }, 1500);
});

// --- TAB 3: LOOPBACK SIMULATOR ---
const simCamCanvas = document.getElementById('sim-camera-canvas') as HTMLCanvasElement;
const simCamCtx = simCamCanvas.getContext('2d')!;
const simHudCanvas = document.getElementById('sim-hud-canvas') as HTMLCanvasElement;
const simHudCtx = simHudCanvas.getContext('2d')!;

const btnSimToggle = document.getElementById('btn-sim-toggle') as HTMLButtonElement;
const btnSimReset = document.getElementById('btn-sim-reset') as HTMLButtonElement;
const simStatus = document.getElementById('sim-status') as HTMLSpanElement;

const simRot = document.getElementById('sim-rot') as HTMLInputElement;
const simTilt = document.getElementById('sim-tilt') as HTMLInputElement;
const simTremor = document.getElementById('sim-tremor') as HTMLInputElement;
const simNoise = document.getElementById('sim-noise') as HTMLInputElement;
const simNight = document.getElementById('sim-night') as HTMLInputElement;
const simGlare = document.getElementById('sim-glare') as HTMLInputElement;

const simTelRot = document.getElementById('sim-tel-rot') as HTMLElement;
const simTelSnr = document.getElementById('sim-tel-snr') as HTMLElement;
const simTelBlocks = document.getElementById('sim-tel-blocks') as HTMLElement;
const simTelTime = document.getElementById('sim-tel-time') as HTMLElement;
const simOutput = document.getElementById('sim-output') as HTMLPreElement;

const bindVal = (el: HTMLInputElement, targetId: string, fmt: (v: number) => string) => {
  const out = document.getElementById(targetId)!;
  el.addEventListener('input', () => {
    out.textContent = fmt(Number(el.value));
  });
};
bindVal(simRot, 'val-sim-rot', (v) => `${v}°`);
bindVal(simTilt, 'val-sim-tilt', (v) => `${v}°`);
bindVal(simTremor, 'val-sim-tremor', (v) => `${(v / 10).toFixed(1)} px`);
bindVal(simNoise, 'val-sim-noise', (v) => `${v}`);
bindVal(simNight, 'val-sim-night', (v) => `${v}%`);
bindVal(simGlare, 'val-sim-glare', (v) => `${v}%`);

let simRunning = false;
let simBusy = false;
let simTimer: number | null = null;
let simStartMs = 0;
let simClockMs = 137;
const simDecoder = new ParticleCloudDecoder(DEFAULT_SLOT_DURATION_MS);

function resetSim() {
  simDecoder.reset();
  simStartMs = performance.now();
  simClockMs = 137;
  simOutput.textContent = '復号中...';
  simStatus.textContent = simRunning ? '実行中' : '停止中';
  simStatus.className = 'status-badge';
}

btnSimReset.addEventListener('click', resetSim);

btnSimToggle.addEventListener('click', () => {
  if (simRunning) {
    simRunning = false;
    if (simTimer !== null) window.clearInterval(simTimer);
    simTimer = null;
    btnSimToggle.textContent = 'シミュレーション開始';
    simStatus.textContent = '停止中';
    simStatus.className = 'status-badge';
    return;
  }

  simRunning = true;
  resetSim();
  btnSimToggle.textContent = '停止';
  simStatus.textContent = '実行中';
  simStatus.className = 'status-badge locked';

  // Step at simulated 30fps (33.33 ms) with re-entrancy guard
  simTimer = window.setInterval(async () => {
    if (!activeEncoded || !simRunning || simBusy) return;
    simBusy = true;
    try {
      simClockMs += 1000 / 30;

      const rgba = synthesizeCameraFrame(activeEncoded, simClockMs, {
        slotDurationMs: DEFAULT_SLOT_DURATION_MS,
        rotationDeg: Number(simRot.value),
        tiltDeg: Number(simTilt.value),
        tremorPx: Number(simTremor.value) / 10,
        noiseSigma: Number(simNoise.value),
        nightShift: Number(simNight.value) / 100,
        glareIntensity: Number(simGlare.value) / 100,
        chromaDepth: Number(optChroma.value) / 100,
        lumAssist: Number(optLum.value) / 1000,
        theme: optTheme.value === 'dark' ? 'dark' : 'light',
      });

      const imgData = new ImageData(new Uint8ClampedArray(rgba), ROI_SIZE, ROI_SIZE);
      simCamCtx.putImageData(imgData, 0, 0);

      const tel = await simDecoder.processFrame(rgba, simClockMs);

      // Draw dark canvas + B-G heatmap HUD
      simHudCtx.fillStyle = '#0c0f18';
      simHudCtx.fillRect(0, 0, ROI_SIZE, ROI_SIZE);
      drawDebugHud(simHudCtx, ROI_SIZE, ROI_SIZE, tel, false);

      simTelRot.textContent = tel.pilotLocked ? `${tel.rotationDeg.toFixed(0)}°` : '--°';
      simTelSnr.textContent = tel.pilotSnr.toFixed(2);
      simTelBlocks.textContent = `${tel.assembler.receivedCount} / ${tel.assembler.totalBlocks}`;
      simTelTime.textContent = `${((performance.now() - simStartMs) / 1000).toFixed(1)}s`;

      if (tel.assembler.complete && tel.assembler.text !== null) {
        simOutput.textContent = tel.assembler.text;
        simStatus.textContent = '復号完了！';
        simStatus.className = 'status-badge done';
      }
    } finally {
      simBusy = false;
    }
  }, 33);
});
