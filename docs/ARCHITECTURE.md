# Particle Cloud Code — Architecture Specification (v5.0)

## 1. Design Goals & Constraints
- **Visual Fidelity**: Faithfully reproduce Apple Quick Start's organic 3D swirling blue particle orb with **zero visible QR finder squares, rings, or borders**, using unclamped `RGBA16F` Beer-Lambert optical accumulation, curl-noise caustic filaments, and luminance-only atmospheric bloom.
- **Fast Arbitrary Payload + Long Text**: Decode short 16 B tokens in `~0.93 s` (`< 1.0 s` at 60 fps) and arbitrary UTF-8 strings / URLs up to 64 blocks (`1,792 B` raw, larger with `deflate-raw` compression) via continuous cyclic carousel transmission.
- **Cross-Platform Mobile Web**: Decode reliably on iOS Safari and Android Chrome via WebRTC `getUserMedia` (30 fps, unlocked AE/AWB/AF) without requiring 120 Hz displays or native `ImageCapture` hardware locks.
- **WCAG 2.2 Safety**: Strictly maintain linear-light iso-luminance ($\Delta Y \le 0.0005$ on `MID`, $\Delta Y = -0.0001$ on `DEEP`) and honor `prefers-reduced-motion: reduce`.

## 2. Spatial Layout (36 Contiguous Polar Zones)
Contiguous from center to rim (zero hollow center, zero concentric gaps; `src/core/zones.ts`):
- **Inner Ring (Ring 0)**: $r \in [0.00, 0.36]$, **4 sectors** ($90^\circ$ each) → 4 data zones (`0..3`).
- **Mid Ring (Ring 1)**: $r \in [0.36, 0.66]$, **12 sectors** ($30^\circ$ each) → 12 data zones (`4..15`).
- **Outer Ring (Ring 2)**: $r \in [0.66, 0.96]$, **20 sectors** ($18^\circ$ each) → 16 data zones + **4 outer chiral pilot beacons** at sector indices `[0, 3, 7, 12]` (`[0°, 54°, 126°, 216°]`, $r_{\text{center}} = 0.81$, cyclic gaps `54°, 72°, 90°, 144°` — uniquely locks $0^\circ\text{--}360^\circ$ at maximum lever arm for rotation and projective tilt estimation).
- **Total**: **32 data zones** (4 bytes/slot) + **4 outer pilot zones** = **36 zones**.

## 3. Linear-Light Iso-Luminant DBPSK Modulation
Audited sRGB-gamut color pairs maximizing RGGB Bayer $R + 2G$ photodiode energy (`src/core/modem.ts`):
- **`MID` (continuous mist floor)**: `#83AEFC` ($+1$) ↔ `#2BB9FB` ($-1$), $\Delta Y = +0.0005$, $\Delta L^* = +0.035$, `99.8%` Bayer $R + 2G$.
- **`DEEP` (caustic stacked ridges)**: `#6081F3` ($+1$) ↔ `#008AF3` ($-1$), $\Delta Y = -0.0001$, $\Delta L^* = -0.010$, `+98.0%` linear $\Delta(R - G)$ vs v4.2, `100.0%` Bayer $R + 2G$.
- **1 bit/zone DBPSK** with smooth $C^1$ raised-cosine edge ramp (`16.7 ms`):
  - **Standard 30 fps Safe Profile**: `100.0 ms` slot (`10.0 slots/s`, `5.0 Hz` pilot, `3.0 frames/slot` @ 30 fps).
  - **High-Speed 60 fps Profile**: `66.7 ms` slot (`15.0 slots/s`, `7.5 Hz` pilot, `4.0 frames/slot` @ 60 fps).
  - **Conservative Fallback Profile**: `125.0 ms` slot (`8.0 slots/s`, `4.0 Hz` pilot).
  - Data bit `1` flips zone polarity (`curr = -prev`); data bit `0` holds polarity (`curr = prev`). Odd-parity carousels automatically double to `2*N` DBPSK states so wrap-around remains 100% phase-continuous.
  - Outer pilots alternate `+1 / -1` every slot with raised-cosine transitions.
  - Optional tunable luminance assist (`0%..4%`, strictly below WCAG 2.2 `10%` threshold).

## 4. Four-Pass HDR WebGL2 Particle Cloud (`src/renderer/particleOrb.ts`)
- **Total**: **49,760 micro-particles** (`24,000` continuous mist floor + `25,760` multi-octave 3D curl-noise caustic filaments = `460 × 56`), canvas DPR capped at `2.0`, `drawingBufferColorSpace = 'srgb'`.
- **Pass 1 (`RGBA16F` FBO, additive `ONE, ONE`)**: Probes `EXT_color_buffer_float` / `EXT_color_buffer_half_float` + `FRAMEBUFFER_COMPLETE`, falling back automatically to `0.22×`-scaled `RGBA8`. Stores `(d*t, d*(1-t), d*glint, d)` for unclamped modulation recovery $t = R / (R + G)$.
- **Pass 2 & Pass 3 (1/4-Res Luminance-Only Separable Gaussian Bloom)**: Blurs only scalar optical density & glint ($\sigma_q = 1.8\text{ px}$), producing Apple's atmospheric halo with **0% cross-zone chromatic ISI**.
- **Pass 4 (Linear-Light Beer-Lambert Composite)**: Maps accumulated optical thickness $D$ onto the audited `MID` → `DEEP` pairs over `#FFFFFF` (Light Mode) or luminance-compressed additive composition over `#000000` (Dark Mode).

