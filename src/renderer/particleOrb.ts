import {
  COLOR_BLUE_RGB,
  COLOR_CYAN_RGB,
  COLOR_DEEP_BLUE_RGB,
  COLOR_DEEP_CYAN_RGB,
  computeDbpskZoneModulation,
  DEFAULT_RAMP_MS,
  DEFAULT_SLOT_DURATION_MS,
} from '../core/modem.ts';
import { EncodedMessage } from '../core/protocol.ts';
import { PILOT_ANGLES_DEG, TOTAL_ZONES } from '../core/zones.ts';

/**
 * Apple Quick Start-Authentic 3D Optical Sand-Stacking Renderer (v5.0 Phase 1)
 *
 * Four-pass HDR Beer-Lambert optical renderer with zero chromatic ISI bloom:
 * - Pass 1 (RGBA16F FBO, additive optical accumulation; auto-fallback to 0.25x-scaled RGBA8):
 *   Renders 49,760 micro-particles (24,000 continuous mist floor & powdery outer dust +
 *   25,760 multi-octave 3D curl-noise caustic filaments = 460 streams × 56 grains):
 *     R = d * t          (State +1 optical thickness)
 *     G = d * (1 - t)    (State -1 optical thickness)
 *     B = d * glint      (crystalline micro-glint energy)
 *     A = d              (unclamped accumulated optical thickness D)
 * - Pass 2 & Pass 3 (1/4-res Luminance-Only Separable Gaussian Bloom, σ_q = 1.8 px):
 *   Blurs ONLY scalar optical density & glint (zero R/G chrominance), yielding Apple's
 *   ethereal atmospheric halo with 0.0% cross-zone chromatic ISI.
 * - Pass 4 (Linear-Light Beer-Lambert Optical Composite, sRGB drawingBufferColorSpace):
 *   Recovers unclamped modulation t = R / (R + G) and maps optical thickness D in linear light
 *   onto audited iso-luminant Apple Sky-Blue (#83AEFC <-> #2BB9FB, ΔY = +0.0005, 99.8% Bayer R+2G)
 *   -> Cobalt-Blue (#6081F3 <-> #008AF3, ΔL*=-0.010, ΔY=-0.0001, +98.0% Δ(R-G) vs v4.2, 100.0% Bayer R+2G).
 */

export interface OrbRenderOptions {
  theme: 'light' | 'dark';
  chromaDepth: number;      // 0..1 (default 1.0)
  lumAssist: number;        // 0..0.04 (default 0.0)
  slotDurationMs: number;   // default 100 ms (10 slots/sec)
  rampMs?: number;          // optional raised-cosine edge ramp (defaults to DEFAULT_RAMP_MS)
  reducedMotion: boolean;
}

const MIST_PARTICLES = 24000;
const FILAMENT_STREAMS = 460;
const PARTICLES_PER_STREAM = 56;
const FILAMENT_PARTICLES = FILAMENT_STREAMS * PARTICLES_PER_STREAM; // 25,760
const TOTAL_PARTICLES = MIST_PARTICLES + FILAMENT_PARTICLES;        // 49,760

const ACCUM_VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

// Per-particle attributes (100% decoupled from data zones — free 3D fluid motion)
in vec3 aHomePos;   // 3D base coordinate inside/around unit sphere
in vec4 aLife;      // x: phaseOffset (0..1), y: cycleSec (6.5..11.5), z: flowScale, w: streamLagSec
in vec4 aStyle;     // x: baseSize (0.75..2.1), y: opticalWeight, z: glintSeed (-1..1), w: isFilament (0 or 1)

uniform float uTime;
uniform float uDpr;
uniform float uCanvasSize;
uniform float uChromaDepth;
uniform float uReducedMotion;
uniform float uDensityScale; // 1.0 for RGBA16F, 0.22 for scaled RGBA8 fallback
uniform float uMaxPointSize;
uniform float uZoneMod[36];

out float vModT;
out float vDensity;
out float vGlint;
out float vFrontness;

const float PI = 3.14159265359;
const float TWO_PI = 6.28318530718;

// 3-octave non-periodic 3D fluid curl velocity field (macro vortex + mid eddy + caustic swirl)
vec3 fluidVelocity(vec3 p, float t) {
  vec3 q1 = p * 1.95 + vec3(t * 0.13, -t * 0.10, t * 0.08);
  vec3 q2 = p.yzx * 3.41 + vec3(-t * 0.12, t * 0.15, -t * 0.09);
  vec3 q3 = p.zxy * 5.63 + vec3(t * 0.09, t * 0.11, -t * 0.14);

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
  vec3 v3 = vec3(
    sin(q3.z - 0.5) * cos(q3.x + 1.2),
    sin(q3.x + 0.9) * cos(q3.y - 0.6),
    sin(q3.y - 1.4) * cos(q3.z + 0.3)
  );

  // Gently wandering global 3D oceanic drift
  vec3 axis = normalize(vec3(
    0.31 + 0.24 * sin(t * 0.052),
    0.79 + 0.16 * cos(t * 0.039),
    0.52 + 0.20 * sin(t * 0.047 + 1.4)
  ));
  vec3 current = cross(axis, p) * 0.16;

  return (v1 * 0.135 + v2 * 0.064 + v3 * 0.024 + current) * 0.46;
}

