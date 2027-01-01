import {
  COLOR_BLUE_RGB,
  COLOR_CYAN_RGB,
  computeZoneModulation,
  DEFAULT_RAMP_MS,
  DEFAULT_SLOT_DURATION_MS,
} from '../core/modem.ts';
import { EncodedMessage } from '../core/protocol.ts';
import { TOTAL_ZONES } from '../core/zones.ts';

/**
 * Apple Quick Start-Authentic 3D Fluid Filament & Crystalline Sand Renderer (v4)
 *
 * Modeled directly from official Apple Quick Start / VisualPairing reference imagery:
 * - 32,000 ultra-fine crystalline micro-particles (0.75..2.2 CSS px) — fine powdery blue sand.
 * - Two harmoniously blended organic fluid populations (BOTH evaluate the C1-smooth
 *   position-based optical modulation field M(u, v, t) so every particle contributes to SNR):
 *   1) Volumetric Mist & Powdery Outer Halo (21,000 grains): soft isotropic 3D sphere
 *      with subtle spherical shell depth and delicate wispy outer dust (r = 0.88..1.28).
 *   2) Organic Fluid Filaments (11,000 grains = 275 3D streams × 40 trailing grains):
 *      particles sharing a 3D curl-noise streamline with staggered time offsets form
 *      silky, curving watercolor-smoke ribbons drifting effortlessly across the sphere
 *      (zero circular spinning, zero propeller regularity, zero jerks!).
 * - Pure iso-luminant Apple Sky-Blue carrier (#7EAEFF <-> #3ABAF9, ΔY = 0.0002) accented
 *   with crisp ice-white crystalline micro-glints & subtle sapphire filament depth.
 * - Light mode: pure #FFFFFF Apple setup sheet. Dark mode: pure #000000 OLED black.
 */

export interface OrbRenderOptions {
  theme: 'light' | 'dark';
  chromaDepth: number;      // 0..1 (default 1.0)
  lumAssist: number;        // 0..0.04 (default 0.0)
  slotDurationMs: number;   // default 250 ms (4 slots/sec)
  reducedMotion: boolean;
}

const MIST_PARTICLES = 21000;
const FILAMENT_STREAMS = 275;
const PARTICLES_PER_STREAM = 40;
const FILAMENT_PARTICLES = FILAMENT_STREAMS * PARTICLES_PER_STREAM; // 11,000
const TOTAL_PARTICLES = MIST_PARTICLES + FILAMENT_PARTICLES;        // 32,000

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Per-particle attributes (NO zoneId binding — 100% free 3D fluid motion!)
in vec3 aHomePos;   // 3D base coordinate inside/around unit sphere
in vec4 aLife;      // x: phaseOffset (0..1), y: cycleSec (6.5..11.0), z: flowScale, w: streamLagSec
in vec4 aStyle;     // x: baseSize (0.75..2.2), y: baseAlpha, z: shimmerTint (-1..1), w: isFilament (0 or 1)

uniform float uTime;
uniform float uDpr;
uniform float uCanvasSize;
uniform float uChromaDepth;
uniform float uLumAssist;
uniform float uReducedMotion;
uniform float uIsDark;
uniform float uZoneMod[28];

out vec3 vColor;
out float vAlpha;

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;
const vec3 COL_BLUE_1 = vec3(${COLOR_BLUE_RGB[0].toFixed(4)}, ${COLOR_BLUE_RGB[1].toFixed(4)}, ${COLOR_BLUE_RGB[2].toFixed(4)});
const vec3 COL_BLUE_2 = vec3(${COLOR_CYAN_RGB[0].toFixed(4)}, ${COLOR_CYAN_RGB[1].toFixed(4)}, ${COLOR_CYAN_RGB[2].toFixed(4)});

