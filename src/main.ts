import { DEFAULT_SLOT_DURATION_MS } from './core/modem.ts';
import { encodeMessage } from './core/protocol.ts';
import { FrameTelemetry } from './decoder/cvPipeline.ts';
import { ParticleOrbRenderer } from './renderer/particleOrb.ts';
import { CameraScannerController } from './ui/cameraScanner.ts';

// --- Shared State ---
let currentMsgId = 0;
let orbRenderer: ParticleOrbRenderer | null = null;
let lastDecodedText = '';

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
        orbRenderer.start();
      } else {
        orbRenderer.stop();
      }
    }
    if (target !== 'scan' && scanner.isActive()) {
      scanner.stop();
    }
  });
});

// --- TAB 1: EMIT (Minimal) ---
const emitStage = document.getElementById('emit-stage') as HTMLDivElement;
const orbCanvas = document.getElementById('orb-canvas') as HTMLCanvasElement;
const emitTextarea = document.getElementById('emit-text') as HTMLTextAreaElement;
const emitError = document.getElementById('emit-error') as HTMLParagraphElement;

const urlParams = new URLSearchParams(window.location.search);
if (urlParams.has('text')) {
  emitTextarea.value = urlParams.get('text') || '';
}
const osReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

async function updateEncodedMessage(): Promise<void> {
  const text = emitTextarea.value;
  currentMsgId = (currentMsgId + 1) & 0x03;
  try {
    const encoded = await encodeMessage(text, currentMsgId, true);
    orbRenderer?.setMessage(encoded);
    emitError.hidden = true;
    emitError.textContent = '';
  } catch (err) {
    emitError.hidden = false;
    emitError.textContent = err instanceof Error ? err.message : 'エンコードに失敗しました';
  }
}

try {
  orbRenderer = new ParticleOrbRenderer(orbCanvas, {
    theme: 'light',
    chromaDepth: 1.0,
    lumAssist: 0.0,
    slotDurationMs: DEFAULT_SLOT_DURATION_MS,
    reducedMotion: osReduced,
  });
  orbRenderer.start();
} catch (err) {
  emitStage.innerHTML = `<p style="color:#ff3b30">WebGL2の初期化に失敗しました: ${String(err)}</p>`;
}

emitTextarea.addEventListener('input', () => {
  void updateEncodedMessage();
});

void updateEncodedMessage();

// --- TAB 2: SCAN (Minimal) ---
const viewfinderWrap = document.getElementById('viewfinder-wrap') as HTMLDivElement;
const scanVideo = document.getElementById('scan-video') as HTMLVideoElement;
const scanProgressArc = document.getElementById('scan-progress-arc') as unknown as SVGCircleElement;
const scanHint = document.getElementById('scan-hint') as HTMLParagraphElement;

const btnStartScan = document.getElementById('btn-start-scan') as HTMLButtonElement;
const btnStopScan = document.getElementById('btn-stop-scan') as HTMLButtonElement;
const btnResetScan = document.getElementById('btn-reset-scan') as HTMLButtonElement;

const scanStatusBadge = document.getElementById('scan-status-badge') as HTMLSpanElement;
const scanOutput = document.getElementById('scan-output') as HTMLPreElement;
const btnCopyResult = document.getElementById('btn-copy-result') as HTMLButtonElement;
const btnOpenUrl = document.getElementById('btn-open-url') as HTMLAnchorElement;

function updateScanUi(tel: FrameTelemetry): void {
  // Progress arc (circumference = 2 * PI * 102 ≈ 641)
  const frac =
    tel.assembler.totalBlocks > 0
      ? tel.assembler.receivedCount / tel.assembler.totalBlocks
      : 0;
  scanProgressArc.style.strokeDashoffset = String(641 * (1 - frac));
  scanProgressArc.style.stroke = tel.assembler.complete ? '#34c759' : '#0a84ff';

  if (tel.assembler.complete && tel.assembler.text !== null) {
    lastDecodedText = tel.assembler.text;
    viewfinderWrap.classList.remove('locking');
    viewfinderWrap.classList.add('done');
    scanStatusBadge.textContent = '完了';
    scanStatusBadge.className = 'status-badge done';
    scanHint.textContent = '読み取りが完了しました';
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
    scanStatusBadge.textContent = '調整中';
    scanStatusBadge.className = 'status-badge';
    scanHint.textContent = '画面に対してもう少し正面に近づけてください';
  } else if (tel.pilotLocked) {
    viewfinderWrap.classList.remove('done');
    viewfinderWrap.classList.add('locking');
    scanStatusBadge.textContent = '読み取り中';
    scanStatusBadge.className = 'status-badge locked';
    scanHint.textContent = 'そのまま動かさずにお待ちください…';
  } else if (tel.ellipse.valid) {
    viewfinderWrap.classList.remove('locking', 'done');
    scanStatusBadge.textContent = '検出中';
    scanStatusBadge.className = 'status-badge';
    scanHint.textContent = 'そのまま円の中に収めてください';
  } else {
    viewfinderWrap.classList.remove('locking', 'done');
    scanStatusBadge.textContent = 'スキャン中';
    scanStatusBadge.className = 'status-badge';
    scanHint.textContent = 'パターンを円の中に合わせてください（距離 20〜30cm）';
  }
}

const scanner = new CameraScannerController(scanVideo, {
  onTelemetry: (tel) => updateScanUi(tel),
  onStart: () => {
    btnStartScan.disabled = true;
    btnStopScan.disabled = false;
    scanStatusBadge.textContent = 'スキャン中';
    scanStatusBadge.className = 'status-badge';
  },
  onStop: () => {
    btnStartScan.disabled = false;
    btnStopScan.disabled = true;
    viewfinderWrap.classList.remove('locking', 'done');
    scanStatusBadge.textContent = '停止';
    scanStatusBadge.className = 'status-badge';
  },
  onError: (err) => {
    scanHint.textContent = `カメラを起動できませんでした（HTTPS環境が必要です）: ${String(err)}`;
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
  viewfinderWrap.classList.remove('locking', 'done');
  scanProgressArc.style.strokeDashoffset = '641';
  scanProgressArc.style.stroke = '#0a84ff';
  scanHint.textContent = 'パターンを円の中に合わせてください（距離 20〜30cm）';
  scanOutput.textContent = 'ここに読み取ったテキストが表示されます';
  btnCopyResult.disabled = true;
  btnOpenUrl.classList.add('disabled');
  scanStatusBadge.textContent = scanner.isActive() ? 'スキャン中' : '待機中';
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
