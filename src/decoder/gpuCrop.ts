/**
 * Camera frame -> small square crop, on the GPU.
 *
 * The video is uploaded straight into a texture, which avoids the slow Canvas2D read-back on iOS.
 * Each output pixel averages all video pixels it covers in linear light: that is how a smaller
 * camera would have seen them, and it keeps R - G free of reflections (see polar.ts).
 *
 * Ellipse search and colour reading both use this one crop, so they always agree on the geometry.
 */

const VERTEX_SRC = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2(float((gl_VertexID & 1) << 2) - 1.0, float((gl_VertexID & 2) << 1) - 1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

// Row order: video row 0 is v = 0 (no Y flip on upload) and readPixels returns v = 0 first.
const CROP_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform highp sampler2D uVideo;
uniform vec4 uCrop;      // x, y, width, height in video UV
uniform vec2 uCell;      // size of one output pixel in video UV
uniform int uTaps;       // taps per axis
out vec4 fragColor;

vec3 toLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}
vec3 toSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(max(c, 1e-6), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec2 center = uCrop.xy + vUv * uCrop.zw;
  vec3 sum = vec3(0.0);
  float n = float(uTaps);
  for (int j = 0; j < uTaps; j++) {
    for (int i = 0; i < uTaps; i++) {
      vec2 offset = (vec2(float(i), float(j)) + 0.5) / n - 0.5;
      sum += toLinear(texture(uVideo, center + offset * uCell).rgb);
    }
  }
  fragColor = vec4(toSrgb(sum / (n * n)), 1.0);
}
`;

const MAX_TAPS = 6;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`crop shader: ${gl.getShaderInfoLog(shader)}`);
  }
  return shader;
}

export class GpuCropper {
  private readonly canvas = document.createElement('canvas');
  private readonly gl: WebGL2RenderingContext;
  private video: WebGLTexture | null = null;
  private target: WebGLFramebuffer | null = null;
  private lost = false;

  /** Throws when WebGL2 is unavailable. */
  constructor(private readonly size: number) {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is unavailable');
    this.gl = gl;
    this.canvas.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault();
      this.lost = true;
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      try {
        this.init();
        this.lost = false;
      } catch {
        // Stay on the Canvas2D fallback.
      }
    });
    this.init();
  }

  private locate!: (name: string) => WebGLUniformLocation | null;

  private init(): void {
    const { gl, size } = this;
    const program = gl.createProgram()!;
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SRC));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, CROP_SRC));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`crop program: ${gl.getProgramInfoLog(program)}`);
    }
    const locations = new Map<string, WebGLUniformLocation | null>();
    this.locate = (name) => {
      if (!locations.has(name)) locations.set(name, gl.getUniformLocation(program, name));
      return locations.get(name)!;
    };

    const texture = (filter: number): WebGLTexture => {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };
    const output = texture(gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.target = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, output, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('crop framebuffer is incomplete');
    }
    this.video = texture(gl.LINEAR);

    // This context does nothing else, so all state can stay bound.
    gl.bindVertexArray(gl.createVertexArray());
    gl.useProgram(program);
    gl.uniform1i(this.locate('uVideo'), 0);
    gl.viewport(0, 0, size, size);
  }

  /** RGBA crop of the centred square of the current video frame, or null when the GPU is gone. */
  capture(video: HTMLVideoElement): Uint8ClampedArray | null {
    const { gl, size } = this;
    const { videoWidth: w, videoHeight: h } = video;
    if (this.lost || gl.isContextLost() || w === 0 || h === 0) return null;
    gl.bindTexture(gl.TEXTURE_2D, this.video);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

    const side = Math.min(w, h);
    gl.uniform4f(this.locate('uCrop'), (w - side) / 2 / w, (h - side) / 2 / h, side / w, side / h);
    gl.uniform2f(this.locate('uCell'), side / w / size, side / h / size);
    // Bilinear taps cover two video pixels each.
    const taps = Math.ceil(side / size / 2);
    gl.uniform1i(this.locate('uTaps'), Math.max(1, Math.min(MAX_TAPS, taps)));
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const out = new Uint8ClampedArray(size * size * 4);
    gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return gl.isContextLost() ? null : out;
  }

  destroy(): void {
    this.lost = true;
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
