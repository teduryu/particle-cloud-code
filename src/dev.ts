import { DEFAULT_SLOT_DURATION_MS } from './core/modem.ts';
import { EncodedMessage, encodeMessage } from './core/protocol.ts';
import { FrameTelemetry, ParticleCloudDecoder, RingDiagStats, ROI_SIZE } from './decoder/cvPipeline.ts';
import { ParticleOrbRenderer } from './renderer/particleOrb.ts';
import { synthesizeCameraFrame } from './simulator/opticalChannel.ts';
import { CameraScannerController, CameraStreamInfo, ScannerFrameMeta } from './ui/cameraScanner.ts';
import {
  drawDebugHud,
  drawPilotRingProfile,
  drawTelemetrySparkline,
  drawZoneDiffBars,
  TelemetrySample,
} from './ui/debugHud.ts';

const MAX_HISTORY = 120;
const MAX_LOGS = 160;

// --- Shared State ---
let currentMsgId = 0;
let activeEncoded: EncodedMessage | null = null;
let orbRenderer: ParticleOrbRenderer | null = null;

// --- Tab Navigation ---
const tabButtons = document.querySelectorAll<HTMLButtonElement>('.tab-btn');
const panels = document.querySelectorAll<HTMLElement>('.panel');

function switchTab(target: string): void {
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
}

tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.dataset.tab) switchTab(btn.dataset.tab);
  });
});

// Support ?tab=scan or ?tab=loopback deep link
const urlParams = new URLSearchParams(window.location.search);

// --- Clipboard & Feedback Helper ---
async function copyTextWithFeedback(btn: HTMLButtonElement, text: string, doneLabel = 'コピーしました'): Promise<void> {
  const prev = btn.textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = doneLabel;
  } catch {
    btn.textContent = 'コピー失敗';
  }
  window.setTimeout(() => {
    btn.textContent = prev;
  }, 1500);
}

