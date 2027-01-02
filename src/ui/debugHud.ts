import { DATA_ZONES, RING_SPECS, ZONES } from '../core/zones.ts';
import { FrameTelemetry, LOCK_SCORE, ROI_SIZE } from '../decoder/cvPipeline.ts';

export interface TelemetrySample {
  tMs: number;
  snr: number;
  amp: number;
  rotDeg: number;
  locked: boolean;
  slotFired: boolean;
  usedGpuCrop: boolean;
  progress: number;
  captureMs?: number;
  workerMs?: number;
  decodeMs?: number;
}

/** LLR shown at full strength. */
const FULL_LLR = 4;

function cellColor(llr: number): string {
  const alpha = 0.15 + 0.85 * Math.min(1, Math.abs(llr) / FULL_LLR);
  return llr >= 0 ? `rgba(10, 132, 255, ${alpha.toFixed(2)})` : `rgba(255, 69, 58, ${alpha.toFixed(2)})`;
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

  // One dot per cell, coloured by the newest slot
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

    if (z.pilotSign !== 0) {
      ctx.strokeStyle = '#ffd60a';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, 2.6 * (w / 128), 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.fillStyle = cellColor(tel.slotLlr[z.dataIndex]);
      ctx.beginPath();
      ctx.arc(px, py, 2.2 * (w / 128), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Pattern 0° direction
  if (tel.pilotLocked) {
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

/** Draw the newest slot as the pattern itself: one wedge per cell, pale = uncertain (e.g. glare). */
export function drawCellMap(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  slotLlr: Float32Array
): void {
  ctx.save();
  ctx.fillStyle = '#0c101b';
  ctx.fillRect(0, 0, w, h);
  const radius = 0.48 * Math.min(w, h);
  ctx.translate(w / 2, h / 2);
  for (const z of ZONES) {
    const { rMin, rMax, sectors } = RING_SPECS[z.ring];
    const half = Math.PI / sectors - 0.02;
    ctx.fillStyle = z.pilotSign !== 0 ? '#ffd60a' : cellColor(slotLlr[z.dataIndex]);
    ctx.beginPath();
    ctx.arc(0, 0, rMax * radius - 0.5, z.thetaCenter - half, z.thetaCenter + half);
    ctx.arc(0, 0, rMin * radius + 0.5, z.thetaCenter + half, z.thetaCenter - half, true);
    ctx.fill();
  }
  ctx.restore();
}

/** Draw the soft values of the newest slot as bipolar bars, one per data cell from centre to rim. */
export function drawCellBars(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  slotLlr: Float32Array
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

  const peak = slotLlr.reduce((m, v) => Math.max(m, Math.abs(v)), 1);
  const step = w / DATA_ZONES;
  slotLlr.forEach((v, i) => {
    const bar = (v / peak) * h * 0.4;
    ctx.fillStyle = v >= 0 ? '#0a84ff' : '#ff453a';
    ctx.fillRect(i * step + 1, Math.min(midY, midY - bar), Math.max(2, step - 2), Math.abs(bar));
  });

  ctx.fillStyle = 'rgba(235, 235, 245, 0.65)';
  ctx.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(`${DATA_ZONES} data cells, LLR (peak ${peak.toFixed(1)})`, 6, 12);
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

  // Pilot lock threshold
  const maxSnr = 10.0;
  const thrY = h - (LOCK_SCORE / maxSnr) * (h - 22) - 6;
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

  // Pilot Amp curve (scaled 0..0.1)
  ctx.strokeStyle = '#ff9f0a';
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * w;
    const norm = Math.min(1, history[i].amp / 0.1);
    const y = h - 6 - norm * plotH;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  // Pilot SNR curve (scaled 0..10)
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
