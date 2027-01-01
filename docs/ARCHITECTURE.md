# Particle Cloud Code — Architecture Specification (v2)

## 1. Design Goals & Constraints
- **Visual Fidelity**: Faithfully reproduce Apple Quick Start's organic 3D swirling blue particle orb with **zero visible QR finder squares, rings, or borders**.
- **Arbitrary Payload + Long Text**: Encode arbitrary UTF-8 strings and URLs from short tokens (1 block, ~1.6 s) up to multi-kilobyte long text (up to 255 blocks with automatic `deflate-raw` compression).
- **Cross-Platform Mobile Web**: Decode reliably on iOS Safari and Android Chrome via WebRTC `getUserMedia` (30 fps, unlocked AE/AWB/AF) without requiring 120 Hz displays or native `ImageCapture` hardware locks.
- **WCAG 2.2 Safety**: Strictly avoid visible 5–10 Hz luminance strobing ($\Delta L \ll 0.10$) and support `prefers-reduced-motion: reduce`.

## 2. Spatial Layout (28 Polar Zones)
All sectors maintain $\ge 30^\circ$ angular width to tolerate up to $30^\circ$ perspective tilt and residual glare drift:
- **Inner Ring (Ring 0)**: $r \in [0.14, 0.42]$, **4 sectors** ($90^\circ$ each) → 4 data zones (`d0..d3`).
- **Mid Ring (Ring 1)**: $r \in [0.44, 0.70]$, **12 sectors** ($30^\circ$ each) → **4 asymmetric pilot beacons** at sectors `0, 2, 5, 9` (`[0°, 60°, 150°, 270°]`, cyclic gaps `60°, 90°, 120°, 90°` — uniquely locks $0^\circ\text{--}360^\circ$) + 8 data zones (`d4..d11`).
- **Outer Ring (Ring 2)**: $r \in [0.72, 0.94]$, **12 sectors** ($30^\circ$ each) → 12 data zones (`d12..d23`).
- **Total**: **24 data zones** (3 bytes/slot) + **4 pilot zones** = **28 zones**.

## 3. Iso-Luminant Chrominance Modulation
- Base Apple Blue: `#007AFF` ($Y_{\text{sRGB}} = 0.2114$).
- Iso-Luminant Cyan: `#0089B4` ($Y_{\text{sRGB}} = 0.2119$, $\Delta Y = +0.0005$, $\Delta u'v' = 0.1030$).
- **Manchester Differential @ 5.0 slots/s** (half-slot = `100 ms`, cosine-ramped over `16.7 ms`):
  - Bit `1`: first half `+1` (`#007AFF` shift), second half `-1` (`#0089B4` shift).
  - Bit `0`: first half `-1`, second half `+1`.
  - Pilots oscillate with a fixed `+1 / -1` clock signature (`[+1, -1]` every slot, with Slot 0 inverted or tagged by cyclic RS search) to provide both phase/clock lock and 360° orientation lock in the `B - G` temporal difference map.
- Optional tunable luminance assist (`0%..4%`, strictly below WCAG 2.2 `10%` threshold) for extreme Night Shift / low-SNR environments.

## 4. Two-Layer WebGL2 Particle Cloud (Zero Self-Noise)
- **Total**: 3,600 particles, canvas DPR capped at `2.0`.
- **Carrier Layer (2,520 particles = 90/zone)**: Each particle is bound to a fixed polar zone `(r, θ)` with bounded 3D Curl-like swirl inside its zone (`dN_z/dt = 0`, zero shot-noise flux).
- **Decorative Swirl Layer (1,080 particles)**: Free-flowing multi-depth bokeh particles and delicate outer halo scatter, unmodulated.

## 5. Multi-Block Superframe Protocol (`RS(24, 16)`)
Each superframe spans **8 slots = 24 bytes** (`1.60 s` @ 5 slots/s):
- **Byte 0**: `[Flags:2b (0=raw, 1=deflate-raw) | MsgID:2b (0..3) | ChunkLen:4b (1..11)]`
- **Byte 1**: `BlockIndex` (`0..254`)
- **Byte 2**: `TotalBlocks` (`1..255`)
- **Bytes 3..13**: `Payload` (11 bytes, zero-padded after `ChunkLen`)
- **Bytes 14..15**: `CRC-16/CCITT-FALSE` over Bytes `0..13`
- **Bytes 16..23**: `8 bytes` Reed-Solomon parity over `GF(2⁸)` (`poly=0x11D`), correcting up to 4 corrupted bytes per superframe.
- **Cyclic Carousel**: Continuous loop `Block 0 .. N-1`. Receiver tests all 8 circular slot alignments per incoming slot using `RS(24,16) + CRC-16` (false-positive rate $< 10^{-9}$), requiring zero sync preamble.

## 6. Mobile Web CV Pipeline
1. Main thread `requestVideoFrameCallback` captures real `captureTime`, crops viewfinder ROI onto a single `128×128` Canvas (`{ willReadFrequently: true }`), transfers `ImageData.data.buffer` zero-copy to a dedicated Web Worker.
2. Worker computes glare-masked (`Y <= 240`) blue-contrast weights → `2×2` covariance ellipse `(cx, cy, a, b, φ)` → affine unwarp to canonical unit disk.
3. Polar oversampling (`72` angular bins = `5°` resolution) on the pilot ring → temporal matched filter → 1D circular cross-correlation (`5,184` MACs, `< 0.05 ms`) → 360° rotation lock `θ₀`.
4. 24-zone pooled `B - G` vector normalized by frame energy → Manchester differential demodulation → cyclic `RS(24,16)` + `CRC-16` → multi-block reassembly & decompression.
