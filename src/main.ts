import { DEFAULT_SLOT_DURATION_MS } from './core/modem.ts';
import { encodeMessage } from './core/protocol.ts';
import { FrameTelemetry } from './decoder/cvPipeline.ts';
import { ParticleOrbRenderer } from './renderer/particleOrb.ts';
import { CameraScannerController } from './ui/cameraScanner.ts';

const RING_CIRCUMFERENCE = 2 * Math.PI * 105; // ~659.73

const LINK_ICON_SVG = `<svg viewBox="0 0 16 16" width="15" height="15"><path d="M6.8 9.2a3.2 3.2 0 0 0 4.53 0l2-2a3.2 3.2 0 0 0-4.53-4.53l-1.1 1.1M9.2 6.8a3.2 3.2 0 0 0-4.53 0l-2 2a3.2 3.2 0 0 0 4.53 4.53l1.1-1.1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
const TEXT_ICON_SVG = `<svg viewBox="0 0 16 16" width="15" height="15"><path d="M3 4.5h10M3 8h10M3 11.5h6.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;

// --- Shared State ---
let currentMode: 'emit' | 'scan' = 'emit';
let currentMsgId = 0;
let orbRenderer: ParticleOrbRenderer | null = null;
let lastDecodedText = '';
let resultSheetTimer: number | null = null;
let resultShownForCurrentDecode = false;

// --- Elements ---
const appEl = document.getElementById('app') as HTMLDivElement;
const themeColorMeta = document.getElementById('theme-color-meta') as HTMLMetaElement;
const segButtons = document.querySelectorAll<HTMLButtonElement>('.seg-btn');
const views = document.querySelectorAll<HTMLElement>('.view');

// Emit elements
const emitStage = document.getElementById('emit-stage') as HTMLDivElement;
const orbCanvas = document.getElementById('orb-canvas') as HTMLCanvasElement;
const btnEditPayload = document.getElementById('btn-edit-payload') as HTMLButtonElement;
const payloadIcon = document.getElementById('payload-icon') as HTMLSpanElement;
const payloadPreview = document.getElementById('payload-preview') as HTMLSpanElement;
const editSheet = document.getElementById('edit-sheet') as HTMLDivElement;
const emitTextarea = document.getElementById('emit-text') as HTMLTextAreaElement;
const btnClearInput = document.getElementById('btn-clear-input') as HTMLButtonElement;
const emitError = document.getElementById('emit-error') as HTMLParagraphElement;
const btnDoneEdit = document.getElementById('btn-done-edit') as HTMLButtonElement;

// Scan elements
const viewfinderWrap = document.getElementById('viewfinder-wrap') as HTMLDivElement;
const scanVideo = document.getElementById('scan-video') as HTMLVideoElement;
const scanProgressArc = document.getElementById('scan-progress-arc') as unknown as SVGCircleElement;
const scanHint = document.getElementById('scan-hint') as HTMLParagraphElement;
const btnStartScan = document.getElementById('btn-start-scan') as HTMLButtonElement;
const ctaLabel = document.getElementById('cta-label') as HTMLSpanElement;
const btnResetScan = document.getElementById('btn-reset-scan') as HTMLButtonElement;

// Result sheet elements
const resultSheet = document.getElementById('result-sheet') as HTMLDivElement;
const scanOutput = document.getElementById('scan-output') as HTMLParagraphElement;
const btnOpenUrl = document.getElementById('btn-open-url') as HTMLAnchorElement;
const btnCopyResult = document.getElementById('btn-copy-result') as HTMLButtonElement;
const btnScanAgain = document.getElementById('btn-scan-again') as HTMLButtonElement;

// --- Helpers ---
function isHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value.trim());
}

function formatPayloadPreview(value: string): { text: string; isUrl: boolean } {
  const trimmed = value.trim();
  if (!trimmed) {
    return { text: 'テキストを入力', isUrl: false };
  }
  if (isHttpUrl(trimmed)) {
    return {
      text: trimmed.replace(/^https?:\/\//i, '').replace(/\/$/, ''),
      isUrl: true,
    };
  }
  return { text: trimmed.replace(/\s+/g, ' '), isUrl: false };
}

function openSheet(sheet: HTMLDivElement): void {
  sheet.hidden = false;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      sheet.classList.add('open');
    });
  });
}