// Smooth, non-periodic, incommensurate 3D fluid curl velocity field (ZERO circular symmetry!)
vec3 fluidVelocity(vec3 p, float t) {
  vec3 q1 = p * 2.17 + vec3(t * 0.14, -t * 0.11, t * 0.09);
  vec3 q2 = p.yzx * 3.53 + vec3(-t * 0.12, t * 0.16, -t * 0.08);

  vec3 v1 = vec3(
    sin(q1.y * 1.07 + 0.4) * cos(q1.z * 0.93 - 0.8) - cos(q1.z * 1.13) * sin(q1.x * 0.89),
    sin(q1.z * 1.03 - 1.1) * cos(q1.x * 0.97 + 0.5) - cos(q1.x * 1.19) * sin(q1.y * 0.91),
    sin(q1.x * 0.95 + 1.7) * cos(q1.y * 1.09 - 0.3) - cos(q1.y * 1.11) * sin(q1.z * 0.96)
  );
  vec3 v2 = vec3(
    cos(q2.y + 1.3) * sin(q2.z - 0.7),
    cos(q2.z + 2.1) * sin(q2.x + 0.5),
    cos(q2.x - 1.7) * sin(q2.y + 1.1)
  );

  // Gently wandering global 3D oceanic drift (slowly shifting axis, never a fixed spin!)
  vec3 axis = normalize(vec3(
    0.31 + 0.22 * sin(t * 0.055),
    0.79 + 0.15 * cos(t * 0.041),
    0.52 + 0.19 * sin(t * 0.049 + 1.4)
  ));
  vec3 current = cross(axis, p) * 0.14;

  return (v1 * 0.125 + v2 * 0.056 + current) * 0.44;
}

// Smooth bilinearly blended lookup on a single ring (zero sharp sector edges!)
float sampleRingSmooth(int ringOffset, int sectorCount, float theta) {
  float fCount = float(sectorCount);
  float stepAng = TWO_PI / fCount;
  float sCont = mod(theta, TWO_PI) / stepAng;
  int s0 = int(floor(sCont)) % sectorCount;
  int s1 = (s0 + 1) % sectorCount;
  float frac = fract(sCont);
  float w = smoothstep(0.28, 0.72, frac);
  float m0 = uZoneMod[ringOffset + s0];
  float m1 = uZoneMod[ringOffset + s1];
  return mix(m0, m1, w);
}

// Continuous C1-smooth spatial modulation field M(u, v) over canonical disk (r <= 1.0)
float sampleModField(vec2 uv) {
  float r = length(uv);
  if (r > 1.04) return 0.0;
  float theta = atan(uv.y, uv.x);
  if (theta < 0.0) theta += TWO_PI;

  float m0 = sampleRingSmooth(0, 4, theta);
  float m1 = sampleRingSmooth(4, 12, theta);
  float m2 = sampleRingSmooth(16, 12, theta);

  float b01 = smoothstep(0.34, 0.42, r);
  float b12 = smoothstep(0.64, 0.72, r);
  float m = mix(mix(m0, m1, b01), m2, b12);

  float coreFade = smoothstep(0.02, 0.08, r);
  float outerFade = 1.0 - smoothstep(0.92, 1.02, r);
  return m * coreFade * outerFade;
}

