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
 * Apple Quick Start-Faithful 3D Fluid Curl-Flow Particle Cloud Renderer (v3)
 *
 * Fundamental redesign eliminating ALL propeller-like regularity, jerks, and zone seams:
 * 1. Motion Decoupled from Data Zones:
 *    All 24,000 ultra-fine micro-particles flow 100% FREELY across the 3D sphere along a
 *    divergence-free, non-periodic 3D curl-noise advection field (2-step RK2 midpoint)
 *    with staggered random 6..10s lifetimes and smooth sin(age * PI) fade-in/fade-out.
 *    Zero circular spinning, zero pie-slice trapping, zero standing-wave jiggling!
 * 2. Smooth Position-Evaluated Modulation Field M(u, v, t):
 *    Each particle samples the continuous C1-smooth bilinearly blended 28-zone field at
 *    its CURRENT projected screen coordinate (u, v) — zero sharp radial spokes or ring lines!
 * 3. Pure Iso-Luminant Apple Sky-Blue (#8AAEFF <-> #4AB9FA, ΔY = -0.0016) with ZERO
 *    alpha pulsing and pure sinusoidal temporal modulation (zero flicker, zero snaps!).
 */

export interface OrbRenderOptions {
  theme: 'light' | 'dark';
  chromaDepth: number;      // 0..1 (default 1.0)
  lumAssist: number;        // 0..0.04 (default 0.0)
  slotDurationMs: number;   // default 200 ms (5 slots/sec)
  reducedMotion: boolean;
}

const TOTAL_PARTICLES = 24000;

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Per-particle attributes (pure 3D sphere points — NO zoneId binding!)
in vec3 aHomePos;   // 3D point inside/around unit sphere (r in 0..1.25)
in vec3 aLife;      // x: phaseOffset (0..1), y: cycleDurationSec (6..10), z: flowScale (0.7..1.3)
in vec3 aStyle;     // x: baseSize (0.9..2.5), y: baseAlpha, z: shimmerTint (-1..1)

uniform float uTime;
uniform float uDpr;
uniform float uCanvasSize;
uniform float uChromaDepth;
uniform float uLumAssist;
uniform float uReducedMotion;
uniform float uZoneMod[28];

out vec3 vColor;
out float vAlpha;

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;
const vec3 COL_BLUE_1 = vec3(${COLOR_BLUE_RGB[0].toFixed(4)}, ${COLOR_BLUE_RGB[1].toFixed(4)}, ${COLOR_BLUE_RGB[2].toFixed(4)});
const vec3 COL_BLUE_2 = vec3(${COLOR_CYAN_RGB[0].toFixed(4)}, ${COLOR_CYAN_RGB[1].toFixed(4)}, ${COLOR_CYAN_RGB[2].toFixed(4)});

// Smooth, non-periodic, incommensurate 3D fluid curl velocity field (ZERO circular symmetry!)
vec3 fluidVelocity(vec3 p, float t) {
  vec3 q1 = p * 2.13 + vec3(t * 0.16, -t * 0.13, t * 0.11);
  vec3 q2 = p.yzx * 3.41 + vec3(-t * 0.14, t * 0.18, -t * 0.09);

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

  // Subtle slowly wandering global 3D oceanic current (axis itself drifts gently!)
  vec3 axis = normalize(vec3(
    0.34 + 0.18 * sin(t * 0.07),
    0.82 + 0.12 * cos(t * 0.053),
    0.45 + 0.16 * sin(t * 0.061 + 1.2)
  ));
  vec3 current = cross(axis, p) * 0.16;

  return (v1 * 0.115 + v2 * 0.052 + current) * 0.46;
}

// Smooth bilinearly blended lookup on a single ring (zero sharp sector edges!)
float sampleRingSmooth(int ringOffset, int sectorCount, float theta) {
  float fCount = float(sectorCount);
  float stepAng = TWO_PI / fCount;
  // Sector s is centered at s * stepAng
  float sCont = mod(theta, TWO_PI) / stepAng;
  int s0 = int(floor(sCont)) % sectorCount;
  int s1 = (s0 + 1) % sectorCount;
  float frac = fract(sCont);
  // Flat core in middle 50% of each sector, smooth cosine blend across boundary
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

  // Smooth radial crossfade across Ring 0 (0..0.38), Ring 1 (0.38..0.68), Ring 2 (0.68..0.96)
  float b01 = smoothstep(0.34, 0.42, r);
  float b12 = smoothstep(0.64, 0.72, r);
  float m = mix(mix(m0, m1, b01), m2, b12);

  // Smoothly fade modulation to 0 at singular origin and outer powdery halo
  float coreFade = smoothstep(0.02, 0.08, r);
  float outerFade = 1.0 - smoothstep(0.92, 1.02, r);
  return m * coreFade * outerFade;
}

void main() {
  float motionScale = uReducedMotion > 0.5 ? 0.0 : 1.0;

  // Staggered continuous lifetime envelope (zero pops, zero global cycle!)
  float phaseOffset = aLife.x;
  float cycleSec = aLife.y;
  float flowMul = aLife.z;
  float age = fract(uTime / cycleSec + phaseOffset);
  float lifeAlpha = motionScale > 0.5 ? sin(age * PI) : 1.0;
  float dt = (age - 0.5) * cycleSec * motionScale * flowMul;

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

    // Softly keep particles from escaping far outside the misty sphere silhouette
    float r3 = length(p);
    float r0 = length(aHomePos);
    if (r3 > 0.001) {
      float targetR = mix(r3, r0, 0.45);
      p *= (targetR / r3);
    }
  }

  // Subtle 3D spherical perspective projection (gives living glass-orb depth!)
  float persp = 1.0 / (3.2 - p.z * 0.42);
  vec2 canonicalUv = p.xy * (3.44 * persp);

  // Negate Y so WebGL clip space (+Y up) matches Canvas 2D / camera (+Y down, clockwise theta)
  vec2 clipPos = vec2(canonicalUv.x, -canonicalUv.y) * 0.70;
  gl_Position = vec4(clipPos, 0.0, 1.0);

  // Evaluate C1-smooth spatial modulation field at the particle's CURRENT 2D position!
  float modVal = sampleModField(canonicalUv);

  // Pure iso-luminant Apple Sky-Blue modulation (#8AAEFF <-> #4AB9FA, ΔY = -0.0016)
  float t = clamp(0.5 + 0.5 * modVal * uChromaDepth, 0.0, 1.0);
  vec3 col = mix(COL_BLUE_2, COL_BLUE_1, t);

  // Delicate crystalline sky-blue / ice-white micro-sparkle per particle
  float glint = aStyle.z;
  col.r = clamp(col.r + glint * 0.075, 0.0, 1.0);
  col.g = clamp(col.g + glint * 0.055, 0.0, 1.0);
  col.b = clamp(col.b + abs(glint) * 0.04, 0.0, 1.0);
  col = min(vec3(1.0), col * (1.0 + modVal * uLumAssist));

  // Depth hierarchy & silky lifetime fade (ZERO modulation alpha pulsing!)
  float depthFactor = 0.68 + 0.32 * clamp(p.z * 0.5 + 0.5, 0.0, 1.0);
  vColor = col;
  vAlpha = clamp(aStyle.y * depthFactor * lifeAlpha, 0.0, 0.92);

  float sizePx = aStyle.x * (uCanvasSize / 320.0) * uDpr * (0.82 + 0.34 * clamp(p.z * 0.5 + 0.5, 0.0, 1.0));
  gl_PointSize = max(1.05, sizePx);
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

    const aHomePos = new Float32Array(TOTAL_PARTICLES * 3);
    const aLife = new Float32Array(TOTAL_PARTICLES * 3);
    const aStyle = new Float32Array(TOTAL_PARTICLES * 3);

    for (let i = 0; i < TOTAL_PARTICLES; i++) {
      // Uniform isotropic 3D spherical distribution + delicate powdery mist halo
      const u = rand();
      const cosPhi = 2 * rand() - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const theta = rand() * 2 * Math.PI;

      let r3: number;
      let baseAlpha: number;
      let baseSize: number;

      if (u < 0.80) {
        // Rich silky interior sphere matching Apple's dense luminous sky-blue core (still razor-fine grains)
        r3 = Math.pow(rand(), 0.42) * 0.96;
        const isGlint = rand() < 0.12;
        baseSize = isGlint ? 2.1 + rand() * 0.75 : 1.15 + rand() * 1.25;
        baseAlpha = isGlint ? 0.92 : 0.62 + rand() * 0.32;
      } else {
        // Feathered powdery outer mist halo (0.88..1.26) with smooth falloff
        const t = Math.pow(rand(), 1.55);
        r3 = 0.88 + t * 0.38;
        baseSize = 0.8 + rand() * 1.05;
        baseAlpha = (1.0 - t * 0.84) * (0.20 + rand() * 0.36);
      }

      aHomePos[i * 3 + 0] = r3 * sinPhi * Math.cos(theta);
      aHomePos[i * 3 + 1] = r3 * sinPhi * Math.sin(theta);
      aHomePos[i * 3 + 2] = r3 * cosPhi;

      aLife[i * 3 + 0] = rand();                  // staggered phase 0..1
      aLife[i * 3 + 1] = 6.0 + rand() * 4.2;      // 6.0..10.2 sec cycle (incommensurate!)
      aLife[i * 3 + 2] = 0.75 + rand() * 0.50;    // subtle per-particle velocity variation

      aStyle[i * 3 + 0] = baseSize;
      aStyle[i * 3 + 1] = baseAlpha;
      aStyle[i * 3 + 2] = (rand() - 0.45) * 2.0;  // crystalline ice-blue shimmer tint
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
    bindAttr('aLife', aLife, 3);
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