function closeSheet(sheet: HTMLDivElement): void {
  if (sheet.hidden) return;
  sheet.classList.remove('open');
  const finish = () => {
    if (!sheet.classList.contains('open')) {
      sheet.hidden = true;
    }
  };
  sheet.addEventListener('transitionend', finish, { once: true });
  window.setTimeout(finish, 450);
}

// --- Mode Switching ---
function switchMode(mode: 'emit' | 'scan'): void {
  if (currentMode === mode) return;
  currentMode = mode;
  appEl.dataset.mode = mode;
  themeColorMeta.content = mode === 'scan' ? '#000000' : '#ffffff';

  segButtons.forEach((btn) => {
    const active = btn.dataset.tab === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });

  views.forEach((v) => {
    v.classList.toggle('active', v.id === `panel-${mode}`);
  });

  if (mode === 'emit') {
    closeSheet(resultSheet);
    if (scanner.isActive()) {
      scanner.stop();
    }
    orbRenderer?.start();
  } else {
    closeSheet(editSheet);
    orbRenderer?.stop();
    if (!scanner.isActive()) {
      void startScanner();
    }
  }
}

segButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab === 'scan' ? 'scan' : 'emit';
    switchMode(target);
  });
});

// --- Emit Logic ---
const urlParams = new URLSearchParams(window.location.search);
if (urlParams.has('text')) {
  emitTextarea.value = urlParams.get('text') || '';
}
const osReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function syncPayloadPill(): void {
  const { text, isUrl } = formatPayloadPreview(emitTextarea.value);
  payloadPreview.textContent = text;
  payloadIcon.innerHTML = isUrl ? LINK_ICON_SVG : TEXT_ICON_SVG;
  btnClearInput.hidden = emitTextarea.value.length === 0;
}

async function updateEncodedMessage(): Promise<void> {
  syncPayloadPill();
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
  emitStage.innerHTML = `<p class="init-error">WebGL2を初期化できませんでした: ${String(err)}</p>`;
}

emitTextarea.addEventListener('input', () => {
  void updateEncodedMessage();
});

emitTextarea.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
    ev.preventDefault();
    closeSheet(editSheet);
  }
});

btnEditPayload.addEventListener('click', () => {
  openSheet(editSheet);
  window.setTimeout(() => {
    emitTextarea.focus();
    const len = emitTextarea.value.length;
    emitTextarea.setSelectionRange(len, len);
  }, 120);
});

btnClearInput.addEventListener('click', () => {
  emitTextarea.value = '';
  void updateEncodedMessage();
  emitTextarea.focus();
});

btnDoneEdit.addEventListener('click', () => {
  closeSheet(editSheet);
});

void updateEncodedMessage();

// --- Scan Logic ---
function showDecodedResult(text: string): void {
  lastDecodedText = text;
  scanOutput.textContent = text;

  const isUrl = isHttpUrl(text);
  if (isUrl) {
    btnOpenUrl.href = text.trim();
    btnOpenUrl.hidden = false;
    btnCopyResult.className = 'ios-btn ios-btn-secondary';
  } else {
    btnOpenUrl.hidden = true;
    btnCopyResult.className = 'ios-btn ios-btn-primary';
  }
  btnCopyResult.textContent = 'コピー';

  openSheet(resultSheet);
}

function resetScanState(): void {
  if (resultSheetTimer !== null) {
    window.clearTimeout(resultSheetTimer);
    resultSheetTimer = null;
  }
  resultShownForCurrentDecode = false;
  lastDecodedText = '';
  scanner.reset();
  viewfinderWrap.classList.remove('locking', 'done');
  scanProgressArc.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
  scanProgressArc.style.stroke = '#0a84ff';
  scanHint.textContent = 'パターンを円の中に合わせてください';
  btnResetScan.hidden = true;
}