void main() {
  float motionScale = uReducedMotion > 0.5 ? 0.0 : 1.0;

  float phaseOffset = aLife.x;
  float cycleSec = aLife.y;
  float flowMul = aLife.z;
  float streamLag = aLife.w;

  // Filaments share a stream clock with tiny per-particle lag so they form silky curving ribbons!
  float effTime = max(0.0, uTime - streamLag * 0.45);
  float age = fract(effTime / cycleSec + phaseOffset);
  float lifeAlpha = motionScale > 0.5 ? sin(age * PI) : 1.0;
  float dt = ((age - 0.5) * cycleSec - streamLag * 0.55) * motionScale * flowMul;

  // 2-step RK2 midpoint advection along 3D fluid curl field
  vec3 p = aHomePos;
  if (motionScale > 0.5) {
    float h = dt * 0.5;
    vec3 k1 = fluidVelocity(p, uTime);
    vec3 k2 = fluidVelocity(p + k1 * (h * 0.5), uTime);
    p += k2 * h;
    vec3 k3 = fluidVelocity(p, uTime);
    vec3 k4 = fluidVelocity(p + k3 * (h * 0.5), uTime);
    p += k4 * h;

    // Soft spherical containment keeps the silhouette organically round without hard clipping
    float r3 = length(p);
    float r0 = length(aHomePos);
    if (r3 > 0.001) {
      float targetR = mix(r3, r0, 0.48);
      p *= (targetR / r3);
    }
  }

  // Subtle 3D spherical perspective projection (calibrated to fitOrbEllipse scale=2.02)
  float persp = 1.0 / (3.2 - p.z * 0.42);
  vec2 canonicalUv = p.xy * (3.40 * persp);

  // Negate Y so WebGL clip space (+Y up) matches Canvas 2D / camera (+Y down, clockwise theta)
  vec2 clipPos = vec2(canonicalUv.x, -canonicalUv.y) * 0.70;
  gl_Position = vec4(clipPos, 0.0, 1.0);

  // Evaluate C1-smooth spatial modulation field at the particle's CURRENT 2D position
  float modVal = sampleModField(canonicalUv);

  // Pure iso-luminant Apple Sky-Blue carrier (#7EAEFF <-> #3ABAF9, ΔY = 0.0002)
  float t = clamp(0.5 + 0.5 * modVal * uChromaDepth, 0.0, 1.0);
  vec3 col = mix(COL_BLUE_2, COL_BLUE_1, t);

  // Apple Quick Start crystalline micro-shimmer:
  // subtle ice-white glints on front-facing particles + delicate sky-blue filament richness
  float glint = aStyle.z;
  float isFil = aStyle.w;
  float frontness = clamp(p.z * 0.5 + 0.5, 0.0, 1.0);

  if (glint > 0.62) {
    // Crisp crystalline ice-white / pale-sky sparkle (matches official Apple close-up texture)
    float sp = (glint - 0.62) / 0.38;
    vec3 iceHighlight = uIsDark > 0.5 ? vec3(0.75, 0.92, 1.0) : vec3(0.82, 0.93, 1.0);
    col = mix(col, iceHighlight, sp * (uIsDark > 0.5 ? 0.55 : 0.38));
  } else if (isFil > 0.5) {
    // Subtle luminous Apple blue depth inside silky fluid ribbons (keeps hue pure sky-blue)
    vec3 deepSky = vec3(0.28, 0.66, 1.0);
    col = mix(col, deepSky, 0.16 * (1.0 - frontness * 0.4));
  } else {
    col.r = clamp(col.r + glint * 0.045, 0.0, 1.0);
    col.g = clamp(col.g + glint * 0.035, 0.0, 1.0);
    col.b = clamp(col.b + abs(glint) * 0.03, 0.0, 1.0);
  }
  col = min(vec3(1.0), col * (1.0 + modVal * uLumAssist));

  // Depth hierarchy & silky lifetime envelope (ZERO modulation alpha pulsing!)
  float depthFactor = 0.64 + 0.36 * frontness;
  vColor = col;
  vAlpha = clamp(aStyle.y * depthFactor * lifeAlpha, 0.0, 0.92);

  float sizePx = aStyle.x * (uCanvasSize / 320.0) * uDpr * (0.80 + 0.36 * frontness);
  gl_PointSize = max(1.0, sizePx);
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

  // Fine powdery crystalline grain falloff
  float falloff = smoothstep(0.25, 0.04, dist2);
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
  private uniforms: {
    uTime: WebGLUniformLocation | null;
    uDpr: WebGLUniformLocation | null;
    uCanvasSize: WebGLUniformLocation | null;
    uChromaDepth: WebGLUniformLocation | null;
    uLumAssist: WebGLUniformLocation | null;
    uReducedMotion: WebGLUniformLocation | null;
    uIsDark: WebGLUniformLocation | null;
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
      uIsDark: gl.getUniformLocation(program, 'uIsDark'),
      uZoneMod: gl.getUniformLocation(program, 'uZoneMod'),
    };

    this.vao = this.createGeometry();
    this.resize();
  }

  private createGeometry(): WebGLVertexArrayObject {
    const gl = this.gl;
    const rand = mulberry32(20270102);

    const aHomePos = new Float32Array(TOTAL_PARTICLES * 3);
    const aLife = new Float32Array(TOTAL_PARTICLES * 4);
    const aStyle = new Float32Array(TOTAL_PARTICLES * 4);

    let pIdx = 0;

    // 1. Volumetric Silky Mist & Powdery Outer Halo (21,000 ultra-fine crystalline grains)
    for (let i = 0; i < MIST_PARTICLES; i++) {
      const u = rand();
      const cosPhi = 2 * rand() - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const theta = rand() * 2 * Math.PI;

      let r3: number;
      let baseAlpha: number;
      let baseSize: number;

      if (u < 0.78) {
        // Dense airy interior sphere (razor-fine 0.85..2.1px crystalline sand)
        r3 = Math.pow(rand(), 0.40) * 0.96;
        const isGlint = rand() < 0.12;
        baseSize = isGlint ? 1.7 + rand() * 0.55 : 0.85 + rand() * 1.05;
        baseAlpha = isGlint ? 0.88 : 0.54 + rand() * 0.34;
      } else {
        // Delicate powdery outer mist halo (0.88..1.28) with quadratic density fade
        const t = Math.pow(rand(), 1.55);
        r3 = 0.88 + t * 0.40;
        baseSize = 0.75 + rand() * 0.95;
        baseAlpha = (1.0 - t * 0.85) * (0.18 + rand() * 0.34);
      }

      aHomePos[pIdx * 3 + 0] = r3 * sinPhi * Math.cos(theta);
      aHomePos[pIdx * 3 + 1] = r3 * sinPhi * Math.sin(theta);
      aHomePos[pIdx * 3 + 2] = r3 * cosPhi;

      aLife[pIdx * 4 + 0] = rand();
      aLife[pIdx * 4 + 1] = 6.5 + rand() * 4.5;
      aLife[pIdx * 4 + 2] = 0.75 + rand() * 0.50;
      aLife[pIdx * 4 + 3] = 0.0;

      aStyle[pIdx * 4 + 0] = baseSize;
      aStyle[pIdx * 4 + 1] = baseAlpha;
      aStyle[pIdx * 4 + 2] = (rand() - 0.35) * 1.6;
      aStyle[pIdx * 4 + 3] = 0.0;
      pIdx++;
    }

    // 2. Organic 3D Fluid Filaments / Watercolor-Smoke Ribbons (275 streams × 40 grains = 11,000)
    for (let s = 0; s < FILAMENT_STREAMS; s++) {
      const cosPhi = 2 * rand() - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const theta = rand() * 2 * Math.PI;
      // Gently favor mid-to-outer volumetric shell for Apple's signature swirling 3D ribbons
      const r3 = 0.25 + Math.pow(rand(), 0.55) * 0.72;
      const bx = r3 * sinPhi * Math.cos(theta);
      const by = r3 * sinPhi * Math.sin(theta);
      const bz = r3 * cosPhi;

      const streamPhase = rand();
      const streamCycle = 7.2 + rand() * 4.2;
      const streamFlowMul = 0.85 + rand() * 0.40;

      for (let k = 0; k < PARTICLES_PER_STREAM; k++) {
        const frac = k / (PARTICLES_PER_STREAM - 1);
        // Taper alpha softly at head & tail of each ribbon
        const ribbonEnvelope = Math.sin(frac * Math.PI);
        const spread = 0.045 + 0.035 * (1 - ribbonEnvelope);

        aHomePos[pIdx * 3 + 0] = bx + (rand() - 0.5) * spread * 2;
        aHomePos[pIdx * 3 + 1] = by + (rand() - 0.5) * spread * 2;
        aHomePos[pIdx * 3 + 2] = bz + (rand() - 0.5) * spread * 2;

        aLife[pIdx * 4 + 0] = streamPhase;
        aLife[pIdx * 4 + 1] = streamCycle;
        aLife[pIdx * 4 + 2] = streamFlowMul;
        aLife[pIdx * 4 + 3] = (frac - 0.5) * 2.2; // trail smoothly along the same curl streamline!

        aStyle[pIdx * 4 + 0] = 0.85 + rand() * 0.95;
        aStyle[pIdx * 4 + 1] = (0.34 + 0.42 * ribbonEnvelope) * (0.75 + rand() * 0.35);
        aStyle[pIdx * 4 + 2] = (rand() - 0.4) * 1.4;
        aStyle[pIdx * 4 + 3] = 1.0;
        pIdx++;
      }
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

    bindAttr('aHomePos', aHomePos, 3);
    bindAttr('aLife', aLife, 4);
    bindAttr('aStyle', aStyle, 4);

    gl.bindVertexArray(null);
    return vao;
  }

  resize(): void {
    const dpr = Math.min(2.0, window.devicePixelRatio || 1);
    const rect = this.canvas.getBoundingClientRect();
    const cssSize = Math.max(160, Math.round(rect.width || 340));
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

    const isDark = this.options.theme === 'dark';
    if (isDark) {
      gl.clearColor(0.0, 0.0, 0.0, 1.0); // Pure Apple OLED black
    } else {
      gl.clearColor(1.0, 1.0, 1.0, 1.0); // Pure Apple Quick Start white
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
    gl.uniform1f(this.uniforms.uIsDark, isDark ? 1.0 : 0.0);
    gl.uniform1fv(this.uniforms.uZoneMod, this.zoneMod);

    gl.drawArrays(gl.POINTS, 0, TOTAL_PARTICLES);
    gl.bindVertexArray(null);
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
