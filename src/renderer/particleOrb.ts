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
 * Apple Quick Start-Authentic 3D Optical Sand-Stacking Renderer (v4.2)
 *
 * Two-pass Beer-Lambert optical thickness renderer modeled directly after official
 * Apple Quick Start / VisualPairing imagery:
 * - Pass 1 (RGBA8 FBO, additive optical accumulation):
 *   Renders 36,000 ultra-fine crystalline sand grains (20,000 volumetric mist +
 *   16,000 organic 3D fluid filaments = 320 streams × 50 grains) into an offscreen
 *   RGBA8 accumulation buffer:
 *     R = d * t          (State +1 optical thickness)
 *     G = d * (1 - t)    (State -1 optical thickness)
 *     B = d * glint      (crystalline micro-glint energy)
 *     A = d              (total accumulated sand thickness D)
 * - Pass 2 (Beer-Lambert Optical Composite):
 *   Recovers exact density-weighted modulation t = R / (R + G) with zero stacking
 *   distortion, then maps accumulated sand thickness D onto an exact iso-luminant
 *   Apple Sky-Blue -> Deep Cobalt-Blue optical absorption ramp:
 *     - Sparse single grains (D ~ 0.10): airy pale ice-blue over crisp #FFFFFF gaps
 *     - Overlapping clusters (D ~ 0.45): vivid Apple Sky-Blue (#7EAEFF <-> #3ABAF9, ΔY=0.0002)
 *     - Dense sand ridges   (D ~ 0.85+): rich Apple Cobalt-Blue (#4276FF <-> #067DF4, ΔY=0.0009)
 *   Caps maximum darkening at peak chroma saturation (zero black clipping), yielding
 *   both authentic Apple overlapping-sand depth AND significantly higher opponent-chroma SNR.
 */

export interface OrbRenderOptions {
  theme: 'light' | 'dark';
  chromaDepth: number;      // 0..1 (default 1.0)
  lumAssist: number;        // 0..0.04 (default 0.0)
  slotDurationMs: number;   // default 200 ms (5 slots/sec)
  reducedMotion: boolean;
}

const MIST_PARTICLES = 26000;
const FILAMENT_STREAMS = 400;
const PARTICLES_PER_STREAM = 55;
const FILAMENT_PARTICLES = FILAMENT_STREAMS * PARTICLES_PER_STREAM; // 16,000
const TOTAL_PARTICLES = MIST_PARTICLES + FILAMENT_PARTICLES;        // 36,000

const ACCUM_VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Per-particle attributes (NO zoneId binding — 100% free 3D fluid motion!)
in vec3 aHomePos;   // 3D base coordinate inside/around unit sphere
in vec4 aLife;      // x: phaseOffset (0..1), y: cycleSec (6.5..11.0), z: flowScale, w: streamLagSec
in vec4 aStyle;     // x: baseSize (0.75..2.2), y: opticalWeight, z: glintSeed (-1..1), w: isFilament (0 or 1)

uniform float uTime;
uniform float uDpr;
uniform float uCanvasSize;
uniform float uChromaDepth;
uniform float uReducedMotion;
uniform float uZoneMod[28];

out float vModT;
out float vDensity;
out float vGlint;

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;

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

  // Filaments share a stream clock with tiny per-particle lag so they form silky curving sand ribbons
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
  vModT = clamp(0.5 + 0.5 * modVal * uChromaDepth, 0.0, 1.0);

  float frontness = clamp(p.z * 0.5 + 0.5, 0.0, 1.0);
  float depthFactor = 0.68 + 0.32 * frontness;
  // Calibrated per-grain optical thickness:
  // 1 grain ~ 0.14..0.22 (airy pale blue), 3+ overlapping grains ~ 0.50..0.95 (deep cobalt blue)
  vDensity = clamp(aStyle.y * depthFactor * lifeAlpha * 0.44, 0.0, 0.56);

  // Crystalline ice-white sparkle on select front-facing grains
  float glintRaw = aStyle.z;
  vGlint = glintRaw > 0.66 ? ((glintRaw - 0.66) / 0.34) * (0.55 + 0.45 * frontness) : 0.0;

  float sizePx = aStyle.x * (uCanvasSize / 320.0) * uDpr * (0.82 + 0.34 * frontness);
  gl_PointSize = max(1.0, sizePx);
}
`;

const ACCUM_FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in float vModT;
in float vDensity;
in float vGlint;
out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float dist2 = dot(d, d);
  if (dist2 > 0.25) discard;

  // Crisp powdery crystalline sand grain profile
  float falloff = smoothstep(0.25, 0.05, dist2);
  float dens = vDensity * falloff;

  // Additive optical thickness accumulation in RGBA8:
  // R = State+1 density, G = State-1 density, B = crystalline glint energy, A = total thickness D
  fragColor = vec4(dens * vModT, dens * (1.0 - vModT), dens * vGlint, dens);
}
`;

const COMPOSITE_VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

out vec2 vUv;

void main() {
  // Fullscreen triangle (no VBO needed)
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const COMPOSITE_FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
uniform sampler2D uAccumTex;
uniform float uIsDark;
uniform float uLumAssist;
out vec4 fragColor;

// Sparse/mid iso-luminant Apple Sky-Blue pair (#7EAEFF <-> #3ABAF9, ΔY = 0.0002)
const vec3 MID_BLUE_1  = vec3(${COLOR_BLUE_RGB[0].toFixed(4)}, ${COLOR_BLUE_RGB[1].toFixed(4)}, ${COLOR_BLUE_RGB[2].toFixed(4)});
const vec3 MID_BLUE_2  = vec3(${COLOR_CYAN_RGB[0].toFixed(4)}, ${COLOR_CYAN_RGB[1].toFixed(4)}, ${COLOR_CYAN_RGB[2].toFixed(4)});

// Deep stacked iso-luminant Apple Cobalt/Azure pair (#4276FF <-> #067DF4, ΔY = 0.0009, peak Δopp = +0.107!)
const vec3 DEEP_BLUE_1 = vec3(0.2588, 0.4627, 1.0000);
const vec3 DEEP_BLUE_2 = vec3(0.0235, 0.4902, 0.9569);

void main() {
  vec4 acc = texture(uAccumTex, vUv);
  float D = acc.a;

  if (D < 0.002) {
    fragColor = uIsDark > 0.5 ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(1.0, 1.0, 1.0, 1.0);
    return;
  }

  // Exact density-weighted carrier modulation t in [0, 1] (zero distortion from overlap!)
  float wSum = acc.r + acc.g;
  float t = wSum > 0.0001 ? clamp(acc.r / wSum, 0.0, 1.0) : 0.5;
  float modSigned = t * 2.0 - 1.0;
  float glint = clamp(acc.b / max(D, 0.001), 0.0, 1.0);

  // Beer-Lambert optical coverage & sand-stacking richness curve
  float cov = 1.0 - exp(-4.85 * D);
  float rich = smoothstep(0.10, 0.56, D);

  vec3 col;
  if (uIsDark > 0.5) {
    // Dark mode (#000000): sparse grains glow deep sapphire -> dense overlaps glow luminous sky-blue
    vec3 deepCol = mix(DEEP_BLUE_2, DEEP_BLUE_1, t);
    vec3 midCol  = mix(MID_BLUE_2, MID_BLUE_1, t);
    vec3 sandCol = mix(deepCol, midCol, 0.25 + 0.75 * rich);
    // Delicate crystalline ice-blue glints on sparse/mid highlights without washing out chroma
    sandCol = mix(sandCol, vec3(0.76, 0.92, 1.0), glint * 0.26 * (1.0 - 0.5 * rich));
    sandCol = min(vec3(1.0), sandCol * (1.0 + modSigned * uLumAssist));
    col = sandCol * cov;
  } else {
    // Light mode (#FFFFFF): Beer-Lambert translucent blue sand stacking!
    // 1 grain = airy pale sky-blue; 2-3 grains = vivid sky-blue; dense overlap = rich deep cobalt-blue
    vec3 midCol  = mix(MID_BLUE_2, MID_BLUE_1, t);
    vec3 deepCol = mix(DEEP_BLUE_2, DEEP_BLUE_1, t);
    vec3 sandCol = mix(midCol, deepCol, rich);
    // Subtle crystalline ice sparkle on light-catching sparse/mid grains
    sandCol = mix(sandCol, vec3(0.84, 0.94, 1.0), glint * 0.20 * (1.0 - 0.65 * rich));
    sandCol = min(vec3(1.0), sandCol * (1.0 + modSigned * uLumAssist));
    col = mix(vec3(1.0), sandCol, cov);
  }

  fragColor = vec4(col, 1.0);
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

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const program = gl.createProgram();
  if (!program) throw new Error('Failed to create WebGL program');
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`Program link error: ${gl.getProgramInfoLog(program)}`);
  }
  return program;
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
  private accumProgram: WebGLProgram;
  private compositeProgram: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private quadVao: WebGLVertexArrayObject;
  private fbo: WebGLFramebuffer;
  private fboTex: WebGLTexture;
  private fboWidth = 0;
  private fboHeight = 0;

  private accumUniforms: {
    uTime: WebGLUniformLocation | null;
    uDpr: WebGLUniformLocation | null;
    uCanvasSize: WebGLUniformLocation | null;
    uChromaDepth: WebGLUniformLocation | null;
    uReducedMotion: WebGLUniformLocation | null;
    uZoneMod: WebGLUniformLocation | null;
  };
  private compositeUniforms: {
    uAccumTex: WebGLUniformLocation | null;
    uIsDark: WebGLUniformLocation | null;
    uLumAssist: WebGLUniformLocation | null;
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

    this.accumProgram = createProgram(gl, ACCUM_VERTEX_SHADER_SRC, ACCUM_FRAGMENT_SHADER_SRC);
    this.compositeProgram = createProgram(
      gl,
      COMPOSITE_VERTEX_SHADER_SRC,
      COMPOSITE_FRAGMENT_SHADER_SRC
    );

    this.accumUniforms = {
      uTime: gl.getUniformLocation(this.accumProgram, 'uTime'),
      uDpr: gl.getUniformLocation(this.accumProgram, 'uDpr'),
      uCanvasSize: gl.getUniformLocation(this.accumProgram, 'uCanvasSize'),
      uChromaDepth: gl.getUniformLocation(this.accumProgram, 'uChromaDepth'),
      uReducedMotion: gl.getUniformLocation(this.accumProgram, 'uReducedMotion'),
      uZoneMod: gl.getUniformLocation(this.accumProgram, 'uZoneMod'),
    };
    this.compositeUniforms = {
      uAccumTex: gl.getUniformLocation(this.compositeProgram, 'uAccumTex'),
      uIsDark: gl.getUniformLocation(this.compositeProgram, 'uIsDark'),
      uLumAssist: gl.getUniformLocation(this.compositeProgram, 'uLumAssist'),
    };

    const fbo = gl.createFramebuffer();
    const fboTex = gl.createTexture();
    const quadVao = gl.createVertexArray();
    if (!fbo || !fboTex || !quadVao) {
      throw new Error('Failed to initialize optical accumulation FBO');
    }
    this.fbo = fbo;
    this.fboTex = fboTex;
    this.quadVao = quadVao;

    this.vao = this.createGeometry();
    this.resize();
  }

  private allocateFbo(width: number, height: number): void {
    const gl = this.gl;
    if (this.fboWidth === width && this.fboHeight === height) return;
    this.fboWidth = width;
    this.fboHeight = height;

    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private createGeometry(): WebGLVertexArrayObject {
    const gl = this.gl;
    const rand = mulberry32(20270102);

    const aHomePos = new Float32Array(TOTAL_PARTICLES * 3);
    const aLife = new Float32Array(TOTAL_PARTICLES * 4);
    const aStyle = new Float32Array(TOTAL_PARTICLES * 4);

    let pIdx = 0;

    // 1. Volumetric Silky Mist & Powdery Outer Halo (20,000 ultra-fine crystalline grains)
    for (let i = 0; i < MIST_PARTICLES; i++) {
      const u = rand();
      const cosPhi = 2 * rand() - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const theta = rand() * 2 * Math.PI;

      let r3: number;
      let baseAlpha: number;
      let baseSize: number;

      if (u < 0.78) {
        // Fine airy interior sand base so all 28 zones maintain steady SNR while leaving crisp micro-gaps
        r3 = Math.pow(rand(), 0.42) * 0.96;
        const isGlint = rand() < 0.11;
        baseSize = isGlint ? 1.70 + rand() * 0.55 : 1.05 + rand() * 1.00;
        baseAlpha = isGlint ? 0.95 : 0.52 + rand() * 0.36;
      } else {
        // Delicate powdery outer mist halo (0.88..1.28) with quadratic density fade
        const t = Math.pow(rand(), 1.55);
        r3 = 0.88 + t * 0.40;
        baseSize = 0.85 + rand() * 0.85;
        baseAlpha = (1.0 - t * 0.85) * (0.20 + rand() * 0.36);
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

    // 2. Organic 3D Overlapping Sand Filaments (320 streams × 50 grains = 16,000)
    // Tighter ribbon cross-sections cause natural optical pile-ups -> rich Apple cobalt-blue sand ridges!
    for (let s = 0; s < FILAMENT_STREAMS; s++) {
      const cosPhi = 2 * rand() - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const theta = rand() * 2 * Math.PI;
      const r3 = 0.18 + Math.pow(rand(), 0.54) * 0.79;
      const bx = r3 * sinPhi * Math.cos(theta);
      const by = r3 * sinPhi * Math.sin(theta);
      const bz = r3 * cosPhi;

      const streamPhase = rand();
      const streamCycle = 7.4 + rand() * 4.2;
      const streamFlowMul = 0.85 + rand() * 0.38;

      for (let k = 0; k < PARTICLES_PER_STREAM; k++) {
        const frac = k / (PARTICLES_PER_STREAM - 1);
        const ribbonEnvelope = Math.sin(frac * Math.PI);
        // Tighter core cross-section creates crisp overlapping sand density without hard edges
        const spread = 0.026 + 0.032 * (1 - ribbonEnvelope);

        aHomePos[pIdx * 3 + 0] = bx + (rand() - 0.5) * spread * 2;
        aHomePos[pIdx * 3 + 1] = by + (rand() - 0.5) * spread * 2;
        aHomePos[pIdx * 3 + 2] = bz + (rand() - 0.5) * spread * 2;

        aLife[pIdx * 4 + 0] = streamPhase;
        aLife[pIdx * 4 + 1] = streamCycle;
        aLife[pIdx * 4 + 2] = streamFlowMul;
        aLife[pIdx * 4 + 3] = (frac - 0.5) * 2.1;

        aStyle[pIdx * 4 + 0] = 1.10 + rand() * 1.05;
        aStyle[pIdx * 4 + 1] = (0.58 + 0.52 * ribbonEnvelope) * (0.80 + rand() * 0.32);
        aStyle[pIdx * 4 + 2] = (rand() - 0.42) * 1.4;
        aStyle[pIdx * 4 + 3] = 1.0;
        pIdx++;
      }
    }

    const vao = gl.createVertexArray();
    if (!vao) throw new Error('Failed to create VAO');
    gl.bindVertexArray(vao);

    const bindAttr = (name: string, data: Float32Array, size: number) => {
      const loc = gl.getAttribLocation(this.accumProgram, name);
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
    this.allocateFbo(pxSize, pxSize);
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
    const dpr = Math.min(2.0, window.devicePixelRatio || 1);
    const cssSize = this.canvas.width / dpr;

    // --- Pass 1: Accumulate optical sand thickness & weighted modulation into RGBA8 FBO ---
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.fboWidth, this.fboHeight);
    gl.clearColor(0.0, 0.0, 0.0, 0.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);

    gl.useProgram(this.accumProgram);
    gl.bindVertexArray(this.vao);

    gl.uniform1f(this.accumUniforms.uTime, (timeMs - this.startTimeMs) * 0.001);
    gl.uniform1f(this.accumUniforms.uDpr, dpr);
    gl.uniform1f(this.accumUniforms.uCanvasSize, cssSize);
    gl.uniform1f(this.accumUniforms.uChromaDepth, this.options.chromaDepth);
    gl.uniform1f(this.accumUniforms.uReducedMotion, this.options.reducedMotion ? 1.0 : 0.0);
    gl.uniform1fv(this.accumUniforms.uZoneMod, this.zoneMod);

    gl.drawArrays(gl.POINTS, 0, TOTAL_PARTICLES);

    // --- Pass 2: Beer-Lambert optical sand composite to screen ---
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.BLEND);

    gl.useProgram(this.compositeProgram);
    gl.bindVertexArray(this.quadVao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.uniform1i(this.compositeUniforms.uAccumTex, 0);
    gl.uniform1f(this.compositeUniforms.uIsDark, isDark ? 1.0 : 0.0);
    gl.uniform1f(this.compositeUniforms.uLumAssist, this.options.lumAssist);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindTexture(gl.TEXTURE_2D, null);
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