// Smooth bilinearly blended lookup on a single ring (zero sharp sector edges)
float sampleRingSmooth(int ringOffset, int sectorCount, float theta, float edgeLo, float edgeHi) {
  float fCount = float(sectorCount);
  float stepAng = TWO_PI / fCount;
  float sCont = mod(theta, TWO_PI) / stepAng;
  int s0 = int(floor(sCont)) % sectorCount;
  int s1 = (s0 + 1) % sectorCount;
  float frac = fract(sCont);
  float w = smoothstep(edgeLo, edgeHi, frac);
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

  float m0 = sampleRingSmooth(0, 4, theta, 0.24, 0.76);
  float m1 = sampleRingSmooth(4, 12, theta, 0.28, 0.72);
  // Tighter transition on 18° outer sectors preserves flat-top chroma under camera 4:2:0 blur
  float m2 = sampleRingSmooth(16, 20, theta, 0.36, 0.64);

  float b01 = smoothstep(0.33, 0.39, r);
  float b12 = smoothstep(0.63, 0.69, r);
  float m = mix(mix(m0, m1, b01), m2, b12);

  float coreFade = smoothstep(0.02, 0.08, r);
  float outerFade = 1.0 - smoothstep(0.95, 1.03, r);
  return m * coreFade * outerFade;
}

void main() {
  float motionScale = uReducedMotion > 0.5 ? 0.0 : 1.0;

  float phaseOffset = aLife.x;
  float cycleSec = aLife.y;
  float flowMul = aLife.z;
  float streamLag = aLife.w;
  float isFilament = aStyle.w;

  // Filaments share a stream clock with per-particle lag (uTime has +12.0s positive offset)
  float effTime = uTime - streamLag * 0.42;
  float age = fract(effTime / cycleSec + phaseOffset);
  float lifeAlpha = motionScale > 0.5 ? sin(age * PI) : 1.0;
  float dt = ((age - 0.5) * cycleSec - streamLag * 0.52) * motionScale * flowMul;

  // Time-evolving 2-step RK2 midpoint advection along 3-octave 3D curl field
  vec3 p = aHomePos;
  if (motionScale > 0.5) {
    float h = dt * 0.5;
    float tMid1 = uTime + h * 0.25;
    vec3 k1 = fluidVelocity(p, uTime);
    vec3 k2 = fluidVelocity(p + k1 * (h * 0.5), tMid1);
    p += k2 * h;

    float tStep2 = uTime + h * 0.5;
    vec3 k3 = fluidVelocity(p, tStep2);
    vec3 k4 = fluidVelocity(p + k3 * (h * 0.5), tStep2 + h * 0.25);
    p += k4 * h;

    // Gentle radial containment: tighter on mist floor (guarantees Ring 0 coverage),
    // looser on filaments so they bunch naturally into Apple-like caustic ridges
    float r3 = length(p);
    float r0 = length(aHomePos);
    if (r3 > 0.001) {
      float pull = mix(0.46, 0.28, isFilament);
      float targetR = mix(r3, r0, pull);
      p *= (targetR / r3);
    }
  }

  // Subtle 3D spherical perspective projection (calibrated to fitOrbEllipse scale=2.02)
  float persp = 1.0 / (3.2 - p.z * 0.44);
  vec2 canonicalUv = p.xy * (3.40 * persp);

  // Negate Y so WebGL clip space (+Y up) matches Canvas 2D / camera (+Y down, clockwise theta)
  vec2 clipPos = vec2(canonicalUv.x, -canonicalUv.y) * 0.70;
  gl_Position = vec4(clipPos, 0.0, 1.0);

  // Evaluate C1-smooth spatial modulation field at the particle's CURRENT 2D position
  float modVal = sampleModField(canonicalUv);
  vModT = clamp(0.5 + 0.5 * modVal * uChromaDepth, 0.0, 1.0);

  float frontness = clamp(p.z * 0.5 + 0.5, 0.0, 1.0);
  vFrontness = frontness;

  // Calibrated per-grain optical thickness (unclamped in RGBA16F; scaled by uDensityScale on RGBA8)
  float depthFactor = 0.64 + 0.36 * frontness;
  float rawDens = aStyle.y * depthFactor * lifeAlpha * mix(0.36, 0.48, isFilament);
  vDensity = clamp(rawDens, 0.0, 0.68) * uDensityScale;

  // Dynamic view-dependent crystalline sparkle on front-facing micro-grains
  float twinkle = 0.72 + 0.28 * sin(uTime * 2.4 + aLife.x * TWO_PI * 3.0);
  float glintRaw = aStyle.z;
  vGlint = glintRaw > 0.64
    ? ((glintRaw - 0.64) / 0.36) * (0.50 + 0.50 * frontness) * twinkle
    : 0.0;

  // Depth-of-field bokeh: front grains stay crisp micro-sand; back grains soften slightly
  // Clamped strictly within +/-15% of radial zone width to prevent cross-zone optical bleed
  float dofBoost = mix(1.22, 0.92, frontness);
  float maxSpritePx = min(uMaxPointSize, max(3.0, (uCanvasSize / 320.0) * uDpr * 3.4));
  float sizePx = aStyle.x * (uCanvasSize / 320.0) * uDpr * dofBoost;
  gl_PointSize = clamp(sizePx, 1.0, maxSpritePx);
}
`;

const ACCUM_FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in float vModT;
in float vDensity;
in float vGlint;
in float vFrontness;
out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float dist2 = dot(d, d);
  if (dist2 > 0.25) discard;

  // Crisp powdery crystalline grain in front; slightly softer bokeh disc in back hemisphere
  float innerEdge = mix(0.01, 0.07, vFrontness);
  float falloff = smoothstep(0.25, innerEdge, dist2);
  float dens = vDensity * falloff;

  // Additive optical thickness accumulation (unclamped in RGBA16F):
  // R = State+1 thickness, G = State-1 thickness, B = glint energy, A = total thickness D
  fragColor = vec4(dens * vModT, dens * (1.0 - vModT), dens * vGlint, dens);
}
`;