## 5. v5 Multi-Block Superframe Protocol & FEC (`src/core/protocol.ts`, `rs.ts`, `crc24.ts`)
Two Reed-Solomon profiles over $\text{GF}(2^8)$ (`poly = 0x11D`), each with diagonal time-zone interleaving across slots:
- **Short Profile (`RS(32, 22)`, 8 slots = `0.80 s` @ 30 fps / `0.53 s` @ 60 fps)**:
  - `3 B` header + up to `16 B` payload + `3 B` `CRC-24` + `10 B` RS parity ($t = 5$ byte errors / up to `10` known erasures).
- **Standard Profile (`RS(48, 34)`, 12 slots = `1.20 s` @ 30 fps / `0.80 s` @ 60 fps)**:
  - `3 B` header + up to `28 B` payload + `3 B` `CRC-24` + `14 B` RS parity ($t = 7$ byte errors / up to `14` known erasures).
  - Supports automatic `deflate-raw` compression and up to `64` data blocks (`1,792 B` raw). For payloads $\ge 3$ blocks, appends **`3+1` systematic XOR parity blocks** for unordered block recovery without waiting for a full carousel repeat.
- **3-Byte v5 Wire-Version Header**:
  - `Byte 0`: `[WireVersion:2b (1=v5) | Profile:1b (0=short, 1=standard) | Flags:1b (0=raw, 1=deflate-raw) | IsParity:1b | MsgID:2b | ChunkLen[4]:1b]`
  - `Byte 1`: `[ChunkLen[3:0]:4b | BlockIndex[5:2]:4b]`
  - `Byte 2`: `[BlockIndex[1:0]:2b | TotalBlocksMinus1:6b (1..64)]`
- **Error Detection & Soft Decoding**:
  - **RFC 4880 `CRC-24`** (`poly = 0x864CFB`, `init = 0xB704CE`, check vector `"123456789" -> 0x21CF02`).
  - **Forney GMD Erasure RS** (`rsDecodeWithErasures`, capped at $e \le n_{\text{sym}} - 2$ and gated by `pilotLocked`) + **Locked-Shift Chase-6** (`64` patterns on the locked cyclic shift only), achieving **0 false accepts** across 6,000 continuous noise slots (10-minute synthetic stress test).

## 6. GPU/CPU CV Decoder Pipeline (`src/main.ts`, `src/decoder/`)
1. **Zero-Stall Capture (`main.ts`, `glUnwarp.ts`)**: `requestVideoFrameCallback` extracts monotonic `captureTime ?? presentationTime` and tracks `presentedFrames` for drop detection. Once ellipse geometry locks, 5 of 6 frames upload `<video>` directly into a **texture-backed `120×12` RGBA8 polar-unwarp FBO (`5,760 B`)** (3° angular bins = exact `30 / 10 / 6` bins/sector across Rings 0/1/2) read via double-buffered `PIXEL_PACK_BUFFER` + `fenceSync` (fallback: direct FBO `readPixels`), refreshing full `128×128` conic geometry every 6th frame.
2. **Zero-GC Robust Estimation (`cvPipeline.ts`, `worker.ts`)**: Preallocated ring/scratch buffers (`MAX_FRAME_BUFFER = 72` for up to 120 fps ProMotion) run 1-pass **Median + MAD + Tukey Biweight** per angular bin with soft-glare core exclusion and pilot-referenced glare-washout LLR erasure scaling.
3. **2-Stage Hybrid Projective Rectification & Decoupled Tracking (`geometry.ts`, `tracker.ts`)**:
   - *Stage A*: **Halir & Flusser (1998)** partitioned conic fit + Sampson IRLS refinement on orb boundary pixels.
   - *Stage B*: Joint projective boost (`projK`) search over the outer conic and 4 chiral outer pilots (`r = 0.81`).
   - Constant-velocity geometry Kalman filter (`[cx, cy, a, b, φ, projK]`) decoupled from an unwrapped integer-$\pi$ 2-state PLL (`[phase, omega]`), plus bounded rolling-shutter phase compensation and 4-slot coherent complex pilot DFT.
4. **DC-Free DBPSK Demodulation & Carousel Assembly**: Per-zone adaptive flip-envelope thresholding (`|curr - prev| - localHalfStep`) with valid-pixel and glare-washout LLR weighting feeds `CarouselAssembler`, which dynamically switches between `short` and `standard` profiles without lockout.
