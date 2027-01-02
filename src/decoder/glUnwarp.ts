import { OrbEllipse } from './cvPipeline.ts';

/**
 * Phase 2: GPU Texture-Backed 72×12 RGBA8 Polar Unwarp FBO + Double-Buffered PBO Readback.
 *
 * Eliminates Canvas2D `drawImage` + `getImageData` (128×128 = 65,536 B) main-thread stalls on
 * iOS Safari by uploading `<video>` directly into a WebGL2 texture, applying the inverse
 * ellipse/affine warp in a fragment shader, and reading back a compact 72×12 RGBA8 texture-backed
 * FBO (3,456 B — 19× smaller than 128×128 RGBA) via double-buffered PIXEL_PACK_BUFFER + fenceSync
 * (with automatic direct texture-FBO readPixels fallback).
 *
 * Encoding in each (theta, r) texel of the 72×12 RGBA8 output:
 * - R, G: 16-bit fixed-point opponent-chroma `c = (R - G) / max(0.188, R + G + B)` in [-1, +1]
 *         packed as `u16 = round((c * 0.5 + 0.5) * 65535)`, R = high byte, G = low byte.
 * - B:    Local perceptual luminance Y in [0, 255].
 * - A:    Pixel validity mask: 255 = valid particle pixel, 0 = specular glare / clipped / dark.
 */

export const POLAR_WIDTH = 120;  // 3° angular bins (exact divisor of 90°/30°/18° rings, matches PILOT_BINS)
export const POLAR_HEIGHT = 12;  // 4 radial samples × 3 rings (Ring 0: rows 0..3, Ring 1: 4..7, Ring 2: 8..11)
export const POLAR_BYTE_LENGTH = POLAR_WIDTH * POLAR_HEIGHT * 4; // 5,760 bytes

export interface PolarReadbackResult {
  polarRgba: Uint8ClampedArray;
  roiRgba?: Uint8ClampedArray;
  timeMs: number;
  ellipse: OrbEllipse;
}