function downloadJsonFile(filename: string, obj: unknown): void {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function formatTimestampForFile(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function circularStdDevDeg(anglesDeg: number[]): number | null {
  if (anglesDeg.length < 2) return null;
  let sumSin = 0;
  let sumCos = 0;
  for (const deg of anglesDeg) {
    const rad = (deg * Math.PI) / 180;
    sumSin += Math.sin(rad);
    sumCos += Math.cos(rad);
  }
  const r = Math.hypot(sumSin, sumCos) / anglesDeg.length;
  if (r >= 0.999999) return 0;
  const stdRad = Math.sqrt(Math.max(0, -2 * Math.log(Math.max(1e-6, r))));
  return (stdRad * 180) / Math.PI;
}

// ============================================================
// TAB 1: EMIT LAB
// ============================================================
const emitStage = document.getElementById('emit-stage') as HTMLDivElement;
const orbCanvas = document.getElementById('orb-canvas') as HTMLCanvasElement;
const emitTextarea = document.getElementById('emit-text') as HTMLTextAreaElement;
const statBytes = document.getElementById('stat-bytes') as HTMLSpanElement;
const statProfile = document.getElementById('stat-profile') as HTMLSpanElement;
const statBlocks = document.getElementById('stat-blocks') as HTMLSpanElement;
const statSlots = document.getElementById('stat-slots') as HTMLSpanElement;
const statEta = document.getElementById('stat-eta') as HTMLSpanElement;
const statCarousel = document.getElementById('stat-carousel') as HTMLSpanElement;
const btnCopyEmitJson = document.getElementById('btn-copy-emit-json') as HTMLButtonElement;

const optTheme = document.getElementById('opt-theme') as HTMLSelectElement;
const optChroma = document.getElementById('opt-chroma') as HTMLInputElement;
const valChroma = document.getElementById('val-chroma') as HTMLElement;
const optLum = document.getElementById('opt-lum') as HTMLInputElement;
const valLum = document.getElementById('val-lum') as HTMLElement;
const optReduced = document.getElementById('opt-reduced') as HTMLInputElement;

if (urlParams.has('text')) {
  emitTextarea.value = urlParams.get('text') || '';
}
const osReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
optReduced.checked = osReduced;

async function updateEncodedMessage(): Promise<void> {
  const text = emitTextarea.value;
  currentMsgId = (currentMsgId + 1) & 0x03;
  try {
    activeEncoded = await encodeMessage(text, currentMsgId, true);
    orbRenderer?.setMessage(activeEncoded);

    const compTag = activeEncoded.compressed ? ' (deflate)' : ' (raw)';
    statBytes.textContent = `${activeEncoded.rawByteLength} B → ${activeEncoded.encodedByteLength} B${compTag}`;
    statProfile.textContent = `profile: ${activeEncoded.profile.name} (RS ${activeEncoded.profile.n},${activeEncoded.profile.k})`;
    const parityNote = activeEncoded.parityBlockCount > 0 ? ` + ${activeEncoded.parityBlockCount} parity` : '';
    statBlocks.textContent = `${activeEncoded.totalBlocks} blocks${parityNote}`;
    statSlots.textContent = `${activeEncoded.slots.length} slots (msgId=${activeEncoded.msgId})`;
    const etaSec = (activeEncoded.slots.length * DEFAULT_SLOT_DURATION_MS) / 1000;
    statEta.textContent = `1周 ${etaSec.toFixed(2)}s`;
  } catch (err) {
    statBytes.textContent = err instanceof Error ? err.message : 'エンコードエラー';
  }
}

function startOrbRenderer(): void {
  orbRenderer?.start((nowMs) => {
    const info = orbRenderer!.getCurrentSlotInfo(nowMs);
    if (info.totalBlocks > 0) {
      statCarousel.textContent = `Block ${info.blockIndex + 1}/${info.totalBlocks} · Slot ${info.slotIndex + 1}`;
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

document.querySelectorAll<HTMLButtonElement>('[data-payload]').forEach((btn) => {
  btn.addEventListener('click', () => {
    emitTextarea.value = btn.dataset.payload || '';
    void updateEncodedMessage();
  });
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

btnCopyEmitJson.addEventListener('click', () => {
  if (!activeEncoded) return;
  const payload = {
    capturedAt: new Date().toISOString(),
    mode: 'emit',
    options: {
      theme: optTheme.value,
      chromaDepth: Number(optChroma.value) / 100,
      lumAssist: Number(optLum.value) / 1000,
      reducedMotion: optReduced.checked,
      slotDurationMs: DEFAULT_SLOT_DURATION_MS,
    },
    encoded: {
      text: activeEncoded.text,
      wireVersion: activeEncoded.wireVersion,
      profile: activeEncoded.profile,
      compressed: activeEncoded.compressed,
      msgId: activeEncoded.msgId,
      rawByteLength: activeEncoded.rawByteLength,
      encodedByteLength: activeEncoded.encodedByteLength,
      totalBlocks: activeEncoded.totalBlocks,
      parityBlockCount: activeEncoded.parityBlockCount,
      superframeCount: activeEncoded.superframes.length,
      slotCount: activeEncoded.slots.length,
      carouselDurationSec: Number(((activeEncoded.slots.length * DEFAULT_SLOT_DURATION_MS) / 1000).toFixed(3)),
    },
  };
  void copyTextWithFeedback(btnCopyEmitJson, JSON.stringify(payload, null, 2));
});

void updateEncodedMessage();

// ============================================================
// TAB 2: CAMERA DIAGNOSTICS LAB
// ============================================================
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

const btnCopyDiag = document.getElementById('btn-copy-diag') as HTMLButtonElement;
const btnDownloadDiag = document.getElementById('btn-download-diag') as HTMLButtonElement;
const btnCopyLog = document.getElementById('btn-copy-log') as HTMLButtonElement;
const btnClearLog = document.getElementById('btn-clear-log') as HTMLButtonElement;

const chartSparkline = document.getElementById('chart-sparkline') as HTMLCanvasElement;
const chartSparklineCtx = chartSparkline.getContext('2d')!;
const chartPilotRing = document.getElementById('chart-pilot-ring') as HTMLCanvasElement;
const chartPilotRingCtx = chartPilotRing.getContext('2d')!;
const chartZoneBars = document.getElementById('chart-zone-bars') as HTMLCanvasElement;
const chartZoneBarsCtx = chartZoneBars.getContext('2d')!;

const kvRes = document.getElementById('kv-res') as HTMLElement;
const kvFps = document.getElementById('kv-fps') as HTMLElement;
const kvUnwarp = document.getElementById('kv-unwarp') as HTMLElement;
const kvCapture = document.getElementById('kv-capture') as HTMLElement;
const kvTrack = document.getElementById('kv-track') as HTMLElement;
const kvEllipse = document.getElementById('kv-ellipse') as HTMLElement;
const kvAxes = document.getElementById('kv-axes') as HTMLElement;
const kvProj = document.getElementById('kv-proj') as HTMLElement;
const kvInk = document.getElementById('kv-ink') as HTMLElement;
const kvBg = document.getElementById('kv-bg') as HTMLElement;
const telRot = document.getElementById('tel-rot') as HTMLElement;
const telSnr = document.getElementById('tel-snr') as HTMLElement;
const kvAmp = document.getElementById('kv-amp') as HTMLElement;
const kvLockStats = document.getElementById('kv-lock-stats') as HTMLElement;
const kvTiming = document.getElementById('kv-timing') as HTMLElement;
const scanStatusBadge = document.getElementById('scan-status-badge') as HTMLSpanElement;
const kvProto = document.getElementById('kv-proto') as HTMLElement;
const telBlocks = document.getElementById('tel-blocks') as HTMLElement;
const telRs = document.getElementById('tel-rs') as HTMLElement;
const kvTotals = document.getElementById('kv-totals') as HTMLElement;

const scanBlockPills = document.getElementById('scan-block-pills') as HTMLDivElement;
const scanOutput = document.getElementById('scan-output') as HTMLPreElement;
const btnCopyResult = document.getElementById('btn-copy-result') as HTMLButtonElement;
const btnOpenUrl = document.getElementById('btn-open-url') as HTMLAnchorElement;
const devEventLog = document.getElementById('dev-event-log') as HTMLPreElement;

let lastDecodedText = '';
let scanSessionStartMs = 0;
let firstLockMs: number | null = null;
let decodeCompleteMs: number | null = null;
let prevEllipseValid = false;
let prevPilotLocked = false;
let prevReceivedCount = 0;
let lastTelemetry: FrameTelemetry | null = null;
let lastMeta: ScannerFrameMeta | null = null;
let lastStreamInfo: CameraStreamInfo | null = null;

const telemetryHistory: TelemetrySample[] = [];
const slotRingHistory: RingDiagStats[][] = [];
const MAX_SLOT_RING_HISTORY = 30;
let lastSlotRingStats: RingDiagStats[] | null = null;
const eventLogs: string[] = [];

function appendLog(msg: string): void {
  const relSec = scanSessionStartMs > 0 ? ((performance.now() - scanSessionStartMs) / 1000).toFixed(2) : '0.00';
  const entry = `[+${relSec.padStart(6, ' ')}s] ${msg}`;
  eventLogs.push(entry);
  if (eventLogs.length > MAX_LOGS) eventLogs.shift();
  devEventLog.textContent = eventLogs.join('\n');
  devEventLog.scrollTop = devEventLog.scrollHeight;
}

function resetScanDiagnostics(): void {
  scanSessionStartMs = performance.now();
  firstLockMs = null;
  decodeCompleteMs = null;
  prevEllipseValid = false;
  prevPilotLocked = false;
  prevReceivedCount = 0;
  lastTelemetry = null;
  lastMeta = null;
  telemetryHistory.length = 0;
  slotRingHistory.length = 0;
  lastSlotRingStats = null;
  drawTelemetrySparkline(chartSparklineCtx, chartSparkline.width, chartSparkline.height, telemetryHistory);
  drawPilotRingProfile(chartPilotRingCtx, chartPilotRing.width, chartPilotRing.height, new Float32Array(0), 0, false);
  drawZoneDiffBars(chartZoneBarsCtx, chartZoneBars.width, chartZoneBars.height, new Float32Array(0));
}

function buildDiagnosticSnapshot() {
  const snrs = telemetryHistory.map((s) => s.snr);
  const amps = telemetryHistory.map((s) => s.amp);
  const lockedSamples = telemetryHistory.filter((s) => s.locked);
  const lockedRots = lockedSamples.map((s) => s.rotDeg);
  const avg = (arr: number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const isFiniteNum = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v);
  const capTimes = telemetryHistory.map((s) => s.captureMs).filter(isFiniteNum);
  const wrkTimes = telemetryHistory.map((s) => s.workerMs).filter(isFiniteNum);
  const slTimes = telemetryHistory.map((s) => s.slotDecodeMs).filter(isFiniteNum);
  const gsTimes = telemetryHistory.map((s) => s.geomSyncMs).filter(isFiniteNum);

  return {
    schemaVersion: 'pcc-dev-diag-v1',
    capturedAt: new Date().toISOString(),
    environment: {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      devicePixelRatio: window.devicePixelRatio,
      slotDurationMs: DEFAULT_SLOT_DURATION_MS,
      url: window.location.href,
    },
    camera: lastStreamInfo,
    summary: {
      windowSamples: telemetryHistory.length,
      totalFrames: lastMeta?.totalFrames ?? 0,
      totalSlots: lastMeta?.totalSlots ?? 0,
      measuredFps: Number((lastMeta?.measuredFps ?? 0).toFixed(2)),
      measuredSlotsPerSec: Number((lastMeta?.measuredSlotsPerSec ?? 0).toFixed(2)),
      droppedFrameBursts: lastMeta?.droppedFrameBursts ?? 0,
      snrMin: snrs.length ? Number(Math.min(...snrs).toFixed(3)) : 0,
      snrAvg: Number(avg(snrs).toFixed(3)),
      snrMax: snrs.length ? Number(Math.max(...snrs).toFixed(3)) : 0,
      ampAvg: Number(avg(amps).toFixed(4)),
      lockRatePct: telemetryHistory.length
        ? Number(((lockedSamples.length / telemetryHistory.length) * 100).toFixed(1))
        : 0,
      rotationStdDevDeg:
        circularStdDevDeg(lockedRots) !== null ? Number(circularStdDevDeg(lockedRots)!.toFixed(2)) : null,
      timeToFirstLockMs: firstLockMs !== null ? Math.round(firstLockMs) : null,
      timeToDecodeMs: decodeCompleteMs !== null ? Math.round(decodeCompleteMs) : null,
      invalidEllipseCount: lastTelemetry?.invalidEllipseCount ?? 0,
      timingMs: {
        captureAvg: capTimes.length ? Number(avg(capTimes).toFixed(2)) : null,
        captureMax: capTimes.length ? Number(Math.max(...capTimes).toFixed(2)) : null,
        workerAvg: wrkTimes.length ? Number(avg(wrkTimes).toFixed(2)) : null,
        workerMax: wrkTimes.length ? Number(Math.max(...wrkTimes).toFixed(2)) : null,
        slotDecodeAvg: slTimes.length ? Number(avg(slTimes).toFixed(2)) : null,
        slotDecodeMax: slTimes.length ? Number(Math.max(...slTimes).toFixed(2)) : null,
        geomSyncAvg: gsTimes.length ? Number(avg(gsTimes).toFixed(2)) : null,
        geomSyncMax: gsTimes.length ? Number(Math.max(...gsTimes).toFixed(2)) : null,
      },
      ringSummary:
        slotRingHistory.length > 0
          ? [0, 1, 2].map((rIdx) => {
              const latestBias = slotRingHistory[slotRingHistory.length - 1][rIdx].biasScale;
              return {
                ring: rIdx,
                zones: slotRingHistory[slotRingHistory.length - 1][rIdx].zones,
                slotsSampled: slotRingHistory.length,
                meanAbsLlr: Number(avg(slotRingHistory.map((s) => s[rIdx].meanAbsLlr)).toFixed(4)),
                meanDiffMag: Number(avg(slotRingHistory.map((s) => s[rIdx].meanDiffMag)).toFixed(4)),
                meanValidRatio: Number(avg(slotRingHistory.map((s) => s[rIdx].meanValidRatio)).toFixed(3)),
                onesRatio: Number(avg(slotRingHistory.map((s) => s[rIdx].onesRatio)).toFixed(3)),
                biasScale: latestBias !== undefined ? Number(latestBias.toFixed(3)) : null,
              };
            })
          : null,
    },
    latestTelemetry: lastTelemetry
      ? {
          ellipse: lastTelemetry.ellipse,
          rotationDeg: Number(lastTelemetry.rotationDeg.toFixed(2)),
          pilotSnr: Number(lastTelemetry.pilotSnr.toFixed(3)),
          pilotLocked: lastTelemetry.pilotLocked,
          slotFired: lastTelemetry.slotFired,
          pilotAmp: lastTelemetry.pilotAmp !== undefined ? Number(lastTelemetry.pilotAmp.toFixed(4)) : null,
          onesRatio: lastTelemetry.onesRatio !== undefined ? Number(lastTelemetry.onesRatio.toFixed(3)) : null,
          slotDecodeMs: lastTelemetry.slotDecodeMs !== undefined ? Number(lastTelemetry.slotDecodeMs.toFixed(2)) : null,
          softSlotCount: lastTelemetry.softSlotCount ?? null,
          tiltWarnStreak: lastTelemetry.tiltWarnStreak ?? null,
          invalidEllipseCount: lastTelemetry.invalidEllipseCount ?? null,
          projKConfidence:
            lastTelemetry.projKConfidence !== undefined ? Number(lastTelemetry.projKConfidence.toFixed(3)) : null,
          rsSkewMs: lastTelemetry.rsSkewMs !== undefined ? Number(lastTelemetry.rsSkewMs.toFixed(2)) : null,
          ringStats: (lastSlotRingStats ?? lastTelemetry.ringStats)?.map((r) => ({
            ring: r.ring,
            zones: r.zones,
            meanAbsLlr: Number(r.meanAbsLlr.toFixed(4)),
            meanDiffMag: Number(r.meanDiffMag.toFixed(4)),
            meanValidRatio: Number(r.meanValidRatio.toFixed(3)),
            onesRatio: Number(r.onesRatio.toFixed(3)),
            biasScale: r.biasScale !== undefined ? Number(r.biasScale.toFixed(3)) : null,
          })) ?? null,
          assembler: lastTelemetry.assembler,
        }
      : null,
    recentFrames: telemetryHistory.slice(-60).map((s) => ({
      tMs: Math.round(s.tMs),
      snr: Number(s.snr.toFixed(2)),
      amp: Number(s.amp.toFixed(4)),
      rotDeg: Number(s.rotDeg.toFixed(1)),
      locked: s.locked,
      slot: s.slotFired,
      ones: Number(s.onesRatio.toFixed(2)),
      gpu: s.usedGpuPolar,
      rx: s.receivedCount,
      capMs: s.captureMs !== undefined ? Number(s.captureMs.toFixed(2)) : null,
      wrkMs: s.workerMs !== undefined ? Number(s.workerMs.toFixed(2)) : null,
      slMs: s.slotDecodeMs !== undefined ? Number(s.slotDecodeMs.toFixed(2)) : null,
      gpuRoi: s.gpuRoiUsed ?? false,
      softN: s.softSlotCount ?? null,
      tiltS: s.tiltWarnStreak ?? null,
    })),
    eventLog: eventLogs,
  };
}

function updateScanDiagnosticsUi(tel: FrameTelemetry, meta: ScannerFrameMeta): void {
  lastTelemetry = tel;
  if (tel.slotFired && tel.ringStats && tel.ringStats.length === 3) {
    const snap = tel.ringStats.map((r) => ({ ...r }));
    lastSlotRingStats = snap;
    if (tel.pilotLocked) {
      slotRingHistory.push(snap);
      if (slotRingHistory.length > MAX_SLOT_RING_HISTORY) slotRingHistory.shift();
    }
  }
  lastMeta = meta;

  const now = performance.now();
  const relMs = scanSessionStartMs > 0 ? now - scanSessionStartMs : 0;

  // Record transitions in event log
  if (tel.ellipse.valid !== prevEllipseValid) {
    appendLog(
      tel.ellipse.valid
        ? `Ellipse acquired (a=${tel.ellipse.a.toFixed(1)}, b=${tel.ellipse.b.toFixed(1)}, AR=${tel.ellipse.aspectRatio.toFixed(2)})`
        : 'Ellipse lost'
    );
    prevEllipseValid = tel.ellipse.valid;
  }
  if (tel.pilotLocked !== prevPilotLocked) {
    if (tel.pilotLocked && firstLockMs === null) firstLockMs = relMs;
    appendLog(
      tel.pilotLocked
        ? `Pilot LOCKED (rot=${tel.rotationDeg.toFixed(1)}°, SNR=${tel.pilotSnr.toFixed(2)}, amp=${(tel.pilotAmp ?? 0).toFixed(3)})`
        : `Pilot unlocked (SNR=${tel.pilotSnr.toFixed(2)})`
    );
    prevPilotLocked = tel.pilotLocked;
  }
  if (tel.assembler.receivedCount > prevReceivedCount) {
    appendLog(
      `Block received: ${tel.assembler.receivedCount}/${tel.assembler.totalBlocks} (profile=${tel.assembler.activeProfile ?? '?'}, RS=${tel.assembler.lastErrorsCorrected}B)`
    );
    prevReceivedCount = tel.assembler.receivedCount;
  }
  if (tel.assembler.complete && tel.assembler.text !== null && decodeCompleteMs === null) {
    decodeCompleteMs = relMs;
    appendLog(`DECODE COMPLETE in ${(relMs / 1000).toFixed(2)}s (${tel.assembler.text.length} chars)`);
  }

  // Push rolling history sample
  telemetryHistory.push({
    tMs: relMs,
    snr: tel.pilotSnr,
    amp: tel.pilotAmp ?? 0,
    rotDeg: tel.rotationDeg,
    locked: tel.pilotLocked,
    slotFired: tel.slotFired,
    onesRatio: tel.onesRatio ?? 0,
    fps: meta.measuredFps,
    valid: tel.ellipse.valid,
    aspectRatio: tel.ellipse.aspectRatio,
    projK: tel.ellipse.projK ?? 0,
    inkStrength: tel.ellipse.inkStrength,
    bgLum: tel.ellipse.bgLum ?? 0,
    receivedCount: tel.assembler.receivedCount,
    totalBlocks: tel.assembler.totalBlocks,
    rsErrors: tel.assembler.lastErrorsCorrected,
    usedGpuPolar: meta.usedGpuPolar,
    captureMs: meta.captureMs,
    workerMs: meta.workerMs,
    slotDecodeMs: tel.slotDecodeMs,
    geomSyncMs: meta.geomSyncMs,
    gpuRoiUsed: meta.gpuRoiUsed,
    softSlotCount: tel.softSlotCount,
    tiltWarnStreak: tel.tiltWarnStreak,
  });
  if (telemetryHistory.length > MAX_HISTORY) telemetryHistory.shift();

  // HUD Overlay
  if (optHud.checked) {
    const ampStr = (tel.pilotAmp ?? 0).toFixed(3);
    const onesPct = Math.round((tel.onesRatio ?? 0) * 100);
    const modeTag = meta.usedGpuPolar ? 'GPU' : 'CPU';
    const diag = `${meta.measuredFps.toFixed(0)}fps ${meta.measuredSlotsPerSec.toFixed(1)}sl/s ${modeTag} A=${ampStr} 1s=${onesPct}%`;
    drawDebugHud(scanOverlayCtx, scanOverlay.width, scanOverlay.height, tel, true, diag);
  } else {
    scanOverlayCtx.clearRect(0, 0, scanOverlay.width, scanOverlay.height);
  }

  // Live Charts
  drawTelemetrySparkline(chartSparklineCtx, chartSparkline.width, chartSparkline.height, telemetryHistory);
  drawPilotRingProfile(
    chartPilotRingCtx,
    chartPilotRing.width,
    chartPilotRing.height,
    tel.pilotRingDiff,
    tel.rotationDeg,
    tel.pilotLocked
  );
  drawZoneDiffBars(chartZoneBarsCtx, chartZoneBars.width, chartZoneBars.height, tel.zoneDiffs);

  // Rolling summary stats
  let snrSum = 0;
  let snrMax = 0;
  const lockedRots: number[] = [];
  for (const s of telemetryHistory) {
    snrSum += s.snr;
    if (s.snr > snrMax) snrMax = s.snr;
    if (s.locked) lockedRots.push(s.rotDeg);
  }
  const snrAvg = telemetryHistory.length ? snrSum / telemetryHistory.length : 0;
  const lockRate = telemetryHistory.length ? (lockedRots.length / telemetryHistory.length) * 100 : 0;
  const rotStd = circularStdDevDeg(lockedRots);

  // Key-Value Diagnostics
  kvFps.textContent = `${meta.measuredFps.toFixed(1)} fps / ${meta.measuredSlotsPerSec.toFixed(1)} sl/s`;
  kvUnwarp.textContent = meta.usedGpuPolar ? 'GPU Polar FBO (120×12)' : 'CPU ROI Sync (128×128)';
  kvCapture.textContent = `${meta.captureSource} (${meta.frameIntervalMs.toFixed(1)}ms) / drop=${meta.droppedFrameBursts}`;

  const e = tel.ellipse;
  kvEllipse.textContent = e.valid ? `OK (${e.cx.toFixed(1)}, ${e.cy.toFixed(1)})` : '未検出';
  kvAxes.textContent = e.valid ? `(${e.a.toFixed(1)}, ${e.b.toFixed(1)}) AR=${e.aspectRatio.toFixed(2)}` : '--';
  kvProj.textContent = e.valid
    ? `φ=${((e.phi * 180) / Math.PI).toFixed(1)}° k=${(e.projK ?? 0).toFixed(3)}`
    : '--';
  kvInk.textContent = e.valid ? `${e.inkStrength.toFixed(3)}${e.tiltWarning ? ' [TILT!]' : ''}` : '--';
  kvBg.textContent =
    e.bgLum !== undefined
      ? `Y=${e.bgLum.toFixed(0)} (${Math.round(e.bgR ?? 0)},${Math.round(e.bgG ?? 0)},${Math.round(e.bgB ?? 0)})`
      : '--';

  telRot.textContent = tel.pilotLocked ? `${tel.rotationDeg.toFixed(1)}°` : '--°';
  telSnr.textContent = `${tel.pilotSnr.toFixed(2)} / ${snrAvg.toFixed(2)} / ${snrMax.toFixed(2)}`;
  kvAmp.textContent = `${(tel.pilotAmp ?? 0).toFixed(4)} / ${Math.round((tel.onesRatio ?? 0) * 100)}%`;
  kvLockStats.textContent = `${lockRate.toFixed(0)}% / σ=${rotStd !== null ? `${rotStd.toFixed(1)}°` : '--'}`;
  kvTiming.textContent = `${firstLockMs !== null ? `${(firstLockMs / 1000).toFixed(2)}s` : '--'} / ${
    decodeCompleteMs !== null ? `${(decodeCompleteMs / 1000).toFixed(2)}s` : '--'
  }`;

  kvProto.textContent = `${tel.assembler.activeProfile ?? '--'} / msg=${tel.assembler.msgId ?? '--'}`;
  telBlocks.textContent = `${tel.assembler.receivedCount} / ${tel.assembler.totalBlocks}`;
  telRs.textContent = `${tel.assembler.lastErrorsCorrected} B`;
  kvTotals.textContent = `${meta.totalFrames} f / ${meta.totalSlots} sl`;

  // Progress arc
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
    lastDecodedText = tel.assembler.text;
    viewfinderWrap.classList.remove('locking');
    viewfinderWrap.classList.add('done');
    scanStatusBadge.textContent = '復号完了';
    scanStatusBadge.className = 'status-badge done';
    scanHint.textContent = `読み取り完了 (${decodeCompleteMs !== null ? (decodeCompleteMs / 1000).toFixed(2) : '0.00'}s)`;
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
        ? `受信中 (${tel.assembler.receivedCount}/${tel.assembler.totalBlocks}) — SNR ${tel.pilotSnr.toFixed(2)}`
        : `パイロットロック完了 — SNR ${tel.pilotSnr.toFixed(2)}`;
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

const scanner = new CameraScannerController(scanVideo, {
  onTelemetry: (tel, meta) => updateScanDiagnosticsUi(tel, meta),
  onStart: (info) => {
    lastStreamInfo = info;
    resetScanDiagnostics();
    kvRes.textContent = `${info.videoWidth}×${info.videoHeight} @ ${info.frameRate ? `${info.frameRate.toFixed(0)}fps` : '?'} (${info.facingMode ?? '?'})`;
    kvUnwarp.textContent = info.gpuPolarAvailable ? 'GPU Polar Ready' : 'CPU ROI Only';
    kvTrack.textContent = `${info.focusMode ?? '-'} / ${info.exposureMode ?? '-'} / ${info.whiteBalanceMode ?? '-'}`;
    btnStartScan.disabled = true;
    btnStopScan.disabled = false;
    scanStatusBadge.textContent = 'スキャン中';
    scanStatusBadge.className = 'status-badge';
    appendLog(
      `Camera started: ${info.videoWidth}x${info.videoHeight} @ ${info.frameRate ?? '?'}fps, GPU=${info.gpuPolarAvailable}, rVFC=${info.rvfcSupported}`
    );
  },
  onStop: () => {
    btnStartScan.disabled = false;
    btnStopScan.disabled = true;
    viewfinderWrap.classList.remove('locking', 'done');
    scanStatusBadge.textContent = '停止';
    scanStatusBadge.className = 'status-badge';
    appendLog('Camera stopped');
  },
  onError: (err) => {
    scanHint.textContent = `カメラ起動エラー（HTTPS環境が必要です）: ${String(err)}`;
    appendLog(`Camera ERROR: ${String(err)}`);
  },
});

btnStartScan.addEventListener('click', () => {
  void scanner.start();
});

btnStopScan.addEventListener('click', () => {
  scanner.stop();
});

btnResetScan.addEventListener('click', () => {
  lastDecodedText = '';
  scanner.reset();
  resetScanDiagnostics();
  viewfinderWrap.classList.remove('locking', 'done');
  scanOverlayCtx.clearRect(0, 0, scanOverlay.width, scanOverlay.height);
  scanProgressArc.style.strokeDashoffset = '641';
  scanProgressArc.style.stroke = '#0a84ff';
  scanBlockPills.innerHTML = '';
  telRot.textContent = '--°';
  telSnr.textContent = '0.00';
  telBlocks.textContent = '0 / 0';
  telRs.textContent = '0 B';
  kvAmp.textContent = '--';
  kvLockStats.textContent = '--';
  kvTiming.textContent = '--';
  kvProto.textContent = '--';
  kvTotals.textContent = '0 / 0';
  scanHint.textContent = 'パターンを円の中に合わせてください（距離 20〜30cm）';
  scanOutput.textContent = 'ここに読み取ったテキストが表示されます';
  btnCopyResult.disabled = true;
  btnOpenUrl.classList.add('disabled');
  scanStatusBadge.textContent = scanner.isActive() ? 'スキャン中' : '待機中';
  scanStatusBadge.className = 'status-badge';
  appendLog('Decoder reset');
});

btnCopyResult.addEventListener('click', () => {
  if (!lastDecodedText) return;
  void copyTextWithFeedback(btnCopyResult, lastDecodedText);
});

btnCopyDiag.addEventListener('click', () => {
  const snap = buildDiagnosticSnapshot();
  void copyTextWithFeedback(btnCopyDiag, JSON.stringify(snap, null, 2));
});

btnDownloadDiag.addEventListener('click', () => {
  const snap = buildDiagnosticSnapshot();
  downloadJsonFile(`pcc-diag-${formatTimestampForFile()}.json`, snap);
});

btnCopyLog.addEventListener('click', () => {
  void copyTextWithFeedback(btnCopyLog, eventLogs.join('\n') || '(empty)');
});

btnClearLog.addEventListener('click', () => {
  eventLogs.length = 0;
  devEventLog.textContent = 'ログをクリアしました';
});

// Initialize empty charts
drawTelemetrySparkline(chartSparklineCtx, chartSparkline.width, chartSparkline.height, telemetryHistory);
drawPilotRingProfile(chartPilotRingCtx, chartPilotRing.width, chartPilotRing.height, new Float32Array(0), 0, false);
drawZoneDiffBars(chartZoneBarsCtx, chartZoneBars.width, chartZoneBars.height, new Float32Array(0));

// ============================================================
// TAB 3: LOOPBACK SIMULATOR
// ============================================================
const simCamCanvas = document.getElementById('sim-camera-canvas') as HTMLCanvasElement;
const simCamCtx = simCamCanvas.getContext('2d')!;
const simHudCanvas = document.getElementById('sim-hud-canvas') as HTMLCanvasElement;
const simHudCtx = simHudCanvas.getContext('2d')!;
const simPilotCanvas = document.getElementById('sim-pilot-canvas') as HTMLCanvasElement;
const simPilotCtx = simPilotCanvas.getContext('2d')!;

const btnSimToggle = document.getElementById('btn-sim-toggle') as HTMLButtonElement;
const btnSimReset = document.getElementById('btn-sim-reset') as HTMLButtonElement;
const btnCopySimJson = document.getElementById('btn-copy-sim-json') as HTMLButtonElement;
const simFpsSelect = document.getElementById('sim-fps') as HTMLSelectElement;
const simStatus = document.getElementById('sim-status') as HTMLSpanElement;

const simRot = document.getElementById('sim-rot') as HTMLInputElement;
const simTilt = document.getElementById('sim-tilt') as HTMLInputElement;
const simTremor = document.getElementById('sim-tremor') as HTMLInputElement;
const simNoise = document.getElementById('sim-noise') as HTMLInputElement;
const simNight = document.getElementById('sim-night') as HTMLInputElement;
const simGlare = document.getElementById('sim-glare') as HTMLInputElement;

const simTelRot = document.getElementById('sim-tel-rot') as HTMLElement;
const simTelSnr = document.getElementById('sim-tel-snr') as HTMLElement;
const simTelAmp = document.getElementById('sim-tel-amp') as HTMLElement;
const simTelBlocks = document.getElementById('sim-tel-blocks') as HTMLElement;
const simTelRs = document.getElementById('sim-tel-rs') as HTMLElement;
const simTelTime = document.getElementById('sim-tel-time') as HTMLElement;
const simOutput = document.getElementById('sim-output') as HTMLPreElement;

const simBindings: Array<{ el: HTMLInputElement; targetId: string; fmt: (v: number) => string }> = [
  { el: simRot, targetId: 'val-sim-rot', fmt: (v) => `${v}°` },
  { el: simTilt, targetId: 'val-sim-tilt', fmt: (v) => `${v}°` },
  { el: simTremor, targetId: 'val-sim-tremor', fmt: (v) => `${(v / 10).toFixed(1)} px` },
  { el: simNoise, targetId: 'val-sim-noise', fmt: (v) => `${v}` },
  { el: simNight, targetId: 'val-sim-night', fmt: (v) => `${v}%` },
  { el: simGlare, targetId: 'val-sim-glare', fmt: (v) => `${v}%` },
];

function syncSimSliderLabels(): void {
  for (const b of simBindings) {
    document.getElementById(b.targetId)!.textContent = b.fmt(Number(b.el.value));
  }
}

for (const b of simBindings) {
  b.el.addEventListener('input', syncSimSliderLabels);
}

const SIM_PRESETS: Record<
  string,
  { rot: number; tilt: number; tremor: number; noise: number; night: number; glare: number }
> = {
  clean: { rot: 0, tilt: 0, tremor: 0, noise: 2, night: 0, glare: 0 },
  tilt30: { rot: 135, tilt: 30, tremor: 15, noise: 4, night: 0, glare: 0 },
  night: { rot: 90, tilt: 15, tremor: 20, noise: 5, night: 90, glare: 0 },
  dim: { rot: 210, tilt: 15, tremor: 25, noise: 14, night: 20, glare: 0 },
  stress: { rot: 135, tilt: 22, tremor: 45, noise: 8, night: 40, glare: 45 },
};

document.querySelectorAll<HTMLButtonElement>('[data-sim-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.simPreset;
    const preset = key ? SIM_PRESETS[key] : undefined;
    if (!preset) return;
    simRot.value = String(preset.rot);
    simTilt.value = String(preset.tilt);
    simTremor.value = String(preset.tremor);
    simNoise.value = String(preset.noise);
    simNight.value = String(preset.night);
    simGlare.value = String(preset.glare);
    syncSimSliderLabels();
    if (simRunning) resetSim();
  });
});

let simRunning = false;
let simBusy = false;
let simTimer: number | null = null;
let simStartMs = 0;
let simClockMs = 137;
let simFrameCount = 0;
let simLastTel: FrameTelemetry | null = null;
const simDecoder = new ParticleCloudDecoder(DEFAULT_SLOT_DURATION_MS);

function resetSim(): void {
  simDecoder.reset();
  simStartMs = performance.now();
  simClockMs = 137;
  simFrameCount = 0;
  simLastTel = null;
  simOutput.textContent = '復号中...';
  simStatus.textContent = simRunning ? '実行中' : '停止中';
  simStatus.className = simRunning ? 'status-badge locked' : 'status-badge';
}

btnSimReset.addEventListener('click', resetSim);

btnCopySimJson.addEventListener('click', () => {
  const payload = {
    capturedAt: new Date().toISOString(),
    mode: 'loopback',
    channelConfig: {
      fps: Number(simFpsSelect.value),
      rotationDeg: Number(simRot.value),
      tiltDeg: Number(simTilt.value),
      tremorPx: Number(simTremor.value) / 10,
      noiseSigma: Number(simNoise.value),
      nightShift: Number(simNight.value) / 100,
      glareIntensity: Number(simGlare.value) / 100,
      chromaDepth: Number(optChroma.value) / 100,
      lumAssist: Number(optLum.value) / 1000,
      theme: optTheme.value,
    },
    simFrames: simFrameCount,
    simElapsedSec: Number(((simClockMs - 137) / 1000).toFixed(3)),
    latestTelemetry: simLastTel
      ? {
          ellipse: simLastTel.ellipse,
          rotationDeg: Number(simLastTel.rotationDeg.toFixed(2)),
          pilotSnr: Number(simLastTel.pilotSnr.toFixed(3)),
          pilotLocked: simLastTel.pilotLocked,
          pilotAmp: simLastTel.pilotAmp !== undefined ? Number(simLastTel.pilotAmp.toFixed(4)) : null,
          onesRatio: simLastTel.onesRatio !== undefined ? Number(simLastTel.onesRatio.toFixed(3)) : null,
          ringStats: simLastTel.ringStats?.map((r) => ({
            ring: r.ring,
            zones: r.zones,
            meanAbsLlr: Number(r.meanAbsLlr.toFixed(4)),
            meanDiffMag: Number(r.meanDiffMag.toFixed(4)),
            meanValidRatio: Number(r.meanValidRatio.toFixed(3)),
            onesRatio: Number(r.onesRatio.toFixed(3)),
          })) ?? null,
          assembler: simLastTel.assembler,
        }
      : null,
  };
  void copyTextWithFeedback(btnCopySimJson, JSON.stringify(payload, null, 2));
});

function startSimInterval(): void {
  if (simTimer !== null) window.clearInterval(simTimer);
  const fps = Number(simFpsSelect.value) || 30;
  const intervalMs = Math.max(16, Math.round(1000 / fps));

  simTimer = window.setInterval(async () => {
    if (!activeEncoded || !simRunning || simBusy) return;
    simBusy = true;
    try {
      const currentFps = Number(simFpsSelect.value) || 30;
      simClockMs += 1000 / currentFps;
      simFrameCount++;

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
      simLastTel = tel;

      simHudCtx.fillStyle = '#0c0f18';
      simHudCtx.fillRect(0, 0, ROI_SIZE, ROI_SIZE);
      drawDebugHud(simHudCtx, ROI_SIZE, ROI_SIZE, tel, false);
      drawPilotRingProfile(
        simPilotCtx,
        simPilotCanvas.width,
        simPilotCanvas.height,
        tel.pilotRingDiff,
        tel.rotationDeg,
        tel.pilotLocked
      );

      simTelRot.textContent = tel.pilotLocked ? `${tel.rotationDeg.toFixed(1)}°` : '--°';
      simTelSnr.textContent = tel.pilotSnr.toFixed(2);
      simTelAmp.textContent = (tel.pilotAmp ?? 0).toFixed(3);
      simTelBlocks.textContent = `${tel.assembler.receivedCount} / ${tel.assembler.totalBlocks}`;
      simTelRs.textContent = `${tel.assembler.lastErrorsCorrected} B`;
      simTelTime.textContent = `${((performance.now() - simStartMs) / 1000).toFixed(1)}s`;

      if (tel.assembler.complete && tel.assembler.text !== null) {
        simOutput.textContent = tel.assembler.text;
        simStatus.textContent = '復号完了！';
        simStatus.className = 'status-badge done';
      }
    } finally {
      simBusy = false;
    }
  }, intervalMs);
}

simFpsSelect.addEventListener('change', () => {
  if (simRunning) {
    resetSim();
    startSimInterval();
  }
});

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
  startSimInterval();
});

// Honor initial ?tab=...
const initialTab = urlParams.get('tab');
if (initialTab === 'scan' || initialTab === 'loopback' || initialTab === 'emit') {
  switchTab(initialTab);
}