function updateScanUi(tel: FrameTelemetry): void {
  const frac =
    tel.assembler.totalBlocks > 0
      ? tel.assembler.receivedCount / tel.assembler.totalBlocks
      : 0;
  scanProgressArc.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - frac));
  scanProgressArc.style.stroke = tel.assembler.complete ? '#30d158' : '#0a84ff';

  if (tel.assembler.complete && tel.assembler.text !== null) {
    viewfinderWrap.classList.remove('locking');
    viewfinderWrap.classList.add('done');
    scanHint.textContent = '読み取りました';
    btnResetScan.hidden = true;

    if (!resultShownForCurrentDecode) {
      resultShownForCurrentDecode = true;
      if (typeof navigator.vibrate === 'function') {
        navigator.vibrate(15);
      }
      const decoded = tel.assembler.text;
      resultSheetTimer = window.setTimeout(() => {
        resultSheetTimer = null;
        if (currentMode === 'scan') {
          showDecodedResult(decoded);
        }
      }, 320);
    }
    return;
  }

  btnResetScan.hidden = tel.assembler.receivedCount === 0;

  if (tel.ellipse.tiltWarning) {
    viewfinderWrap.classList.remove('locking', 'done');
    scanHint.textContent = '画面に正面から近づけてください';
  } else if (tel.pilotLocked) {
    viewfinderWrap.classList.remove('done');
    viewfinderWrap.classList.add('locking');
    scanHint.textContent = 'そのまま動かさないでください…';
  } else if (tel.ellipse.valid) {
    viewfinderWrap.classList.remove('locking', 'done');
    scanHint.textContent = 'そのまま円の中に収めてください';
  } else {
    viewfinderWrap.classList.remove('locking', 'done');
    scanHint.textContent = 'パターンを円の中に合わせてください';
  }
}

const scanner = new CameraScannerController(scanVideo, {
  onTelemetry: (tel) => updateScanUi(tel),
  onStart: () => {
    viewfinderWrap.classList.add('active');
    ctaLabel.textContent = 'カメラを開始';
    scanHint.textContent = 'パターンを円の中に合わせてください';
  },
  onStop: () => {
    viewfinderWrap.classList.remove('active', 'locking', 'done');
    scanProgressArc.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
    btnResetScan.hidden = true;
  },
  onError: () => {
    viewfinderWrap.classList.remove('active', 'locking', 'done');
    ctaLabel.textContent = 'カメラを許可して開始';
    scanHint.textContent = 'カメラへのアクセスが必要です';
  },
});

async function startScanner(): Promise<void> {
  ctaLabel.textContent = '起動中…';
  await scanner.start();
}

btnStartScan.addEventListener('click', () => {
  void startScanner();
});

btnResetScan.addEventListener('click', () => {
  resetScanState();
});

btnScanAgain.addEventListener('click', () => {
  closeSheet(resultSheet);
  resetScanState();
});

btnCopyResult.addEventListener('click', async () => {
  if (!lastDecodedText) return;
  try {
    await navigator.clipboard.writeText(lastDecodedText);
    btnCopyResult.textContent = 'コピーしました';
    window.setTimeout(() => {
      btnCopyResult.textContent = 'コピー';
    }, 1500);
  } catch {
    btnCopyResult.textContent = 'コピーできませんでした';
  }
});

// Sheet dismiss handlers (backdrop, close button, Escape key)
document.querySelectorAll<HTMLElement>('[data-close-sheet]').forEach((el) => {
  el.addEventListener('click', () => {
    const kind = el.dataset.closeSheet;
    if (kind === 'edit') {
      closeSheet(editSheet);
    } else if (kind === 'result') {
      closeSheet(resultSheet);
      resetScanState();
    }
  });
});

window.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (!editSheet.hidden) {
    closeSheet(editSheet);
  } else if (!resultSheet.hidden) {
    closeSheet(resultSheet);
    resetScanState();
  }
});
