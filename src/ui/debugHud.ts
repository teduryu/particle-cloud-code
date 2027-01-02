import { DATA_ZONE_LIST, PILOT_ANGLES_DEG, PILOT_ZONE_LIST, ZONES } from '../core/zones.ts';
import { FrameTelemetry, ROI_SIZE } from '../decoder/cvPipeline.ts';

export interface TelemetrySample {
  tMs: number;
  snr: number;
  amp: number;
  rotDeg: number;
  locked: boolean;
  slotFired: boolean;
  onesRatio: number;
  fps: number;
  valid: boolean;
  aspectRatio: number;
  projK: number;
  inkStrength: number;
  bgLum: number;
  receivedCount: number;
  totalBlocks: number;
  rsErrors: number;
  usedGpuPolar: boolean;
  captureMs?: number;
  workerMs?: number;
  slotDecodeMs?: number;
  geomSyncMs?: number;
  gpuRoiUsed?: boolean;
  softSlotCount?: number;
  tiltWarnStreak?: number;
}

export function drawDebugHud(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  tel: FrameTelemetry,
  clearFirst = true,
  diagText?: string
): void {
  if (clearFirst) ctx.clearRect(0, 0, w, h);
  if (!tel.ellipse.valid) {
    if (diagText) drawDiagPill(ctx, w, h, diagText);
    return;
  }

  const sx = w / ROI_SIZE;
  const sy = h / ROI_SIZE;
  const e = tel.ellipse;

  ctx.save();
  // Fitted covariance ellipse
  ctx.strokeStyle = e.tiltWarning ? '#ff9500' : 'rgba(52, 199, 89, 0.9)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.ellipse(e.cx * sx, e.cy * sy, e.a * sx, e.b * sy, e.phi, 0, Math.PI * 2);
  ctx.stroke();

  // 36 zone temporal difference dots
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
      const mag = Math.min(1, Math.abs(val) / 2.0);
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

  if (diagText) drawDiagPill(ctx, w, h, diagText);
  ctx.restore();
}

function drawDiagPill(ctx: CanvasRenderingContext2D, w: number, h: number, diagText: string): void {
  ctx.save();
  ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  const padX = 6;
  const textW = ctx.measureText(diagText).width;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.68)';
  ctx.fillRect(w * 0.5 - textW * 0.5 - padX, h - 38, textW + padX * 2, 15);
  ctx.fillStyle = '#f5f7ff';
  ctx.fillText(diagText, w * 0.5, h - 25);
  ctx.restore();
}

/**
 * Draw 120-bin angular pilot-ring temporal diff waveform with expected 4 pilot peak markers.
 */
export function drawPilotRingProfile(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  pilotRingDiff: Float32Array,
  rotationDeg: number,
  pilotLocked: boolean
): void {
  ctx.save();
  ctx.fillStyle = '#0c101b';
  ctx.fillRect(0, 0, w, h);

  const n = pilotRingDiff.length;
  const midY = h * 0.52;

  // Baseline
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(w, midY);
  ctx.stroke();

  if (n === 0) {
    ctx.restore();
    return;
  }

  // Expected 4 pilot angular positions
  if (pilotLocked) {
    ctx.strokeStyle = 'rgba(255, 214, 10, 0.45)';
    ctx.lineWidth = 1;
    for (const baseDeg of PILOT_ANGLES_DEG) {
      const deg = (((baseDeg + rotationDeg) % 360) + 360) % 360;
      const x = (deg / 360) * w;
      ctx.beginPath();
      ctx.moveTo(x, 4);
      ctx.lineTo(x, h - 4);
      ctx.stroke();
    }
  }

  let peak = 0.04;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(pilotRingDiff[i]);
    if (a > peak) peak = a;
  }
  const scaleY = (h * 0.42) / peak;

  ctx.strokeStyle = pilotLocked ? '#30d158' : '#0a84ff';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * w;
    const y = midY - pilotRingDiff[i] * scaleY;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  ctx.fillStyle = 'rgba(235, 235, 245, 0.65)';
  ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`120-bin Pilot Ring (peak ${peak.toFixed(3)})`, 6, 12);
  ctx.restore();
}

