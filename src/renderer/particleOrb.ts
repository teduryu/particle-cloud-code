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
 * Apple Quick Start-Faithful Ultra-Fine WebGL2 3D Particle Cloud Renderer
 *
 * Visual fidelity matches Apple's official Quick Start particle orb:
 * - ~24,000 ultra-fine crystalline micro-particles (0.9..2.6 CSS px), NOT chunky dots.
 * - Area-proportional uniform density across contiguous polar zones (0.00..0.96):
 *   ZERO visible concentric rings, ZERO hollow center, ZERO geometric borders.
 * - Pure monochrome luminous Apple Sky-Blue (#4A9CFF <-> #92D2FF) with micro-crystalline
 *   ice-blue / faint periwinkle glints and a delicate powdery outer mist halo (0.90..1.24).
 * - Carrier particles stay strictly bounded inside their polar zones (zero shot-noise flux),
 *   using Canvas 2D-aligned (+Y down / clockwise theta) projection.
 */

export interface OrbRenderOptions {
  theme: 'light' | 'dark';
  chromaDepth: number;      // 0..1 (default 1.0)
  lumAssist: number;        // 0..0.04
  slotDurationMs: number;   // default 200 ms (5 slots/sec)
  reducedMotion: boolean;
}

const TARGET_CARRIER_COUNT = 16000;
const DECORATIVE_COUNT = 8000;

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Per-particle attributes
in vec4 aPolar;     // x: baseR, y: baseTheta, z: depthZ (-1..1), w: zoneId (-1 for decorative)
in vec4 aParams;    // x: rMin, y: rMax, z: thetaWidth, w: seed (0..1)
in vec3 aStyle;     // x: baseSize, y: baseAlpha, z: shimmerTint (-1..1)

uniform float uTime;
uniform float uDpr;
uniform float uCanvasSize;
uniform float uChromaDepth;
uniform float uLumAssist;
uniform float uReducedMotion;
uniform float uZoneMod[28];

out vec3 vColor;
out float vAlpha;

const vec3 COL_BLUE_HIGH = vec3(${COLOR_BLUE_RGB[0].toFixed(4)}, ${COLOR_BLUE_RGB[1].toFixed(4)}, ${COLOR_BLUE_RGB[2].toFixed(4)});
const vec3 COL_BLUE_LOW  = vec3(${COLOR_CYAN_RGB[0].toFixed(4)}, ${COLOR_CYAN_RGB[1].toFixed(4)}, ${COLOR_CYAN_RGB[2].toFixed(4)});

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
  float phase2 = fract(seed * 13.37) * 6.2831853;

  float r = baseR;
  float theta = baseTheta;
  float z = depthZ;
  float modVal = 0.0;

  if (zoneId >= 0 && zoneId < 28) {
    // Carrier micro-particles: organic fine-grained 3D shimmer strictly bounded inside zone
    float rSpan = (rMax - rMin) * 0.5;
    float rMid = 0.5 * (rMin + rMax);
    float dr = sin(uTime * 1.15 + phase + baseTheta * 2.0) * rSpan * 0.32 * motionScale;
    float dTheta = cos(uTime * 0.95 + phase2 + baseR * 6.0) * (thetaW * 0.24) * motionScale;

    r = clamp(rMid + (baseR - rMid) * 0.86 + dr, rMin + 0.004, rMax - 0.004);
    theta = baseTheta + dTheta;
    z = sin(uTime * 0.85 + phase) * 0.45 * motionScale + depthZ * 0.55;
    modVal = uZoneMod[zoneId];
  } else {
    // Decorative mist & outer halo: gentle Apple-style spherical drift
    float angSpeed = (0.18 + 0.16 * fract(seed * 7.13)) * (seed > 0.5 ? 1.0 : -0.78);
    theta = baseTheta + uTime * angSpeed * motionScale;
    float wave = sin(uTime * 0.85 + phase + theta * 3.0) * 0.032 * motionScale;
    r = max(0.0, baseR + wave);
    z = sin(uTime * 0.72 + phase2) * 0.65 * motionScale + depthZ * 0.35;
  }

  // Negate Y so WebGL clip space (+Y up) renders theta clockwise, matching Canvas 2D / camera (+Y down)
  float persp = 1.0 / (2.9 - z * 0.42);
  float projScale = 2.60 * persp;
  vec2 pos = vec2(cos(theta), -sin(theta)) * r * projScale;

  if (zoneId >= 0) {
    // Strictly lock carrier radial mapping to canonical disk (0.78 scale leaves room for misty halo)
    pos = vec2(cos(theta), -sin(theta)) * r * 0.78;
  } else {
    pos *= 0.78;
  }

  gl_Position = vec4(pos, 0.0, 1.0);

  // Pure monochrome Apple Sky-Blue modulation (#4A9CFF <-> #92D2FF)
  float t = clamp(0.5 + 0.5 * modVal * uChromaDepth, 0.0, 1.0);
  vec3 col = mix(COL_BLUE_LOW, COL_BLUE_HIGH, t);

  // Subtle crystalline ice-blue / periwinkle micro-glint per particle (zero green/teal shift)
  float glint = aStyle.z;
  col.r = clamp(col.r + glint * 0.075, 0.0, 1.0);
  col.g = clamp(col.g + glint * 0.035, 0.0, 1.0);
  col.b = clamp(col.b + abs(glint) * 0.04, 0.0, 1.0);
  col = min(vec3(1.0), col * (1.0 + modVal * uLumAssist));

  // Gentle depth & modulation-coupled micro-alpha (reinforces monochrome blue-excess signal)
  float depthFactor = 0.76 + 0.24 * (z * 0.5 + 0.5);
  float alphaMod = zoneId >= 0 ? (1.0 + 0.14 * modVal * uChromaDepth) : 1.0;
  vColor = col;
  vAlpha = clamp(aStyle.y * depthFactor * alphaMod, 0.04, 0.96);

  float sizePx = aStyle.x * (uCanvasSize / 320.0) * uDpr * (0.85 + 0.30 * (z * 0.5 + 0.5));
  gl_PointSize = max(1.1, sizePx);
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

  // Crisp crystalline sand grain falloff (Apple Quick Start micro-speckle aesthetic)
  float falloff = smoothstep(0.25, 0.05, dist2);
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
  private totalParticles = 0;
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
      preserveDrawingBuffer: true,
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

    // Compute exact area-proportional particle counts per zone so density is 100% uniform (zero rings!)
    const zoneAreas = ZONES.map((z) => 0.5 * (z.rMax * z.rMax - z.rMin * z.rMin) * z.thetaWidth);
    const totalArea = zoneAreas.reduce((a, b) => a + b, 0);
    const zoneCounts = zoneAreas.map((area) => Math.max(120, Math.round((area / totalArea) * TARGET_CARRIER_COUNT)));
    const carrierTotal = zoneCounts.reduce((a, b) => a + b, 0);
    this.totalParticles = carrierTotal + DECORATIVE_COUNT;

    const aPolar = new Float32Array(this.totalParticles * 4);
    const aParams = new Float32Array(this.totalParticles * 4);
    const aStyle = new Float32Array(this.totalParticles * 3);

    let pIdx = 0;

    // 1. Carrier Layer (~16,000 ultra-fine crystalline micro-particles, uniform density)
    for (let zi = 0; zi < ZONES.length; zi++) {
      const z = ZONES[zi];
      const count = zoneCounts[zi];
      for (let k = 0; k < count; k++) {
        const uR = rand();
        const r = Math.sqrt(z.rMin * z.rMin + uR * (z.rMax * z.rMax - z.rMin * z.rMin));
        const theta = z.thetaCenter + (rand() - 0.5) * z.thetaWidth * 0.94;
        const depthZ = (rand() - 0.5) * 2.0;

        // Ultra-fine Apple sand grain sizing: mostly 1.0..2.1px with 10% subtle 2.2..2.8px glints
        const isGlint = rand() < 0.10;
        const baseSize = isGlint ? 2.1 + rand() * 0.7 : 0.95 + rand() * 1.15;
        // Gentle radial softness near the very outer rim (0.84..0.96)
        const rimFade = r > 0.84 ? 1.0 - 0.25 * ((r - 0.84) / 0.12) : 1.0;
        const baseAlpha = (isGlint ? 0.82 : 0.42 + rand() * 0.36) * rimFade;
        const shimmerTint = (rand() - 0.5) * 2.0;

        aPolar[pIdx * 4 + 0] = r;
        aPolar[pIdx * 4 + 1] = theta;
        aPolar[pIdx * 4 + 2] = depthZ;
        aPolar[pIdx * 4 + 3] = z.id;

        aParams[pIdx * 4 + 0] = z.rMin;
        aParams[pIdx * 4 + 1] = z.rMax;
        aParams[pIdx * 4 + 2] = z.thetaWidth;
        aParams[pIdx * 4 + 3] = rand();

        aStyle[pIdx * 3 + 0] = baseSize;
        aStyle[pIdx * 3 + 1] = baseAlpha;
        aStyle[pIdx * 3 + 2] = shimmerTint;
        pIdx++;
      }
    }

    // 2. Decorative Mist & Powdery Outer Halo Layer (8,000 ultra-fine grains)
    for (let k = 0; k < DECORATIVE_COUNT; k++) {
      const u = rand();
      let r: number;
      let alpha: number;
      let size: number;
      let tint: number;

      if (u < 0.48) {
        // Feathered powdery outer mist halo (0.88..1.26) with smooth quadratic density falloff
        const t = Math.pow(rand(), 1.55);
        r = 0.88 + t * 0.38;
        alpha = (1.0 - t * 0.82) * (0.22 + rand() * 0.35);
        size = 0.85 + rand() * 1.15;
        tint = (rand() - 0.4) * 1.6;
      } else {
        // Luminous interior micro-sparkle & seamless depth dust (0.00..0.94)
        r = Math.sqrt(rand()) * 0.94;
        const isSparkle = rand() < 0.18;
        alpha = isSparkle ? 0.38 + rand() * 0.28 : 0.14 + rand() * 0.22;
        size = isSparkle ? 1.4 + rand() * 0.9 : 0.9 + rand() * 1.0;
        tint = isSparkle ? 0.8 + rand() * 0.4 : (rand() - 0.5) * 1.8;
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

      aStyle[pIdx * 3 + 0] = size;
      aStyle[pIdx * 3 + 1] = alpha;
      aStyle[pIdx * 3 + 2] = tint;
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
    bindAttr('aStyle', aStyle, 3);

    gl.bindVertexArray(null);
    return vao;
  }

  resize(): void {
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

  renderAt(timeMs: number): void {
    const gl = this.gl;
    if (this.message && this.message.slots.length > 0) {
      const slotMs = this.options.slotDurationMs;
      const slotIdx = Math.floor(timeMs / slotMs) % this.message.slots.length;
      computeZoneModulation(
        this.message.slots[slotIdx],
        timeMs,
        slotMs,
        DEFAULT_RAMP_MS,
        this.zoneMod
      );
    } else {
      this.zoneMod.fill(0);
    }

    if (this.options.theme === 'dark') {
      gl.clearColor(0.04, 0.055, 0.09, 1.0);
    } else {
      gl.clearColor(1.0, 1.0, 1.0, 1.0);
    }
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    const dpr = Math.min(2.0, window.devicePixelRatio || 1);
    const cssSize = this.canvas.width / dpr;

    gl.uniform1f(this.uniforms.uTime, (timeMs - this.startTimeMs) * 0.001);
    gl.uniform1f(this.uniforms.uDpr, dpr);
    gl.uniform1f(this.uniforms.uCanvasSize, cssSize);
    gl.uniform1f(this.uniforms.uChromaDepth, this.options.chromaDepth);
    gl.uniform1f(this.uniforms.uLumAssist, this.options.lumAssist);
    gl.uniform1f(this.uniforms.uReducedMotion, this.options.reducedMotion ? 1.0 : 0.0);
    gl.uniform1fv(this.uniforms.uZoneMod, this.zoneMod);

    gl.drawArrays(gl.POINTS, 0, this.totalParticles);
    gl.bindVertexArray(null);
  }

  getCurrentSlotInfo(timeMs: number): {
    slotIndex: number;
    blockIndex: number;
    totalBlocks: number;
  } {
    if (!this.message || this.message.slots.length === 0) {
      return { slotIndex: 0, blockIndex: 0, totalBlocks: 0 };
    }
    const slotIndex = Math.floor(timeMs / this.options.slotDurationMs) % this.message.slots.length;
    const blockIndex = Math.floor(slotIndex / 8);
    return {
      slotIndex,
      blockIndex,
      totalBlocks: this.message.totalBlocks,
    };
  }

  start(onFrame?: (nowMs: number) => void): void {
    if (this.rafId !== null) return;
    this.startTimeMs = performance.now();
    const tick = (now: number) => {
      this.resize();
      this.renderAt(now);
      if (onFrame) onFrame(now);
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