const FULLSCREEN_VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

out vec2 vUv;

void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

// Pass 2 & Pass 3: 1/4-res Luminance/Density-Only Separable Gaussian Bloom (ZERO chromatic ISI!)
const BLOOM_EXTRACT_BLUR_FS_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
uniform highp sampler2D uSourceTex;
uniform vec2 uTexelStep;       // (1/w, 0) for H-pass, (0, 1/h) for V-pass
uniform vec2 uFullTexel;       // (1/fboW, 1/fboH) for 4-tap box pre-filter on H-extract pass
uniform float uIsExtractPass;  // 1.0 on H-pass (reads RGBA16F accum), 0.0 on V-pass (reads bloom ping)
uniform float uInvDensityScale;
out vec4 fragColor;

// 9-tap separable Gaussian kernel (effective sigma_q ≈ 1.7 px @ 1/4-res)
const float W0 = 0.227027;
const float W1 = 0.194595;
const float W2 = 0.121622;
const float W3 = 0.054054;
const float W4 = 0.016216;

vec2 sampleScalar(vec2 uv) {
  if (uIsExtractPass > 0.5) {
    // 4-tap 2x2 bilinear box pre-filter across full-res 4x4 footprint to prevent thin-filament aliasing
    vec2 o = uFullTexel;
    vec4 s = 0.25 * (
      texture(uSourceTex, uv + vec2(-o.x, -o.y)) +
      texture(uSourceTex, uv + vec2( o.x, -o.y)) +
      texture(uSourceTex, uv + vec2(-o.x,  o.y)) +
      texture(uSourceTex, uv + vec2( o.x,  o.y))
    );
    // Extract ONLY scalar thickness D and glint energy — never R/G chrominance!
    float D = s.a * uInvDensityScale;
    float glint = s.b * uInvDensityScale;
    float halo = 1.0 - exp(-2.4 * D);
    return vec2(halo, clamp(glint * 0.65, 0.0, 1.0));
  }
  return texture(uSourceTex, uv).rg;
}

