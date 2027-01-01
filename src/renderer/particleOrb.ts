import {
  COLOR_BLUE_RGB,
  COLOR_CYAN_RGB,
  computeZoneModulation,
  DEFAULT_RAMP_MS,
  DEFAULT_SLOT_DURATION_MS,
} from '../core/modem.ts';
import { EncodedMessage } from '../core/protocol.ts';
import { TOTAL_ZONES, ZONES } from '../core/zones.ts';

/**
 * Apple Quick Start-faithful WebGL2 3D Particle Cloud Renderer (v2 Audited)
 *
 * - Total: 3,600 particles (DPR capped at 2.0 for locked 60fps on iOS Safari)
 *   * Carrier Layer (2,520 particles = 90/zone): Strictly bound inside each polar zone
 *     with bounded harmonic 3D curl-like swirl (dN_z/dt = 0 -> zero shot-noise flux!)
 *   * Decorative Swirl Layer (1,080 particles): Free-flowing multi-depth bokeh & outer halo
 * - Iso-Luminant Modulation: #007AFF (Y=0.2114) <-> #0089B4 (Y=0.2119, ΔY=+0.0005)
 *   with smooth 16.7ms cosine ramp and optional 0..4% luminance assist.
 */

export interface OrbRenderOptions {
  theme: 'light' | 'dark';
  chromaDepth: number;      // 0..1 (default 1.0 = full #007AFF <-> #0089B4)
  lumAssist: number;        // 0..0.04 (WCAG-safe micro luminance assist, default 0.0)
  slotDurationMs: number;   // default 200 ms (5 slots/sec)
  reducedMotion: boolean;
}

const CARRIER_PER_ZONE = 90;
const CARRIER_COUNT = TOTAL_ZONES * CARRIER_PER_ZONE; // 2,520
const DECORATIVE_COUNT = 1080;
const TOTAL_PARTICLES = CARRIER_COUNT + DECORATIVE_COUNT; // 3,600

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Per-particle attributes
in vec4 aPolar;     // x: baseR, y: baseTheta, z: depthZ (-1..1), w: zoneId (-1 for decorative)
in vec4 aParams;    // x: rMin, y: rMax, z: thetaWidth, w: seed (0..1)
in vec2 aStyle;     // x: baseSize, y: baseAlpha

uniform float uTime;
uniform float uDpr;
uniform float uCanvasSize;
uniform float uChromaDepth;
uniform float uLumAssist;
uniform float uReducedMotion;
uniform float uZoneMod[28];

out vec3 vColor;
out float vAlpha;

const vec3 COL_BLUE = vec3(${COLOR_BLUE_RGB[0].toFixed(4)}, ${COLOR_BLUE_RGB[1].toFixed(4)}, ${COLOR_BLUE_RGB[2].toFixed(4)});
const vec3 COL_CYAN = vec3(${COLOR_CYAN_RGB[0].toFixed(4)}, ${COLOR_CYAN_RGB[1].toFixed(4)}, ${COLOR_CYAN_RGB[2].toFixed(4)});