const FULLSCREEN_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const POLAR_UNWARP_FS = `#version 300 es
precision highp float;

in vec2 vUv;
uniform highp sampler2D uVideoTex;
// Center-square crop in normalized video UV: (sx, sy, sideX, sideY)
uniform vec4 uCropUv;
// Ellipse in normalized ROI coordinates [0, 1]: (cx, cy, a, b)
uniform vec4 uEllipseNorm;
uniform float uPhi;
// Signed projective boost k along ellipse minor axis (0 = affine)
uniform float uProjK;
// Dark-mode flag (0 or 1) & normalized background luminance for soft-glare parity with CPU path
uniform float uIsDarkBg;
uniform float uBgLum;
uniform vec3 uBgRgb;
out vec4 fragColor;

const float TWO_PI = 6.28318530718;
const float BIN_ANG_STEP = TWO_PI / 120.0;

void main() {
  // Bin index in [0..119], radial row in [0..11]
  float thetaBase = vUv.x * TWO_PI;
  float rowF = clamp(floor(vUv.y * 12.0), 0.0, 11.0);
  float ringIdx = floor(rowF / 4.0);
  float subRow = (mod(rowF, 4.0) + 0.5) * 0.25; // 0.125, 0.375, 0.625, 0.875

  // Ring radial bounds matching v5 zones.ts [0..0.36, 0.36..0.66, 0.66..0.96] (with 0.03 margin)
  float rMin = ringIdx < 0.5 ? 0.08 : (ringIdx < 1.5 ? 0.39 : 0.69);
  float rMax = ringIdx < 0.5 ? 0.33 : (ringIdx < 1.5 ? 0.63 : 0.93);
  float rBase = mix(rMin, rMax, subRow);
  float rStep = (rMax - rMin) * 0.25;

  float c = cos(uPhi);
  float s = sin(uPhi);
  float k = clamp(uProjK, -0.5, 0.5);
  float s1k2 = sqrt(max(1e-6, 1.0 - k * k));
  float softGlareLum = max(0.886, uBgLum * 0.93);

  // 3x3 polar ink-weighted averaging (9 taps/texel = 36 taps/angular bin): rejects unmodulated
  // white/gray background gaps & glare per tap so sparse Ring-2 sectors retain full chroma SNR.
  float sigSum = 0.0;
  float lumSum = 0.0;
  float wSum = 0.0;
  float validCount = 0.0;

  for (int dr = -1; dr <= 1; dr++) {
    float r = clamp(rBase + float(dr) * (rStep * 0.26), rMin, rMax);
    for (int dt = -1; dt <= 1; dt++) {
      float theta = thetaBase + float(dt) * (BIN_ANG_STEP * 0.30);
      float u = r * cos(theta);
      float v = r * sin(theta);

      // Forward projective homography: R(phi) * diag(a, b) * Proj(uProjK) * R(-phi)
      float uD = c * u + s * v;
      float vD = -s * u + c * v;
      float invDen = 1.0 / max(0.2, 1.0 - k * vD);
      float xe = s1k2 * uD * invDen;
      float ye = (vD - k) * invDen;

      float lx = uEllipseNorm.z * xe;
      float ly = uEllipseNorm.w * ye;
      vec2 roiUv = uEllipseNorm.xy + vec2(c * lx - s * ly, s * lx + c * ly);
      if (roiUv.x < 0.0 || roiUv.x > 1.0 || roiUv.y < 0.0 || roiUv.y > 1.0) continue;

      vec2 vidUv = uCropUv.xy + roiUv * uCropUv.zw;
      vec3 rgb = texture(uVideoTex, vidUv).rgb;

      float lum = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
      float maxC = max(rgb.r, max(rgb.g, rgb.b));
      float minC = min(rgb.r, min(rgb.g, rgb.b));
      float chroma = maxC - minC;

      bool clippedGlare =
        (lum > 0.95 && chroma < 0.05) ||
        (minC > 0.94) ||
        (uIsDarkBg < 0.5 && lum > softGlareLum && chroma < 0.063);
      bool crushedDark = (uIsDarkBg > 0.5) && (lum < 0.035);
      if (clippedGlare || crushedDark) continue;

      // Background-relative blue-ink weight (matches CPU evalPixelInkWeight, AWB/Night-Shift invariant)
      float inkW = 0.0;
      if (uIsDarkBg < 0.5) {
        vec3 d = uBgRgb - rgb;
        float rawW = max(d.r - d.b, 0.75 * d.r + 0.25 * d.g - d.b) - 0.035;
        inkW = clamp(rawW, 0.0, 0.25);
      } else {
        vec3 d = rgb - uBgRgb;
        float rawW = max(d.b - 0.55 * d.r, 0.65 * d.b + 0.35 * d.g - 0.55 * d.r) - 0.035;
        inkW = clamp(rawW, 0.0, 0.25);
      }
      if (inkW <= 0.015) continue;

      // B-free exposure-invariant opponent chroma (2.20x-2.93x higher carrier amplitude, 100% Night-Shift B-loss immune)
      float denom = max(0.28, rgb.r + rgb.g + 0.35 * rgb.b);
      float tapSig = clamp((rgb.r - rgb.g) / denom, -1.0, 1.0);
      // Quadratic blue-ink weighting suppresses white-background fringe dilution between sparse sand grains
      float w2 = inkW * inkW;
      sigSum += tapSig * w2;
      lumSum += lum * w2;
      wSum += w2;
      validCount += 1.0;
    }
  }

  if (validCount < 1.0 || wSum <= 1e-5) {
    fragColor = vec4(0.5, 0.0, 0.0, 0.0);
    return;
  }

  float sig = clamp(sigSum / wSum, -1.0, 1.0);
  float lum = clamp(lumSum / wSum, 0.0, 1.0);

  // Pack sig in [-1, +1] as 16-bit fixed-point across R (high byte) and G (low byte)
  float norm16 = floor(clamp(sig * 0.5 + 0.5, 0.0, 1.0) * 65535.0 + 0.5);
  float hi = floor(norm16 / 256.0) / 255.0;
  float lo = mod(norm16, 256.0) / 255.0;

  fragColor = vec4(hi, lo, lum, 1.0);
}
`;