/**
 * Draw 32 data-zone temporal diffs as bipolar bars.
 */
export function drawZoneDiffBars(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  zoneDiffs: Float32Array
): void {
  ctx.save();
  ctx.fillStyle = '#0c101b';
  ctx.fillRect(0, 0, w, h);

  const midY = h * 0.54;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(w, midY);
  ctx.stroke();

  const count = DATA_ZONE_LIST.length;
  let peak = 1.0;
  for (const z of DATA_ZONE_LIST) {
    const a = Math.abs(zoneDiffs[z.id] || 0);
    if (a > peak) peak = a;
  }
  const scaleY = (h * 0.4) / peak;
  const step = w / count;
  const barW = Math.max(2, step - 2);

  for (let i = 0; i < count; i++) {
    const z = DATA_ZONE_LIST[i];
    const v = zoneDiffs[z.id] || 0;
    const bh = Math.abs(v) * scaleY;
    ctx.fillStyle = v >= 0 ? '#0a84ff' : '#ff453a';
    if (v >= 0) {
      ctx.fillRect(i * step + 1, midY - bh, barW, bh);
    } else {
      ctx.fillRect(i * step + 1, midY, barW, bh);
    }
  }

  ctx.fillStyle = 'rgba(235, 235, 245, 0.65)';
  ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`32 Data Zones LLR (peak ${peak.toFixed(2)})`, 6, 12);
  ctx.restore();
}

/**
 * Draw rolling time-series sparkline of Pilot SNR (green/blue) and Pilot Amp (amber).
 */
export function drawTelemetrySparkline(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  history: readonly TelemetrySample[]
): void {
  ctx.save();
  ctx.fillStyle = '#0c101b';
  ctx.fillRect(0, 0, w, h);

  // SNR lock threshold guide line (~2.5)
  const maxSnr = 6.0;
  const thrY = h - (2.5 / maxSnr) * (h - 22) - 6;
  ctx.strokeStyle = 'rgba(255, 214, 10, 0.28)';
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(0, thrY);
  ctx.lineTo(w, thrY);
  ctx.stroke();
  ctx.setLineDash([]);

  if (history.length < 2) {
    ctx.fillStyle = 'rgba(235, 235, 245, 0.5)';
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('SNR / Amp 時系列待機中...', 8, h * 0.54);
    ctx.restore();
    return;
  }

  const n = history.length;
  const plotH = h - 22;

  // Slot-fired vertical ticks
  ctx.strokeStyle = 'rgba(48, 209, 88, 0.16)';
  ctx.lineWidth = 1;
  for (let i = 0; i < n; i++) {
    if (history[i].slotFired) {
      const x = (i / (n - 1)) * w;
      ctx.beginPath();
      ctx.moveTo(x, 16);
      ctx.lineTo(x, h - 4);
      ctx.stroke();
    }
  }

  // Pilot Amp curve (scaled 0..0.15)
  ctx.strokeStyle = '#ff9f0a';
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * w;
    const norm = Math.min(1, history[i].amp / 0.15);
    const y = h - 6 - norm * plotH;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  // Pilot SNR curve (scaled 0..6.0)
  ctx.strokeStyle = '#30d158';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * w;
    const norm = Math.min(1, history[i].snr / maxSnr);
    const y = h - 6 - norm * plotH;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  const last = history[n - 1];
  ctx.fillStyle = '#30d158';
  ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`SNR ${last.snr.toFixed(2)}`, 6, 12);
  ctx.fillStyle = '#ff9f0a';
  ctx.fillText(`AMP ${last.amp.toFixed(3)}`, 76, 12);
  ctx.fillStyle = 'rgba(235, 235, 245, 0.55)';
  ctx.fillText(`ROT ${last.locked ? `${last.rotDeg.toFixed(0)}°` : '--'}`, 154, 12);
  ctx.restore();
}