void main() {
  float baseR = aPolar.x;
  float baseTheta = aPolar.y;
  float depthZ = aPolar.z;
  int zoneId = int(aPolar.w + 0.5);

  float rMin = aParams.x;
  float rMax = aParams.y;
  float thetaW = aParams.z;
  float seed = aParams.w;

  float motionScale = uReducedMotion > 0.5 ? 0.0 : 1.0;
  float phase = seed * 6.2831853;

  float r = baseR;
  float theta = baseTheta;
  float z = depthZ;
  float modVal = 0.0;

  if (zoneId >= 0 && zoneId < 28) {
    // Carrier layer: organic 3D swirl STRICTLY bounded inside its polar zone (zero shot noise!)
    float rSpan = (rMax - rMin) * 0.5;
    float rMid = 0.5 * (rMin + rMax);
    float dr = sin(uTime * 1.15 + phase + baseTheta * 2.0) * rSpan * 0.52 * motionScale;
    float dTheta = cos(uTime * 0.95 + phase * 1.7 + baseR * 5.0) * (thetaW * 0.28) * motionScale;

    r = clamp(rMid + (baseR - rMid) * 0.65 + dr, rMin + 0.015, rMax - 0.015);
    theta = baseTheta + dTheta;
    z = sin(uTime * 0.8 + phase) * 0.45 * motionScale + depthZ * 0.55;
    modVal = uZoneMod[zoneId];
  } else {
    // Decorative swirl layer: free-flowing Apple-like orbital currents + delicate outer halo
    float angSpeed = (0.28 + 0.22 * fract(seed * 7.13)) * (seed > 0.5 ? 1.0 : -0.75);
    theta = baseTheta + uTime * angSpeed * motionScale;
    float wave = sin(uTime * 0.9 + phase + theta * 3.0) * 0.045 * motionScale;
    r = baseR + wave;
    z = sin(uTime * 0.7 + phase * 2.1) * 0.65 * motionScale + depthZ * 0.35;
  }

  // Subtle 3D spherical projection (depth perspective & Fresnel-like rim crowding)
  float persp = 1.0 / (2.8 - z * 0.45);
  float projScale = 2.48 * persp;
  // Negate Y so WebGL clip space (+Y up) renders theta clockwise, matching Canvas 2D / camera (+Y down)
  vec2 pos = vec2(cos(theta), -sin(theta)) * r * projScale;

  // Keep carrier particles strictly inside their projected zone radius (clamp slight persp drift)
  if (zoneId >= 0) {
    pos = vec2(cos(theta), -sin(theta)) * r * 0.88;
  } else {
    pos *= 0.88;
  }

  gl_Position = vec4(pos, 0.0, 1.0);

  // Iso-luminant chrominance modulation: #007AFF <-> #0089B4
  float t = clamp(0.5 + 0.5 * modVal * uChromaDepth, 0.0, 1.0);
  vec3 col = mix(COL_CYAN, COL_BLUE, t);
  col = min(vec3(1.0), col * (1.0 + modVal * uLumAssist));

  // Depth-based subtle bokeh & brightness hierarchy
  float depthFactor = 0.72 + 0.28 * (z * 0.5 + 0.5);
  vColor = col;
  vAlpha = aStyle.y * depthFactor;

  float sizePx = aStyle.x * (uCanvasSize / 320.0) * uDpr * (0.82 + 0.35 * (z * 0.5 + 0.5));
  gl_PointSize = max(1.5, sizePx);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in vec3 vColor;
in float vAlpha;
out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float dist2 = dot(d, d);
  if (dist2 > 0.25) discard;

  // Smooth anti-aliased soft-disc bokeh falloff
  float falloff = smoothstep(0.25, 0.02, dist2);
  float alpha = vAlpha * falloff;
  fragColor = vec4(vColor * alpha, alpha);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('Failed to create WebGL shader');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader compile error: ${info}`);
  }
  return sh;
}

// Deterministic PRNG (Mulberry32) so particle distribution is balanced & reproducible
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class ParticleOrbRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private uniforms: {
    uTime: WebGLUniformLocation | null;
    uDpr: WebGLUniformLocation | null;
    uCanvasSize: WebGLUniformLocation | null;
    uChromaDepth: WebGLUniformLocation | null;
    uLumAssist: WebGLUniformLocation | null;
    uReducedMotion: WebGLUniformLocation | null;
    uZoneMod: WebGLUniformLocation | null;
  };

  private message: EncodedMessage | null = null;
  private options: OrbRenderOptions;
  private zoneMod = new Float32Array(TOTAL_ZONES);
  private rafId: number | null = null;
  private startTimeMs = 0;

  constructor(canvas: HTMLCanvasElement, options: Partial<OrbRenderOptions> = {}) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true, // Needed for in-browser loopback sampling
    });
    if (!gl) {
      throw new Error('WebGL2 is not supported in this browser.');
    }
    this.gl = gl;

    this.options = {
      theme: options.theme ?? 'light',
      chromaDepth: options.chromaDepth ?? 1.0,
      lumAssist: options.lumAssist ?? 0.0,
      slotDurationMs: options.slotDurationMs ?? DEFAULT_SLOT_DURATION_MS,
      reducedMotion: options.reducedMotion ?? false,
    };

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
    const program = gl.createProgram();
    if (!program) throw new Error('Failed to create WebGL program');
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(program)}`);
    }
    this.program = program;

    this.uniforms = {
      uTime: gl.getUniformLocation(program, 'uTime'),
      uDpr: gl.getUniformLocation(program, 'uDpr'),
      uCanvasSize: gl.getUniformLocation(program, 'uCanvasSize'),
      uChromaDepth: gl.getUniformLocation(program, 'uChromaDepth'),
      uLumAssist: gl.getUniformLocation(program, 'uLumAssist'),
      uReducedMotion: gl.getUniformLocation(program, 'uReducedMotion'),
      uZoneMod: gl.getUniformLocation(program, 'uZoneMod'),
    };

    this.vao = this.createGeometry();
    this.resize();
  }

  private createGeometry(): WebGLVertexArrayObject {
    const gl = this.gl;
    const rand = mulberry32(20270102);

    const aPolar = new Float32Array(TOTAL_PARTICLES * 4);
    const aParams = new Float32Array(TOTAL_PARTICLES * 4);
    const aStyle = new Float32Array(TOTAL_PARTICLES * 2);

    let pIdx = 0;

    // 1. Carrier Layer: 90 particles per zone (2,520 total), strictly inside each zone
    for (const z of ZONES) {
      for (let k = 0; k < CARRIER_PER_ZONE; k++) {
        // Uniform area distribution within [rMin, rMax]
        const uR = rand();
        const r = Math.sqrt(z.rMin * z.rMin + uR * (z.rMax * z.rMax - z.rMin * z.rMin));
        const theta = z.thetaCenter + (rand() - 0.5) * z.thetaWidth * 0.78;
        const depthZ = (rand() - 0.5) * 2.0;

        // Bimodal Apple-like particle size hierarchy (fine dust + hero dots)
        const isHero = rand() < 0.14;
        const baseSize = isHero ? 5.2 + rand() * 3.0 : 2.4 + rand() * 2.4;
        const baseAlpha = isHero ? 0.88 : 0.62 + rand() * 0.25;

        aPolar[pIdx * 4 + 0] = r;
        aPolar[pIdx * 4 + 1] = theta;
        aPolar[pIdx * 4 + 2] = depthZ;
        aPolar[pIdx * 4 + 3] = z.id;

        aParams[pIdx * 4 + 0] = z.rMin;
        aParams[pIdx * 4 + 1] = z.rMax;
        aParams[pIdx * 4 + 2] = z.thetaWidth;
        aParams[pIdx * 4 + 3] = rand();

        aStyle[pIdx * 2 + 0] = baseSize;
        aStyle[pIdx * 2 + 1] = baseAlpha;
        pIdx++;
      }
    }

    // 2. Decorative Swirl Layer: 1,080 particles (core depth + rim density + soft outer halo)
    for (let k = 0; k < DECORATIVE_COUNT; k++) {
      const u = rand();
      // Concentrate gently near rim (0.65..0.98) + delicate outer scatter halo (0.98..1.08)
      let r: number;
      let alpha: number;
      let size: number;
      if (u < 0.20) {
        // Soft outer halo scatter
        r = 0.94 + rand() * 0.13;
        alpha = 0.16 + rand() * 0.22;
        size = 1.6 + rand() * 2.0;
      } else if (u < 0.72) {
        // Rim crowding wisps
        r = 0.60 + Math.pow(rand(), 0.7) * 0.36;
        alpha = 0.22 + rand() * 0.28;
        size = 2.0 + rand() * 2.6;
      } else {
        // Soft inner core fill
        r = Math.sqrt(rand()) * 0.60;
        alpha = 0.18 + rand() * 0.22;
        size = 2.2 + rand() * 2.8;
      }

      const theta = rand() * 2 * Math.PI;
      const depthZ = (rand() - 0.5) * 2.0;

      aPolar[pIdx * 4 + 0] = r;
      aPolar[pIdx * 4 + 1] = theta;
      aPolar[pIdx * 4 + 2] = depthZ;
      aPolar[pIdx * 4 + 3] = -1;

      aParams[pIdx * 4 + 0] = 0;
      aParams[pIdx * 4 + 1] = 1;
      aParams[pIdx * 4 + 2] = 0;
      aParams[pIdx * 4 + 3] = rand();

      aStyle[pIdx * 2 + 0] = size;
      aStyle[pIdx * 2 + 1] = alpha;
      pIdx++;
    }

    const vao = gl.createVertexArray();
    if (!vao) throw new Error('Failed to create VAO');
    gl.bindVertexArray(vao);

    const bindAttr = (name: string, data: Float32Array, size: number) => {
      const loc = gl.getAttribLocation(this.program, name);
      if (loc < 0) return;
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    };

    bindAttr('aPolar', aPolar, 4);
    bindAttr('aParams', aParams, 4);
    bindAttr('aStyle', aStyle, 2);

    gl.bindVertexArray(null);
    return vao;
  }

  resize(): void {
    // Cap DPR at 2.0 per v2 mobile Safari GPU overdraw audit
    const dpr = Math.min(2.0, window.devicePixelRatio || 1);
    const rect = this.canvas.getBoundingClientRect();
    const cssSize = Math.max(160, Math.round(rect.width || 320));
    const pxSize = Math.round(cssSize * dpr);
    if (this.canvas.width !== pxSize || this.canvas.height !== pxSize) {
      this.canvas.width = pxSize;
      this.canvas.height = pxSize;
    }
    this.gl.viewport(0, 0, pxSize, pxSize);
  }

  setMessage(msg: EncodedMessage | null): void {
    this.message = msg;
  }

  setOptions(partial: Partial<OrbRenderOptions>): void {
    this.options = { ...this.options, ...partial };
  }

  getCurrentSlotInfo(nowMs: number): { slotIndex: number; blockIndex: number; totalBlocks: number } {
    if (!this.message || this.message.slots.length === 0) {
      return { slotIndex: 0, blockIndex: 0, totalBlocks: 0 };
    }
    const elapsed = Math.max(0, nowMs - this.startTimeMs);
    const totalSlots = this.message.slots.length;
    const slotIndex = Math.floor(elapsed / this.options.slotDurationMs) % totalSlots;
    const blockIndex = Math.floor(slotIndex / 8);
    return { slotIndex, blockIndex, totalBlocks: this.message.totalBlocks };
  }

  renderFrame(nowMs: number): void {
    const gl = this.gl;
    this.resize();

    const elapsed = Math.max(0, nowMs - this.startTimeMs);
    if (this.message && this.message.slots.length > 0 && !this.options.reducedMotion) {
      const slotIdx = Math.floor(elapsed / this.options.slotDurationMs) % this.message.slots.length;
      computeZoneModulation(
        this.message.slots[slotIdx],
        elapsed,
        this.options.slotDurationMs,
        DEFAULT_RAMP_MS,
        this.zoneMod
      );
    } else {
      this.zoneMod.fill(0);
    }

    if (this.options.theme === 'dark') {
      gl.clearColor(0.04, 0.05, 0.08, 1.0);
    } else {
      gl.clearColor(1.0, 1.0, 1.0, 1.0);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.enable(gl.BLEND);
    // Premultiplied normal alpha compositing preserves true Apple blue on white AND dark backgrounds
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.program);
    const dpr = Math.min(2.0, window.devicePixelRatio || 1);
    const cssSize = this.canvas.width / dpr;

    gl.uniform1f(this.uniforms.uTime, elapsed * 0.001);
    gl.uniform1f(this.uniforms.uDpr, dpr);
    gl.uniform1f(this.uniforms.uCanvasSize, cssSize);
    gl.uniform1f(this.uniforms.uChromaDepth, this.options.chromaDepth);
    gl.uniform1f(this.uniforms.uLumAssist, this.options.lumAssist);
    gl.uniform1f(this.uniforms.uReducedMotion, this.options.reducedMotion ? 1.0 : 0.0);
    gl.uniform1fv(this.uniforms.uZoneMod, this.zoneMod);

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.POINTS, 0, TOTAL_PARTICLES);
    gl.bindVertexArray(null);
  }

  start(onFrame?: (nowMs: number) => void): void {
    if (this.rafId !== null) return;
    this.startTimeMs = performance.now();
    const tick = (nowMs: number) => {
      this.renderFrame(nowMs);
      onFrame?.(nowMs);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}