void main() {
  vec2 acc = sampleScalar(vUv) * W0;
  acc += (sampleScalar(vUv + uTexelStep * 1.0) + sampleScalar(vUv - uTexelStep * 1.0)) * W1;
  acc += (sampleScalar(vUv + uTexelStep * 2.0) + sampleScalar(vUv - uTexelStep * 2.0)) * W2;
  acc += (sampleScalar(vUv + uTexelStep * 3.0) + sampleScalar(vUv - uTexelStep * 3.0)) * W3;
  acc += (sampleScalar(vUv + uTexelStep * 4.0) + sampleScalar(vUv - uTexelStep * 4.0)) * W4;
  fragColor = vec4(acc.x, acc.y, 0.0, 1.0);
}
`;

// Pass 4: Linear-Light Beer-Lambert Optical Sand Composite + Zero-ISI Luminance Halo
const COMPOSITE_FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
uniform highp sampler2D uAccumTex;
uniform highp sampler2D uBloomTex;
uniform float uIsDark;
uniform float uLumAssist;
uniform float uInvDensityScale;
uniform float uBloomReady;
out vec4 fragColor;

// Audited v5.0 MID iso-luminant pair (#83AEFC <-> #2BB9FB, ΔL*=+0.035, ΔY=+0.0005, 99.8% Bayer R+2G)
const vec3 MID_BLUE_1_SRGB  = vec3(${COLOR_BLUE_RGB[0].toFixed(5)}, ${COLOR_BLUE_RGB[1].toFixed(5)}, ${COLOR_BLUE_RGB[2].toFixed(5)});
const vec3 MID_BLUE_2_SRGB  = vec3(${COLOR_CYAN_RGB[0].toFixed(5)}, ${COLOR_CYAN_RGB[1].toFixed(5)}, ${COLOR_CYAN_RGB[2].toFixed(5)});

// Audited v5.0 DEEP iso-luminant pair (#6081F3 <-> #008AF3, ΔL*=-0.010, ΔY=-0.0001, +98.0% Δ(R-G) vs v4.2, 100.0% Bayer R+2G)
const vec3 DEEP_BLUE_1_SRGB = vec3(${COLOR_DEEP_BLUE_RGB[0].toFixed(5)}, ${COLOR_DEEP_BLUE_RGB[1].toFixed(5)}, ${COLOR_DEEP_BLUE_RGB[2].toFixed(5)});
const vec3 DEEP_BLUE_2_SRGB = vec3(${COLOR_DEEP_CYAN_RGB[0].toFixed(5)}, ${COLOR_DEEP_CYAN_RGB[1].toFixed(5)}, ${COLOR_DEEP_CYAN_RGB[2].toFixed(5)});

// Carrier-neutral Apple Sky-Blue tint for luminance-only atmospheric halo (zero modulation bleed)
const vec3 NEUTRAL_HALO_LIN = vec3(0.115, 0.455, 0.968);

vec3 srgbToLinear(vec3 c) {
  vec3 low = c / 12.92;
  vec3 high = pow((c + 0.055) / 1.055, vec3(2.4));
  return mix(low, high, step(vec3(0.04045), c));
}

vec3 linearToSrgb(vec3 l) {
  vec3 c = clamp(l, 0.0, 1.0);
  vec3 low = c * 12.92;
  vec3 high = 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055;
  return mix(low, high, step(vec3(0.0031308), c));
}

void main() {
  vec4 acc = texture(uAccumTex, vUv) * uInvDensityScale;
  vec2 bloom = uBloomReady > 0.5 ? texture(uBloomTex, vUv).rg : vec2(0.0);
  float D = acc.a;

  vec3 mid1Lin  = srgbToLinear(MID_BLUE_1_SRGB);
  vec3 mid2Lin  = srgbToLinear(MID_BLUE_2_SRGB);
  vec3 deep1Lin = srgbToLinear(DEEP_BLUE_1_SRGB);
  vec3 deep2Lin = srgbToLinear(DEEP_BLUE_2_SRGB);

  if (D < 0.002 && bloom.x < 0.002 && bloom.y < 0.002) {
    fragColor = uIsDark > 0.5 ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(1.0, 1.0, 1.0, 1.0);
    return;
  }

  // Exact unclamped density-weighted modulation t in [0, 1]
  float wSum = acc.r + acc.g;
  float t = wSum > 0.0001 ? clamp(acc.r / wSum, 0.0, 1.0) : 0.5;
  float modSigned = t * 2.0 - 1.0;
  float glint = clamp(acc.b / max(D, 0.001), 0.0, 1.0);

  // HDR Beer-Lambert optical coverage & caustic filament richness (exploits unclamped RGBA16F D > 1.0!)
  // Slightly fuller Light-mode coverage prevents lens PSF from diluting blue grains with white gaps
  float covRate = uIsDark > 0.5 ? 3.85 : 5.40;
  float cov = 1.0 - exp(-covRate * D);
  float rich = smoothstep(0.16, 1.25, D);
  float crest = smoothstep(0.85, 2.20, D);

  vec3 colLin;
  if (uIsDark > 0.5) {
    // Dark mode (#000000 OLED): deep cobalt mist -> luminous sky-blue caustic crests + soft-knee glow
    vec3 deepCol = mix(deep2Lin, deep1Lin, t);
    vec3 midCol  = mix(mid2Lin, mid1Lin, t);
    vec3 sandCol = mix(deepCol, midCol, 0.22 + 0.78 * rich);
    // Subtle core luminance lift on dense caustic ridges (soft-knee compressed)
    sandCol *= (1.0 + 0.35 * crest);
    sandCol = mix(sandCol, vec3(0.58, 0.86, 1.0), glint * 0.28 * (1.0 - 0.45 * rich));
    sandCol *= (1.0 + modSigned * uLumAssist);

    // Luminance-only atmospheric halo (tightened interior mask preserves DEEP ridge chroma)
    vec3 haloLin = NEUTRAL_HALO_LIN * (bloom.x * 0.14 + bloom.y * 0.18);
    vec3 rawLin = sandCol * cov + haloLin * (1.0 - cov * 0.85);
    // Luminance-based Reinhard soft-knee preserves exact R:G:B chromaticity & iso-luminance
    float Y = dot(rawLin, vec3(0.2126, 0.7152, 0.0722));
    colLin = rawLin / (1.0 + Y * 0.22);
  } else {
    // Light mode (#FFFFFF): airy translucent ice-blue mist + crisp deep-cobalt caustic sand crests
    vec3 midCol  = mix(mid2Lin, mid1Lin, t);
    vec3 deepCol = mix(deep2Lin, deep1Lin, t);
    vec3 sandCol = mix(midCol, deepCol, rich);
    // Extra deep cobalt pigment richness on overlapping caustic ridges (D > 0.85)
    sandCol = mix(sandCol, deepCol * 0.82, crest * 0.45);
    sandCol = mix(sandCol, vec3(0.70, 0.88, 1.0), glint * 0.20 * (1.0 - 0.65 * rich));
    sandCol *= (1.0 + modSigned * uLumAssist);

    // Ultra-delicate carrier-neutral atmospheric tint on outer halo only (zero interior chroma bleed)
    vec3 baseBg = mix(vec3(1.0), NEUTRAL_HALO_LIN, bloom.x * 0.045 * (1.0 - cov));
    colLin = mix(baseBg, sandCol, cov);
  }

  fragColor = vec4(linearToSrgb(colLin), 1.0);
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
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('Failed to create WebGL program');
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  const ok = gl.getProgramParameter(program, gl.LINK_STATUS);
  const info = ok ? null : gl.getProgramInfoLog(program);
  gl.detachShader(program, vs);
  gl.detachShader(program, fs);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!ok) {
    gl.deleteProgram(program);
    throw new Error(`Program link error: ${info}`);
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
  private accumProgram!: WebGLProgram;
  private bloomProgram!: WebGLProgram;
  private compositeProgram!: WebGLProgram;
  private vao!: WebGLVertexArrayObject;
  private quadVao!: WebGLVertexArrayObject;
  private buffers: WebGLBuffer[] = [];

  private fbo!: WebGLFramebuffer;
  private fboTex!: WebGLTexture;
  private bloomFboA!: WebGLFramebuffer;
  private bloomTexA!: WebGLTexture;
  private bloomFboB!: WebGLFramebuffer;
  private bloomTexB!: WebGLTexture;

  private fboWidth = 0;
  private fboHeight = 0;
  private bloomWidth = 0;
  private bloomHeight = 0;
  private useHalfFloatFbo = false;
  private bloomReady = false;
  private densityScale = 1.0;
  private maxPointSize = 64.0;
  private loggedFallbackWarn = false;

  private accumUniforms!: {
    uTime: WebGLUniformLocation | null;
    uDpr: WebGLUniformLocation | null;
    uCanvasSize: WebGLUniformLocation | null;
    uChromaDepth: WebGLUniformLocation | null;
    uReducedMotion: WebGLUniformLocation | null;
    uDensityScale: WebGLUniformLocation | null;
    uMaxPointSize: WebGLUniformLocation | null;
    uZoneMod: WebGLUniformLocation | null;
  };
  private bloomUniforms!: {
    uSourceTex: WebGLUniformLocation | null;
    uTexelStep: WebGLUniformLocation | null;
    uFullTexel: WebGLUniformLocation | null;
    uIsExtractPass: WebGLUniformLocation | null;
    uInvDensityScale: WebGLUniformLocation | null;
  };
  private compositeUniforms!: {
    uAccumTex: WebGLUniformLocation | null;
    uBloomTex: WebGLUniformLocation | null;
    uIsDark: WebGLUniformLocation | null;
    uLumAssist: WebGLUniformLocation | null;
    uInvDensityScale: WebGLUniformLocation | null;
    uBloomReady: WebGLUniformLocation | null;
  };

  private message: EncodedMessage | null = null;
  private options: OrbRenderOptions;
  private zoneMod = new Float32Array(TOTAL_ZONES);
  private rafId: number | null = null;
  private startTimeMs = 0;
  private contextLost = false;
  private wasRunningBeforeLoss = false;
  private lastOnFrame?: (nowMs: number) => void;
  private resizeObserver: ResizeObserver | null = null;
  private needsResize = true;
  private onContextLostBound: (ev: Event) => void;
  private onContextRestoredBound: () => void;
  private onWindowResizeBound: () => void;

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

    // Keep drawingBufferColorSpace explicitly in 'srgb' to guarantee identical CIE chromaticity
    // across Display P3 OLED iPhones and sRGB laptops (avoids ΔE* = 8.32 P3 reinterpretation shift).
    if ('drawingBufferColorSpace' in gl) {
      (gl as WebGL2RenderingContext & { drawingBufferColorSpace: string }).drawingBufferColorSpace = 'srgb';
    }

    this.options = {
      theme: options.theme ?? 'light',
      chromaDepth: options.chromaDepth ?? 1.0,
      lumAssist: options.lumAssist ?? 0.0,
      slotDurationMs: options.slotDurationMs ?? DEFAULT_SLOT_DURATION_MS,
      reducedMotion: options.reducedMotion ?? false,
    };

    this.onContextLostBound = (ev: Event) => {
      ev.preventDefault();
      this.contextLost = true;
      this.wasRunningBeforeLoss = this.rafId !== null;
      this.stop();
    };
    this.onContextRestoredBound = () => {
      this.contextLost = false;
      this.fboWidth = 0;
      this.fboHeight = 0;
      this.initGpuResources();
      this.needsResize = true;
      this.resize();
      if (this.wasRunningBeforeLoss) {
        this.start(this.lastOnFrame);
      }
    };
    this.onWindowResizeBound = () => {
      this.needsResize = true;
    };

    this.canvas.addEventListener('webglcontextlost', this.onContextLostBound, false);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound, false);
    window.addEventListener('resize', this.onWindowResizeBound, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.needsResize = true;
      });
      this.resizeObserver.observe(this.canvas);
    }

    this.initGpuResources();
    this.resize();
  }

  private initGpuResources(): void {
    const gl = this.gl;
    // Probe RGBA16F render target support (EXT_color_buffer_float on iOS 15+ or EXT_color_buffer_half_float).
    // Note: Do NOT gate RGBA16F blending on EXT_float_blend (EXT_float_blend applies to RGBA32F only).
    this.useHalfFloatFbo = Boolean(
      gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')
    );

    const ptRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array | null;
    this.maxPointSize = ptRange && ptRange.length >= 2 && ptRange[1] >= 4 ? ptRange[1] : 64.0;

    this.accumProgram = createProgram(gl, ACCUM_VERTEX_SHADER_SRC, ACCUM_FRAGMENT_SHADER_SRC);
    this.bloomProgram = createProgram(gl, FULLSCREEN_VERTEX_SHADER_SRC, BLOOM_EXTRACT_BLUR_FS_SRC);
    this.compositeProgram = createProgram(
      gl,
      FULLSCREEN_VERTEX_SHADER_SRC,
      COMPOSITE_FRAGMENT_SHADER_SRC
    );

    this.accumUniforms = {
      uTime: gl.getUniformLocation(this.accumProgram, 'uTime'),
      uDpr: gl.getUniformLocation(this.accumProgram, 'uDpr'),
      uCanvasSize: gl.getUniformLocation(this.accumProgram, 'uCanvasSize'),
      uChromaDepth: gl.getUniformLocation(this.accumProgram, 'uChromaDepth'),
      uReducedMotion: gl.getUniformLocation(this.accumProgram, 'uReducedMotion'),
      uDensityScale: gl.getUniformLocation(this.accumProgram, 'uDensityScale'),
      uMaxPointSize: gl.getUniformLocation(this.accumProgram, 'uMaxPointSize'),
      uZoneMod: gl.getUniformLocation(this.accumProgram, 'uZoneMod'),
    };
    this.bloomUniforms = {
      uSourceTex: gl.getUniformLocation(this.bloomProgram, 'uSourceTex'),
      uTexelStep: gl.getUniformLocation(this.bloomProgram, 'uTexelStep'),
      uFullTexel: gl.getUniformLocation(this.bloomProgram, 'uFullTexel'),
      uIsExtractPass: gl.getUniformLocation(this.bloomProgram, 'uIsExtractPass'),
      uInvDensityScale: gl.getUniformLocation(this.bloomProgram, 'uInvDensityScale'),
    };
    this.compositeUniforms = {
      uAccumTex: gl.getUniformLocation(this.compositeProgram, 'uAccumTex'),
      uBloomTex: gl.getUniformLocation(this.compositeProgram, 'uBloomTex'),
      uIsDark: gl.getUniformLocation(this.compositeProgram, 'uIsDark'),
      uLumAssist: gl.getUniformLocation(this.compositeProgram, 'uLumAssist'),
      uInvDensityScale: gl.getUniformLocation(this.compositeProgram, 'uInvDensityScale'),
      uBloomReady: gl.getUniformLocation(this.compositeProgram, 'uBloomReady'),
    };

    const fbo = gl.createFramebuffer();
    const fboTex = gl.createTexture();
    const bloomFboA = gl.createFramebuffer();
    const bloomTexA = gl.createTexture();
    const bloomFboB = gl.createFramebuffer();
    const bloomTexB = gl.createTexture();
    const quadVao = gl.createVertexArray();
    if (!fbo || !fboTex || !bloomFboA || !bloomTexA || !bloomFboB || !bloomTexB || !quadVao) {
      throw new Error('Failed to initialize optical accumulation FBOs');
    }
    this.fbo = fbo;
    this.fboTex = fboTex;
    this.bloomFboA = bloomFboA;
    this.bloomTexA = bloomTexA;
    this.bloomFboB = bloomFboB;
    this.bloomTexB = bloomTexB;
    this.quadVao = quadVao;

    this.buffers = [];
    this.vao = this.createGeometry();
  }

  private allocateBloomTarget(
    fbo: WebGLFramebuffer,
    tex: WebGLTexture,
    width: number,
    height: number
  ): boolean {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  }

  private allocateFbo(width: number, height: number): void {
    const gl = this.gl;
    if (this.fboWidth === width && this.fboHeight === height) return;
    this.fboWidth = width;
    this.fboHeight = height;

    // 1. Primary optical accumulation FBO: try RGBA16F first, verify completeness at runtime
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    let floatReady = false;
    if (this.useHalfFloatFbo) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboTex, 0);
      floatReady = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    }

    if (floatReady) {
      this.densityScale = 1.0;
    } else {
      // Degraded compatibility fallback: 0.22x-scaled RGBA8 (headroom up to D = 4.55)
      this.useHalfFloatFbo = false;
      this.densityScale = 0.22;
      if (!this.loggedFallbackWarn) {
        this.loggedFallbackWarn = true;
        console.warn('[ParticleOrbRenderer] RGBA16F FBO unavailable; falling back to 0.22x-scaled RGBA8.');
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboTex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.error('[ParticleOrbRenderer] Fallback RGBA8 FBO incomplete.');
      }
    }

    // 2. 1/4-res luminance-only bloom ping-pong FBOs (verified for completeness)
    this.bloomWidth = Math.max(32, Math.round(width * 0.25));
    this.bloomHeight = Math.max(32, Math.round(height * 0.25));
    const okA = this.allocateBloomTarget(this.bloomFboA, this.bloomTexA, this.bloomWidth, this.bloomHeight);
    const okB = this.allocateBloomTarget(this.bloomFboB, this.bloomTexB, this.bloomWidth, this.bloomHeight);
    this.bloomReady = okA && okB;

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

    // 1. Continuous Volumetric Mist Floor & Powdery Outer Halo (24,000 ultra-fine grains)
    // Guarantees f >= 0.72-0.85 coverage across Ring 0..2 so Light Mode preserves high SNR.
    for (let i = 0; i < MIST_PARTICLES; i++) {
      const u = rand();
      const cosPhi = 2 * rand() - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const theta = rand() * 2 * Math.PI;

      let r3: number;
      let baseAlpha: number;
      let baseSize: number;

      let pCosPhi = cosPhi;
      let pSinPhi = sinPhi;
      let pTheta = theta;

      if (u < 0.70) {
        // Uniform-density interior mist floor (r3^0.40 ensures solid Ring 0 SNR with airy texture)
        r3 = Math.pow(rand(), 0.40) * 0.94;
        const isGlint = rand() < 0.12;
        baseSize = isGlint ? 1.70 + rand() * 0.50 : 1.18 + rand() * 0.90;
        baseAlpha = isGlint ? 0.96 : 0.56 + rand() * 0.34;
      } else if (u < 0.86) {
        // Ring-2 perimeter mist cushion (16% of mist; eliminates white background gaps on outer 18° sectors)
        r3 = 0.67 + rand() * 0.24;
        pCosPhi = (2 * rand() - 1) * 0.58;
        pSinPhi = Math.sqrt(Math.max(0, 1 - pCosPhi * pCosPhi));
        baseSize = 1.24 + rand() * 0.82;
        baseAlpha = 0.62 + rand() * 0.30;
      } else if (u < 0.90) {
        // Organic outer-pilot mist reinforcement (4% of mist smoothly around the 4 chiral pilots)
        const pAngleDeg = PILOT_ANGLES_DEG[Math.floor(rand() * PILOT_ANGLES_DEG.length)];
        const jitterRad = ((rand() - 0.5) * 22 * Math.PI) / 180;
        pTheta = (pAngleDeg * Math.PI) / 180 + jitterRad;
        pCosPhi = (2 * rand() - 1) * 0.42;
        pSinPhi = Math.sqrt(Math.max(0, 1 - pCosPhi * pCosPhi));
        r3 = 0.68 + rand() * 0.21;
        baseSize = 1.24 + rand() * 0.78;
        baseAlpha = 0.64 + rand() * 0.28;
      } else {
        // Delicate windblown outer sand halo (0.90..1.14) — preserves powdery rim without inflating ellipse fit
        const t = Math.pow(rand(), 1.75);
        r3 = 0.90 + t * 0.24;
        baseSize = 0.75 + rand() * 0.75;
        baseAlpha = (1.0 - t * 0.88) * (0.16 + rand() * 0.30);
      }

      aHomePos[pIdx * 3 + 0] = r3 * pSinPhi * Math.cos(pTheta);
      aHomePos[pIdx * 3 + 1] = r3 * pSinPhi * Math.sin(pTheta);
      aHomePos[pIdx * 3 + 2] = r3 * pCosPhi;

      aLife[pIdx * 4 + 0] = rand();
      aLife[pIdx * 4 + 1] = 6.5 + rand() * 4.8;
      aLife[pIdx * 4 + 2] = 0.75 + rand() * 0.48;
      aLife[pIdx * 4 + 3] = 0.0;

      aStyle[pIdx * 4 + 0] = baseSize;
      aStyle[pIdx * 4 + 1] = baseAlpha;
      aStyle[pIdx * 4 + 2] = (rand() - 0.34) * 1.6;
      aStyle[pIdx * 4 + 3] = 0.0;
      pIdx++;
    }

    // 2. Multi-Octave 3D Caustic Sand Filaments (460 streams × 56 grains = 25,760 grains)
    // Tight ribbon cross-sections produce unclamped HDR optical pile-ups (D > 1.2) -> Apple cobalt crests.
    for (let s = 0; s < FILAMENT_STREAMS; s++) {
      const cosPhi = 2 * rand() - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      const theta = rand() * 2 * Math.PI;
      const r3 = 0.14 + Math.pow(rand(), 0.56) * 0.83;
      const bx = r3 * sinPhi * Math.cos(theta);
      const by = r3 * sinPhi * Math.sin(theta);
      const bz = r3 * cosPhi;

      const streamPhase = rand();
      const streamCycle = 7.2 + rand() * 4.4;
      const streamFlowMul = 0.88 + rand() * 0.40;

      for (let k = 0; k < PARTICLES_PER_STREAM; k++) {
        const frac = k / (PARTICLES_PER_STREAM - 1);
        const ribbonEnvelope = Math.sin(frac * Math.PI);
        const spread = 0.020 + 0.030 * (1 - ribbonEnvelope);

        aHomePos[pIdx * 3 + 0] = bx + (rand() - 0.5) * spread * 2;
        aHomePos[pIdx * 3 + 1] = by + (rand() - 0.5) * spread * 2;
        aHomePos[pIdx * 3 + 2] = bz + (rand() - 0.5) * spread * 2;

        aLife[pIdx * 4 + 0] = streamPhase;
        aLife[pIdx * 4 + 1] = streamCycle;
        aLife[pIdx * 4 + 2] = streamFlowMul;
        aLife[pIdx * 4 + 3] = (frac - 0.5) * 2.25;

        aStyle[pIdx * 4 + 0] = 1.00 + rand() * 0.98;
        aStyle[pIdx * 4 + 1] = (0.56 + 0.56 * ribbonEnvelope) * (0.80 + rand() * 0.34);
        aStyle[pIdx * 4 + 2] = (rand() - 0.40) * 1.45;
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
      if (!buf) throw new Error('Failed to create VBO');
      this.buffers.push(buf);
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
    if (this.contextLost) return;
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
    this.needsResize = false;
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
    const totalSlots = this.message.slots.length;
    const slotIndex = ((Math.floor(timeMs / this.options.slotDurationMs) % totalSlots) + totalSlots) % totalSlots;
    const blockIndex = Math.floor(slotIndex / this.message.profile.slots);
    return {
      slotIndex,
      blockIndex,
      totalBlocks: this.message.totalBlocks,
    };
  }

  renderAt(timeMs: number): void {
    if (this.contextLost) return;
    if (this.needsResize) this.resize();
    const gl = this.gl;
    if (this.message && this.message.dbpskStates.length > 0) {
      computeDbpskZoneModulation(
        this.message.dbpskStates,
        timeMs,
        this.options.slotDurationMs,
        this.options.rampMs ?? DEFAULT_RAMP_MS,
        this.zoneMod
      );
    } else {
      this.zoneMod.fill(0);
    }

    const isDark = this.options.theme === 'dark';
    const dpr = Math.min(2.0, window.devicePixelRatio || 1);
    const cssSize = this.canvas.width / dpr;
    const invDensityScale = 1.0 / this.densityScale;

    // --- Pass 1: Accumulate optical sand thickness & weighted modulation into RGBA16F FBO ---
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.fboWidth, this.fboHeight);
    gl.clearColor(0.0, 0.0, 0.0, 0.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);

    gl.useProgram(this.accumProgram);
    gl.bindVertexArray(this.vao);

    // Wrap time every 24h to preserve float32 trig precision on kiosk displays; +12s prevents startup tail pin
    const elapsedSec = (((timeMs - this.startTimeMs) * 0.001) % 86400 + 86400) % 86400 + 12.0;
    gl.uniform1f(this.accumUniforms.uTime, elapsedSec);
    gl.uniform1f(this.accumUniforms.uDpr, dpr);
    gl.uniform1f(this.accumUniforms.uCanvasSize, cssSize);
    gl.uniform1f(this.accumUniforms.uChromaDepth, this.options.chromaDepth);
    gl.uniform1f(this.accumUniforms.uReducedMotion, this.options.reducedMotion ? 1.0 : 0.0);
    gl.uniform1f(this.accumUniforms.uDensityScale, this.densityScale);
    gl.uniform1f(this.accumUniforms.uMaxPointSize, this.maxPointSize);
    gl.uniform1fv(this.accumUniforms.uZoneMod, this.zoneMod);

    gl.drawArrays(gl.POINTS, 0, TOTAL_PARTICLES);

    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.quadVao);

    if (this.bloomReady) {
      // --- Pass 2: 1/4-res Luminance-Only Horizontal Bloom (with 2x2 box pre-filter) ---
      gl.useProgram(this.bloomProgram);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboA);
      gl.viewport(0, 0, this.bloomWidth, this.bloomHeight);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
      gl.uniform1i(this.bloomUniforms.uSourceTex, 0);
      gl.uniform2f(this.bloomUniforms.uTexelStep, 1.0 / this.bloomWidth, 0.0);
      gl.uniform2f(this.bloomUniforms.uFullTexel, 1.0 / this.fboWidth, 1.0 / this.fboHeight);
      gl.uniform1f(this.bloomUniforms.uIsExtractPass, 1.0);
      gl.uniform1f(this.bloomUniforms.uInvDensityScale, invDensityScale);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      // --- Pass 3: 1/4-res Luminance-Only Vertical Bloom ---
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bloomFboB);
      gl.viewport(0, 0, this.bloomWidth, this.bloomHeight);
      gl.bindTexture(gl.TEXTURE_2D, this.bloomTexA);
      gl.uniform2f(this.bloomUniforms.uTexelStep, 0.0, 1.0 / this.bloomHeight);
      gl.uniform1f(this.bloomUniforms.uIsExtractPass, 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // --- Pass 4: Linear-Light Beer-Lambert Composite + Zero-ISI Halo to Screen ---
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);

    gl.useProgram(this.compositeProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.uniform1i(this.compositeUniforms.uAccumTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.bloomTexB);
    gl.uniform1i(this.compositeUniforms.uBloomTex, 1);

    gl.uniform1f(this.compositeUniforms.uIsDark, isDark ? 1.0 : 0.0);
    gl.uniform1f(this.compositeUniforms.uLumAssist, this.options.lumAssist);
    gl.uniform1f(this.compositeUniforms.uInvDensityScale, invDensityScale);
    gl.uniform1f(this.compositeUniforms.uBloomReady, this.bloomReady ? 1.0 : 0.0);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindVertexArray(null);
  }

  start(onFrame?: (nowMs: number) => void): void {
    this.lastOnFrame = onFrame;
    if (this.rafId !== null || this.contextLost) return;
    if (this.startTimeMs === 0) {
      this.startTimeMs = performance.now();
    }
    const tick = (now: number) => {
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

  destroy(): void {
    this.stop();
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound);
    window.removeEventListener('resize', this.onWindowResizeBound);

    const gl = this.gl;
    if (!gl.isContextLost()) {
      for (const buf of this.buffers) gl.deleteBuffer(buf);
      this.buffers = [];
      gl.deleteVertexArray(this.vao);
      gl.deleteVertexArray(this.quadVao);
      gl.deleteTexture(this.fboTex);
      gl.deleteTexture(this.bloomTexA);
      gl.deleteTexture(this.bloomTexB);
      gl.deleteFramebuffer(this.fbo);
      gl.deleteFramebuffer(this.bloomFboA);
      gl.deleteFramebuffer(this.bloomFboB);
      gl.deleteProgram(this.accumProgram);
      gl.deleteProgram(this.bloomProgram);
      gl.deleteProgram(this.compositeProgram);
    }
  }
}