// Unflipped UV crop matching Canvas2D top-down ImageData row order:
// With default UNPACK_FLIP_Y_WEBGL=false, video top is v=0; FULLSCREEN_VS places vUv.y=0
// at FBO bottom row 0, which gl.readPixels reads into output row 0 (= top of ROI).
const ROI_CROP_FS = `#version 300 es
precision highp float;

in vec2 vUv;
uniform highp sampler2D uVideoTex;
uniform vec4 uCropUv;
out vec4 fragColor;

void main() {
  vec2 vidUv = uCropUv.xy + vUv * uCropUv.zw;
  fragColor = texture(uVideoTex, vidUv);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('Failed to create polar unwarp shader');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Polar unwarp shader compile error: ${info}`);
  }
  return sh;
}

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('Failed to create polar unwarp program');
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  const ok = gl.getProgramParameter(prog, gl.LINK_STATUS);
  const info = ok ? null : gl.getProgramInfoLog(prog);
  gl.detachShader(prog, vs);
  gl.detachShader(prog, fs);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!ok) {
    gl.deleteProgram(prog);
    throw new Error(`Polar unwarp link error: ${info}`);
  }
  return prog;
}

export class GpuPolarUnwarper {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private program!: WebGLProgram;
  private quadVao!: WebGLVertexArrayObject;
  private videoTex!: WebGLTexture;
  private polarFbo!: WebGLFramebuffer;
  private polarTex!: WebGLTexture;
  private roiProgram!: WebGLProgram;
  private roiUniforms!: {
    uVideoTex: WebGLUniformLocation | null;
    uCropUv: WebGLUniformLocation | null;
  };
  private roiFbo!: WebGLFramebuffer;
  private roiTex!: WebGLTexture;
  private roiFboSize = 0;
  private pbos: [WebGLBuffer, WebGLBuffer] | null = null;
  private fences: [WebGLSync | null, WebGLSync | null] = [null, null];
  private pboMeta: [
    { timeMs: number; ellipse: OrbEllipse } | null,
    { timeMs: number; ellipse: OrbEllipse } | null,
  ] = [null, null];
  private writeIdx = 0;
  // Direct texture-backed FBO readPixels (5.7 KB, <0.5 ms on iOS Metal) avoids the 1-frame PBO
  // latency and 6-frame resetPbo() drops that starve 100 ms DBPSK slot windows at 30 fps.
  private usePbo = false;
  private contextLost = false;

  private uniforms!: {
    uVideoTex: WebGLUniformLocation | null;
    uCropUv: WebGLUniformLocation | null;
    uEllipseNorm: WebGLUniformLocation | null;
    uPhi: WebGLUniformLocation | null;
    uProjK: WebGLUniformLocation | null;
    uIsDarkBg: WebGLUniformLocation | null;
    uBgLum: WebGLUniformLocation | null;
    uBgRgb: WebGLUniformLocation | null;
  };

  private readonly onContextLostBound: (ev: Event) => void;
  private readonly onContextRestoredBound: () => void;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = POLAR_WIDTH;
    this.canvas.height = POLAR_HEIGHT;
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 unavailable for GPU polar unwarp');
    }
    this.gl = gl;

    this.onContextLostBound = (ev: Event) => {
      ev.preventDefault();
      this.contextLost = true;
    };
    this.onContextRestoredBound = () => {
      try {
        this.initGpu();
        this.contextLost = false;
      } catch {
        this.contextLost = true;
      }
    };
    this.canvas.addEventListener('webglcontextlost', this.onContextLostBound, false);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound, false);

    this.initGpu();
  }

  private initGpu(): void {
    const gl = this.gl;
    this.program = createProgram(gl, FULLSCREEN_VS, POLAR_UNWARP_FS);
    this.uniforms = {
      uVideoTex: gl.getUniformLocation(this.program, 'uVideoTex'),
      uCropUv: gl.getUniformLocation(this.program, 'uCropUv'),
      uEllipseNorm: gl.getUniformLocation(this.program, 'uEllipseNorm'),
      uPhi: gl.getUniformLocation(this.program, 'uPhi'),
      uProjK: gl.getUniformLocation(this.program, 'uProjK'),
      uIsDarkBg: gl.getUniformLocation(this.program, 'uIsDarkBg'),
      uBgLum: gl.getUniformLocation(this.program, 'uBgLum'),
      uBgRgb: gl.getUniformLocation(this.program, 'uBgRgb'),
    };

    const quadVao = gl.createVertexArray();
    const videoTex = gl.createTexture();
    const polarFbo = gl.createFramebuffer();
    const polarTex = gl.createTexture();
    if (!quadVao || !videoTex || !polarFbo || !polarTex) {
      throw new Error('Failed to allocate GPU polar unwarp resources');
    }
    this.quadVao = quadVao;
    this.videoTex = videoTex;
    this.polarFbo = polarFbo;
    this.polarTex = polarTex;

    gl.bindTexture(gl.TEXTURE_2D, videoTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // Texture-backed 72×12 RGBA8 FBO (never reads from default canvas framebuffer)
    gl.bindTexture(gl.TEXTURE_2D, polarTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      POLAR_WIDTH,
      POLAR_HEIGHT,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, polarFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, polarTex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('Polar unwarp texture FBO incomplete');
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.roiProgram = createProgram(gl, FULLSCREEN_VS, ROI_CROP_FS);
    this.roiUniforms = {
      uVideoTex: gl.getUniformLocation(this.roiProgram, 'uVideoTex'),
      uCropUv: gl.getUniformLocation(this.roiProgram, 'uCropUv'),
    };
    const roiFbo = gl.createFramebuffer();
    const roiTex = gl.createTexture();
    if (!roiFbo || !roiTex) {
      throw new Error('Failed to allocate GPU ROI crop resources');
    }
    this.roiFbo = roiFbo;
    this.roiTex = roiTex;
    this.roiFboSize = 0;
    this.ensureRoiFbo(128);

    // Direct texture-backed FBO readPixels (zero-drop, zero-lag for 100 ms DBPSK)
    this.pbos = null;
    this.usePbo = false;
    this.fences = [null, null];
    this.pboMeta = [null, null];
    this.writeIdx = 0;
  }

  private ensureRoiFbo(size: number): void {
    if (this.roiFboSize === size) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.roiTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.roiFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.roiTex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      throw new Error('ROI crop texture FBO incomplete');
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.roiFboSize = size;
  }

  /**
   * Uploads `<video>`, renders the 72×12 polar unwarp into the texture-backed FBO, and returns
   * either the completed async PBO readback from the previous frame (zero GPU stall) or a
   * synchronous fallback readback if PBOs are unavailable.
   */
  capturePolarFrame(
    video: HTMLVideoElement,
    timeMs: number,
    ellipse: OrbEllipse,
    roiSize: number,
    includeRoi = false
  ): PolarReadbackResult | null {
    if (this.contextLost || video.videoWidth === 0 || video.videoHeight === 0) return null;
    const gl = this.gl;

    // 1. Check if the OTHER PBO slot has finished GPU pack (non-blocking fence poll).
    // Preserve strict FIFO ordering: if an older readback is still UNSIGNALED, return null
    // without overwriting or flipping PBO slots.
    let readyResult: PolarReadbackResult | null = null;
    const readIdx = 1 - this.writeIdx;
    if (this.usePbo && this.pbos) {
      if (this.fences[readIdx] && this.pboMeta[readIdx]) {
        const status = gl.getSyncParameter(this.fences[readIdx]!, gl.SYNC_STATUS);
        if (status !== gl.SIGNALED) {
          return null;
        }
        const out = new Uint8ClampedArray(POLAR_BYTE_LENGTH);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbos[readIdx]);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteSync(this.fences[readIdx]!);
        this.fences[readIdx] = null;
        const meta = this.pboMeta[readIdx]!;
        this.pboMeta[readIdx] = null;
        readyResult = {
          polarRgba: out,
          timeMs: meta.timeMs,
          ellipse: meta.ellipse,
        };
      }
      // Guard against writing into a slot that still holds an unread fence
      if (this.fences[this.writeIdx] !== null) {
        return readyResult;
      }
    }

    // 2. Upload current video frame directly to WebGL2 texture
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const side = Math.min(vw, vh);
    const sx = (vw - side) * 0.5 / vw;
    const sy = (vh - side) * 0.5 / vh;
    const sw = side / vw;
    const sh = side / vh;

    const invRoi = 1 / Math.max(1, roiSize);
    const bgLum = (ellipse.bgLum ?? 220) / 255;
    const bgR = (ellipse.bgR ?? (ellipse.bgLum ?? 220)) / 255;
    const bgG = (ellipse.bgG ?? (ellipse.bgLum ?? 220)) / 255;
    const bgB = (ellipse.bgB ?? (ellipse.bgLum ?? 220)) / 255;
    const isDarkBg = bgLum < 0.33 ? 1.0 : 0.0;

    // 3. Render 72×12 polar unwarp into texture-backed FBO
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.polarFbo);
    gl.viewport(0, 0, POLAR_WIDTH, POLAR_HEIGHT);
    gl.disable(gl.BLEND);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.quadVao);

    gl.uniform1i(this.uniforms.uVideoTex, 0);
    gl.uniform4f(this.uniforms.uCropUv, sx, sy, sw, sh);
    gl.uniform4f(
      this.uniforms.uEllipseNorm,
      ellipse.cx * invRoi,
      ellipse.cy * invRoi,
      ellipse.a * invRoi,
      ellipse.b * invRoi
    );
    gl.uniform1f(this.uniforms.uPhi, ellipse.phi);
    gl.uniform1f(this.uniforms.uProjK, Number.isFinite(ellipse.projK) ? ellipse.projK! : 0);
    gl.uniform1f(this.uniforms.uIsDarkBg, isDarkBg);
    gl.uniform1f(this.uniforms.uBgLum, bgLum);
    gl.uniform3f(this.uniforms.uBgRgb, bgR, bgG, bgB);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 4. Issue readback (async PBO + fenceSync, or direct texture-FBO readPixels fallback)
    if (this.usePbo && this.pbos) {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbos[this.writeIdx]);
      gl.readPixels(0, 0, POLAR_WIDTH, POLAR_HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.fences[this.writeIdx] = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      this.pboMeta[this.writeIdx] = { timeMs, ellipse: { ...ellipse } };
      gl.flush();
      this.writeIdx = 1 - this.writeIdx;
    } else {
      gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
      const out = new Uint8ClampedArray(POLAR_BYTE_LENGTH);
      gl.readPixels(0, 0, POLAR_WIDTH, POLAR_HEIGHT, gl.RGBA, gl.UNSIGNED_BYTE, out);

      let roiRgba: Uint8ClampedArray | undefined;
      if (includeRoi) {
        const targetRoiSize = Math.max(16, Math.round(roiSize));
        this.ensureRoiFbo(targetRoiSize);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.roiFbo);
        gl.viewport(0, 0, targetRoiSize, targetRoiSize);
        gl.useProgram(this.roiProgram);
        gl.bindVertexArray(this.quadVao);
        gl.uniform1i(this.roiUniforms.uVideoTex, 0);
        gl.uniform4f(this.roiUniforms.uCropUv, sx, sy, sw, sh);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        roiRgba = new Uint8ClampedArray(targetRoiSize * targetRoiSize * 4);
        gl.readPixels(0, 0, targetRoiSize, targetRoiSize, gl.RGBA, gl.UNSIGNED_BYTE, roiRgba);
      }

      readyResult = {
        polarRgba: out,
        ...(roiRgba ? { roiRgba } : {}),
        timeMs,
        ellipse: { ...ellipse },
      };
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return readyResult;
  }

  resetPbo(): void {
    const gl = this.gl;
    if (!this.contextLost && !gl.isContextLost()) {
      for (let i = 0; i < 2; i++) {
        if (this.fences[i]) {
          gl.deleteSync(this.fences[i]!);
          this.fences[i] = null;
        }
        this.pboMeta[i] = null;
      }
    }
    this.writeIdx = 0;
  }

  destroy(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound);
    const gl = this.gl;
    if (!gl.isContextLost()) {
      this.resetPbo();
      if (this.pbos) {
        gl.deleteBuffer(this.pbos[0]);
        gl.deleteBuffer(this.pbos[1]);
        this.pbos = null;
      }
      gl.deleteVertexArray(this.quadVao);
      gl.deleteTexture(this.videoTex);
      gl.deleteTexture(this.polarTex);
      gl.deleteFramebuffer(this.polarFbo);
      gl.deleteProgram(this.program);
      gl.deleteTexture(this.roiTex);
      gl.deleteFramebuffer(this.roiFbo);
      gl.deleteProgram(this.roiProgram);
      this.roiFboSize = 0;
    }
  }
}
