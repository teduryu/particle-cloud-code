# particle-cloud-code v5.0 (Rev.2) Overhaul Plan

* **Repository**: `teduryu/particle-cloud-code`

* **Baseline Audited**: `feat/initial-implementation` @ `755bb81` (v4.2, 2027-01-02)

* **Target Release**: v5.0 (`Indistinguishable & Instant`)

* **Date**: 2027-01-02

* **Status**: Audited & Approved Specification (Rev.2 — Post 3-Track Technical Audit)

## 1. Executive Summary & Design Goals

`particle-cloud-code` v4.2 (`755bb81`) already achieves real-iPhone Safari camera decoding using a 48,000-particle two-pass Beer-Lambert renderer (`RGBA8` FBO), `200 ms` slots (`1.6 s`/block), `2.5 Hz`/`5.0 Hz` raised-sine modulation, and Chase-4 soft-decision `RS(24,16)`. However, comprehensive literature research (Apple patents, iOS `VisualPairing.framework` internals, and Screen-to-Camera OCC papers) combined with a 3-track technical audit (WebGL2/Color Science, OCC Modulation/FEC, and Projective Geometry/iOS Safari Systems) revealed why v4.2 remains visually distinguishable from Apple Quick Start and slow/fragile under real-world capture:

1. **Perceptual & Visual Gaps**: `RGBA8` FBO saturation clamps overlapping filament cores (`>5` grains), uniform spherical containment (`mix(r3, r0, 0.48)`) lacks Apple's airy white-space-rich interior and caustic swirling crests, `DEEP` color modulation puts 69.9% of its energy into the low-SNR Blue channel, and `2.5–5.0 Hz` sits directly inside the peak human chromatic flicker sensitivity band.

2. **Speed & Physical-Layer Gaps**: Manchester-style full-cycle slots (`200 ms` = two `100 ms` halves) halve throughput unnecessarily (`4.8–6.4 s` for a 43 B URL), and lack of diagonal interleaving turns any 2-slot burst into a full carousel wait.

3. **CV & iOS Safari Pipeline Gaps**: Main-thread `128×128` `ctx.getImageData()` causes GPU-to-CPU stalls and per-frame `Float32Array` GC jitter; 2D affine unwarping fails under `>20°` perspective tilt; raw white-clip masking (`>246`) leaks soft specular glare; and `b-r` thresholding degrades under Night Shift / AWB drift.

### Target KPIs (v5.0 Rev.2)

| Metric | v4.2 Baseline (`755bb81`) | v5.0 Rev.2 Target | 
| ----- | ----- | ----- | 
| **Visual Fidelity** | Clamped `RGBA8` sand, visible slow pulse, no bloom/DoF | Unclamped `RGBA16F` Beer-Lambert, caustic curl filaments, luminance-only halo, strictly iso-luminant ($\Delta Y \le 0.0005$ on `MID`) | 
| **Time-to-First-Decode (16 B payload, 30 fps)** | `3.20 s` | **`0.80 s`** (4.0× faster; `0.53 s` @ 60 fps) | 
| **Time-to-First-Decode (45 B URL, 30 fps)** | `4.80–6.40 s` | **`1.20–2.40 s`** (2.7–4.0× faster; `1.07–1.60 s` @ 60 fps) | 
| **Perspective Tilt Tolerance** | `< 20°` (affine only) | **`> 30°`** (`> 95%` decode success via hybrid conic+pilot homography) | 
| **Main-Thread Camera Frame Cost (iOS Safari)** | `getImageData` + 12+ typed-array allocs/frame | **`< 2.0 ms/frame`** (texture-backed `72×12` polar FBO, zero-GC Worker) | 
| **False-Accept Rate (10 min noise / chase trials)** | Elevated risk under `CRC-16` + Chase expansion | **0 false accepts** (`CRC-24` + locked-shift Chase-6 gating) | 

## 2. Literature, Patent & Baseline Audit Grounding

### 2.1 Apple Optical Pairing Patents & iOS Internals

* **Apple Patent Family**: [US9022291B1](https://patents.google.com/patent/US9022291B1/en), [US9022292B1](https://patents.google.com/patent/US9022292B1/en), and `US9268985B2` (*Invisible optical label for transmitting information between computing devices*, Rudolph van der Merwe & Samuel G. Noble, Apple Inc., priority `2014-07-24`, active through `2034-07-24`).

  * Core principle: Constant-luminance temporal chrominance opposition at `≥60 fps` display refresh captured asynchronously (`20–40 fps`, e.g., `35 fps`), reconstructed via temporal averaging, background subtraction, YCbCr conversion, and chroma-plane quadrant integration.

* **iOS Runtime Internals**: `/System/Library/PrivateFrameworks/VisualPairing.framework` (`VPPresenterView`, `VPScannerView`, `VPScannerViewController`, `VPScannerProxCardViewController`), linked by `PASViewService` and `NewDeviceSetupUIService`, and analyzed in [insidegui/VisualPairingHack](https://github.com/insidegui/VisualPairingHack) and [seemoo-lab/magiccode](https://github.com/seemoo-lab/magiccode) (NDSS 2027 artifact).

### 2.2 Screen-to-Camera OCC & Psychophysics Literature

* **Human Chromatic vs. Luminance CFF**: Achromatic luminance CFF is `40–60 Hz`, whereas isoluminant chromatic sensitivity drops sharply above `16–25 Hz` ([Patterson Gentile et al., *J. Neurosci.*, 2024](https://pmc.ncbi.nlm.nih.gov/articles/PMC11112647/); [Jiang, Zhou & He, *Nature Neuroscience*, 2007](https://pubmed.ncbi.nlm.nih.gov/17396122/)). Crucially, `12–15 Hz` is **still below** the `~25 Hz` chromatic CFF, so imperceptibility must rely on strict iso-luminance ($\Delta L^* \approx 0$), bounded $\Delta E_{00}$, and smooth temporal shaping—not carrier frequency alone.

* **RGGB Bayer Sensor Asymmetry**: Smartphone CMOS sensors allocate 50% photodiodes to Green, 25% Red, and 25% Blue; pure Blue modulation degrades to `0.109–0.213` BER at `88–98 cm` while Red/Green maintain `0` BER ([MDPI Photonics 2024 Survey](https://www.mdpi.com/2304-6732/11/11/1000)).

* **Inter-Frame Motion Filtering**: [PassiveCam (arXiv:2403.16185, 2024)](https://arxiv.org/html/2403.16185v1) demonstrated that handheld camera tremor expands 95% decode latency from `267 ms` to `1,737 ms`, while a lightweight inter-frame motion filter pulls it back down to `372 ms` (`4.6×` gain).

* **WebKit iOS Safari Constraints**: Safari on iOS does **not** implement `ImageCapture` manual exposure/focus/WB locks, and reading pixels from the **default canvas framebuffer** triggers slow row-by-row `IOSurfaceClientLock`/`Unlock` (`6.07 ms` on iPhone 12), whereas reading from a **texture-backed FBO** drops to `<0.5 ms` ([WebKit Bug 235002](https://bugs.webkit.org/show_bug.cgi?id=235002)).

### 2.3 Key Corrections Applied in Rev.2 (Post-Audit Resolution)

| Audit ID | Severity | Rejected Rev.1 Proposal | Verified Mathematical / WebKit Proof | Rev.2 Resolution | 
| ----- | ----- | ----- | ----- | ----- | 
| **A-01** | CRITICAL | Scalar carrier-phase DQPSK in `66.7 ms` @ 30 fps | 4-phase 1D sine demodulation requires `≥3–4` samples/cycle (`100–133 ms` min @ 30 fps); impossible in 2 frames | **1 bit/zone DBPSK** at `100.0 ms` + **32 data zones** (eliminates Manchester 2× tax cleanly) | 
| **A-02** | CRITICAL | `66.7 ms` slot + 60 Hz 4-step encoding @ 30 fps | Indoor `33.3 ms` exposure + RS skew collapses `P(≥1 pure frame)` to `0.400`; 60 Hz 4-step (`15 Hz`) hits 30 fps Nyquist with `-46 dB` to total nulls (`33–100 s` beats) | **`100.0 ms` slot** (`P(≥1 pure) = 1.000`) for 30 fps; `66.7 ms` isolated to 60 fps profile; drop 60 Hz step encoding | 
| **A-03** | CRITICAL | 8-DOF projective homography $H$ from 1 ellipse (5 DOF) & `r=0.53` pilots | Underdetermined by 3 DOF; projected circle center shifts `10.1–21.7% R` at `15–60°` tilt; `r=0.53` 4-pilot DLT has $\kappa = 14.30$ (`11.67% R` p95 outer error) | **Halir & Flusser (1998)** conic fit + **outer chiral pilots (`r = 0.82–0.85`,** $\kappa \approx 3$**)** + 2-stage constrained homography | 
| **A-04** | CRITICAL | Single-pass WebGL2 `28×4` FBO computing Tukey IRLS | Tukey biweight requires per-zone Median + MAD + iterative reweighting (impossible in 1 fragment pass) | GPU warps to **`72×12` RGBA8 texture-backed FBO (`3.4 KB`)**; Worker runs zero-GC 1-pass Median+MAD+Tukey (`<0.05 ms`) | 
| **A-05** | CRITICAL | Per-frame spatial DC subtraction across all 28 zones | Unbalanced data (20 ones, 4 zeros) creates `+0.571` spatial DC bias, crushing `+1` margin by `-57.1%` | Estimate AWB DC strictly from **balanced `+1/-1` pilot pairs** or multi-frame temporal EMA | 
| **A-06** | CRITICAL | Gate `RGBA16F` on `EXT_float_blend`; raw `display-p3`; shared `MID`/`DEEP` midpoint | `EXT_float_blend` is `RGBA32F`-only; raw `display-p3` shifts `MID_B` by $\Delta E^* = 8.32$; equal `MID`/`DEEP` midpoints force lavender/teal in sRGB | Check `EXT_color_buffer_float`/`half_float` + `FRAMEBUFFER_COMPLETE`; keep **`srgb`**; use verified separate linear-iso-luminant pairs | 
| **A-07** | HIGH | `Chase-6 × 8 shifts` (`512` trials/tick) with `CRC-16` | Raw false-accept probability reaches `0.78%/tick` (`11.1%/s`, `69.0%/10 s`) | Upgrade to **`CRC-24`** (`256×` safer) and gate `Chase-6` to locked shift (`1×`) only | 
| **A-08** | HIGH | Airy `#FFFFFF` Ring 0 holes + 1/4-res RGB bloom (`σ_q ≥ 4 px`) | `50%→20%` coverage cuts Light Mode SNR by `-8.3` to `-17.2 dB`; RGB bloom leaks `14.6–33.3%` chroma ISI | Continuous pastel mist floor ($f \ge 0.70\text{–}0.85$) + **luminance-only bloom** (or RGB cap $\sigma_q \le 2.0\text{ px}$, `≤0.4%` leak) | 
| **A-09** | HIGH | Realistic simulator scheduled after Phase 1 visual overhaul | No quantitative regression gate for SNR, glare, tilt, or AWB before changing shaders/zones | Move **Deterministic Realistic Optical Simulator to Phase 0** | 

## 3. Technical Specification

### 3.1 Visual & WebGL2 Rendering Architecture (`src/renderer/particleOrb.ts`)

#### Offscreen FBO & Extension Detection

* **Primary Pass 1 Target**: `gl.RGBA16F` with additive accumulation `gl.blendFunc(gl.ONE, gl.ONE)`.

* **Runtime Capability Check**:

  1. Probe `gl.getExtension('EXT_color_buffer_float')` (Safari on iOS 15+) or fallback `gl.getExtension('EXT_color_buffer_half_float')` (Safari on iOS 14+). **Do not** require `EXT_float_blend` (which governs `RGBA32F` only).

  2. Attach `RGBA16F` texture and assert `gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE`.

  3. Only if both extensions or completeness fail, fall back to scaled `gl.RGBA8` (scale per-grain density by `0.25` in Pass 1 and multiply by `4.0` in Pass 2).

* **Shader Precision & Filtering**:

  * Explicitly declare `precision highp float; uniform highp sampler2D uAccumTex;` in Pass 2/3 fragment shaders (required for iOS GPU float-texture sampling).

  * Use `gl.LINEAR` texture filtering on `RGBA16F` (core WebGL2 feature).

* **Drawing Buffer Color Space**:

  * Keep `gl.drawingBufferColorSpace = 'srgb'` (default) so Display P3 OLED iPhones and sRGB laptops transmit identical CIE chromaticities. (Future Display P3 expansion must apply an explicit `M_XYZ_TO_P3 * M_SRGB_TO_XYZ` linear matrix transform rather than passing raw sRGB hexes.)

#### Verified Linear-Light Iso-Luminant Color Pairs

All modulation colors are computed in linear light and strictly stay within the Apple Quick Start Sky-Blue / Cobalt gamut while maximizing Bayer `R + 2G` photodiode energy:

| Tier | State `+1` (sRGB) | State `-1` (sRGB) | Linear `+1` `(R, G, B)` | Linear `-1` `(R, G, B)` | $\Delta L^*$ | $\Delta Y$ | Linear $\Delta(R-G)$ | Bayer $R+2G$ Share | 
| ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | 
| **`MID`** | `#83AEFC` | `#2BB9FB` | `(0.2270, 0.4233, 0.9734)` | `(0.0242, 0.4851, 0.9647)` | **`+0.03`** | **`+0.0005`** | **`-0.2647`** (+13.1% vs v4.2) | **`99.8%`** | 
| **`DEEP`** | `#6081F3` | `#008AF3` | `(0.1170, 0.2195, 0.8963)` | `(0.0000, 0.2542, 0.8963)` | `-0.01` | `-0.0001` | **`-0.1516`** (+98.0% vs v4.2) | **`100.0%`** | 

*(Optional deeper-cobalt A/B test candidate for `DEEP`: `#4E75F8 ↔ #007EF8`,* $\Delta(R-G) = -0.1069$*, `100.0%` Bayer* $R+2G$*, clamped at `R=0.0`.)*

#### Two-Layer Decoupled Particle Physics & Zero-ISI Bloom

1. **Layer 1 — Continuous Beer-Lambert Mist Floor (Modulated Carrier)**:

   * Guarantees minimum effective particle coverage $f \ge 0.70\text{–}0.85$ across every polar zone (including Ring 0 `r ∈ [0.00, 0.38]`), bounding Light Mode shot-noise SNR loss to `-2.2` to `-4.6 dB` instead of `-12` to `-23 dB`.

   * Light Mode (`#FFFFFF` background): linear Beer-Lambert absorption `cov = 1.0 - exp(-sigma * D)` composited over pure white.

   * Dark Mode (`#000000` OLED): soft-knee luminance-compressed additive composition (`ACES`/`Reinhard` shoulder) preserving electric cyan core luminance.

2. **Layer 2 — Multi-Octave 3D Curl-Noise Caustic Filaments (Aesthetic Relief)**:

   * Replace uniform radial shell pull (`mix(r3, r0, 0.48)`) with 1 macro vortex + 2 medium curl-noise octaves that concentrate particles into sharp, flowing caustic crests and delicate outer halo dust.

   * Drive the high-contrast filament relief strictly in **density / luminance above the mist floor** while keeping chrominance modulation cleanly coupled to the underlying zone field.

   * Apply subtle `p.z`-dependent depth-of-field bokeh (crisp micro-grains in front `p.z > 0`, soft slightly larger grains in back `p.z < 0`), clamping maximum sprite radius to **`±0.15×` radial zone width** so particles never bleed modulation across zone boundaries.

3. **Pass 3 — Luminance-Only 1/4-Res Separable Bloom**:

   * Extract scalar luminance $Y$ (or unmodulated pastel halo) into a 1/4-res separable 2-pass Gaussian blur and add back gently for Apple's ethereal glow with **0% chromatic ISI**.

   * If RGB bloom is ever toggled in Dark Mode, enforce hard kernel cap $\sigma_q \le 2.0\text{ px}$ (`≤0.4%` out-of-zone leak on a 300 px orb).

4. **UI Micro-Interactions (`index.html`, `src/style.css`)**:

   * Smooth viewfinder ring lock-on pulse (`#0A84FF` → `#34C759`), completion particle-to-checkmark morph transition, and removal of stale v2–v4 comments across `modem.ts`, `zones.ts`, `particleOrb.ts`, and `cvPipeline.ts`.

### 3.2 Physical Layer, 36-Zone Geometry & FEC (`src/core/`)

#### Wire-Format Versioning

* Introduce an explicit **v5 protocol header** (magic/version bits in Byte 0) so v5 decoders fail fast on v4.2 streams (or optionally display a clear version-mismatch hint) instead of silent CRC retries.

#### 36-Zone Polar Layout (`src/core/zones.ts`)

* **Total Zones**: `36` = **`32` data zones (`4 bytes/slot`)** + **`4` chiral pilot zones**.

* **Pilot Relocation (`r = 0.82–0.85` Outer Ring)**:

  * Move the 4 chiral pilots from Ring 1 (`r = 0.53`, DLT $\kappa = 14.30$) to the **outer ring (`rCenter ≈ 0.82–0.85`)** at asymmetric chiral angles (e.g., `[0°, 60°, 150°, 240°]` or `[0°, 75°, 165°, 255°]` — maximizing convex hull area while preserving rotational uniqueness, reducing DLT condition number to $\kappa \approx 3.0\text{–}4.0$).

  * Configure the 4 pilots as **2 positive (`+1`) + 2 negative (`-1`) balanced pairs** alternating on the pilot clock so their instantaneous mean directly measures AWB / Night Shift chromatic DC bias without data leakage.

* **Ring Allocation (36 zones total)**:

  * Ring 0 (`r ∈ [0.00, 0.36]`): `4` data zones (`90°` each).

  * Ring 1 (`r ∈ [0.36, 0.66]`): `12` data zones (`30°` each).

  * Ring 2 (`r ∈ [0.66, 0.96]`): `20` sectors (`18°` each) = `16` data zones + `4` non-adjacent chiral pilots (verify inter-zone blur margin in Phase 0 simulator; fallback if 20 outer sectors bleed at 30 cm: `4 + 14 + 18 = 36`).

#### Modulation & Slot Timing (`src/core/modem.ts`)

* **Standard 30 fps Safe Profile**:

  * Slot duration: **`100.0 ms`** (`10.0 slots/s`, `3.0 frames/slot` @ 30 fps; `P(≥1 pure frame) = 1.000` even at `33.3 ms` indoor exposure + full-cloud skew). Conservative fallback: `125.0 ms` (`8.0 slots/s`).

  * Modulation: **1 bit/zone DBPSK** (differential phase/polarity transition across consecutive `100 ms` slots with smooth raised-cosine edge ramp `~16.7 ms`), eliminating v4.2's `2×` Manchester overhead at the exact same chip width.

* **High-Speed 60 fps Profile (Opt-In / Auto-Negotiated)**:

  * Slot duration: **`66.7 ms`** (`15.0 slots/s`, `4.0 frames/slot` @ 60 fps).

  * **Explicitly rejected**: 60 Hz 4-step encoding ($0 \to +\Delta \to 0 \to -\Delta$) is forbidden on 30 fps receivers due to `-46 dB` to complete Nyquist beat nulls.

#### Interleaving, Reed-Solomon & CRC-24 (`src/core/protocol.ts`, `src/core/rs.ts`)

* **Diagonal Time-Zone Interleaving**: Map RS codeword byte $j$ to `(slot = j mod S, ring-spread zone group)` via a fixed bijective permutation so localized glare or a dropped camera frame disperses into single-byte errors across multiple RS symbols.

* **Block Framing**:

  * **8-Slot Short Profile (`0.80 s` @ 30 fps / `0.53 s` @ 60 fps)**: `32 B` raw = **`RS(32, 22)`** ($t = 5$ byte errors / `10` erasures) → `22 B` data = `3 B` header+`CRC-24` + **`19 B` net payload**.

  * **12-Slot Standard URL Profile (`1.20 s` @ 30 fps / `0.80 s` @ 60 fps)**: `48 B` raw = **`RS(48, 34)`** ($t = 7$ byte errors / `14` erasures) → `34 B` data = `3 B` header+`CRC-24` + **`31 B` net payload** (fits a `deflate-raw`-compressed 45 B URL in **1 single block**!).

* **Error-Detection & Soft-Decoding Budget**:

  * Replace `CRC-16` with **`CRC-24`** (`poly = 0x864CFB`, `256×` lower false-accept rate).

  * Default live-tick decoding uses **Chase-4** (`16` patterns); **Chase-6** (`64` patterns) is gated strictly to the **locked cyclic shift (`1×` instead of `8×`)** when pilot-lock confidence exceeds threshold.

* **Multi-Block Outer Erasure Code**:

  * Omitted for `1–2` block payloads (where longer single-block RS strictly dominates).

  * For payloads `≥ 3` blocks (`> 90 B`), append a lightweight **`3+1` Systematic Cauchy/XOR parity block** over `GF(256)` for unordered recovery without waiting for a full carousel cycle.

#### Verified TTFD Performance Projection (Zero Retries)

| Profile | Slot | Block Time | Codeword | Net Payload / Block | 16 B | 45 B (Raw / `deflate-raw`) | 120 B | 
| ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | 
| v4.2 Baseline | `200 ms` | `1.60 s` | `RS(24,16)` | `14 B` | `3.20 s` | `6.40 s` / `4.80 s` | `14.40 s` | 
| **v5.0 8-slot (30 fps)** | `100 ms` | **`0.80 s`** | `RS(32,22)` | `19 B` | **`0.80 s`** | `2.40 s` / **`1.60 s`** | `5.60 s` | 
| **v5.0 12-slot (30 fps)** | `100 ms` | **`1.20 s`** | `RS(48,34)` | `31 B` | `1.20 s` | `2.40 s` / **`1.20 s`** | **`4.80 s`** | 
| **v5.0 8-slot (60 fps)** | `66.7 ms` | **`0.53 s`** | `RS(32,22)` | `19 B` | **`0.53 s`** | `1.60 s` / **`1.07 s`** | **`3.73 s`** | 

### 3.3 GPU/CPU CV Decoder Pipeline (`src/main.ts`, `src/decoder/`)

#### Zero-Stall iOS Safari Video Ingestion

1. **Timing Source**: Use `video.requestVideoFrameCallback` reading `metadata.captureTime ?? metadata.presentationTime` (not `performance.now()` or VOD `mediaTime`) and track `metadata.presentedFrames` deltas to detect dropped frames explicitly.

2. **Texture-Backed Polar-Unwarp FBO (GPU)**:

   * Upload `<video>` directly via `gl.texImage2D(..., video)`.

   * Run a WebGL2 fragment shader applying the current inverse homography $H^{-1}$, computing linear opponent-chroma `(R - G) / max(eps, R + G + B)`, and encoding specular/dark saturation validity in `Alpha` (`0` if clipped, `255` if valid).

   * Output into a **texture-backed `72 × 12` RGBA8 FBO (`3,456 bytes`)** — never read from the default canvas framebuffer (avoids WebKit's `6.07 ms` `IOSurfaceClientLock` stall).

   * Transfer to JS via double-buffered `PIXEL_PACK_BUFFER` + non-blocking `gl.getSyncParameter(sync, gl.SYNC_STATUS)` on the next `rVFC` tick, with automatic fallback to direct texture-FBO `gl.readPixels` (`<0.5 ms`).

#### Worker Robust Estimation, Hybrid Geometry & Tracking (`src/decoder/cvPipeline.ts`, `worker.ts`)

* **Zero-GC Memory Model**: Preallocate all working `Float32Array` buffers once at worker init (eliminating v4.2's 12+ typed-array allocations per frame).

* **1-Pass Median + MAD + Tukey Biweight (`<0.05 ms` total)**:

  * For each of the 36 zones (using valid pixels where `Alpha == 255` from the `72×12` polar buffer), compute sample median $m_z$ and $\hat{\sigma}_z = 1.4826 \cdot \text{MAD}$.

  * Apply Tukey biweight weights $w_i = (1 - u_i^2)^2$ for $|u_i| < 1$ ($u_i = (x_i - m_z)/(4.685 \hat{\sigma}_z)$, capped at `1–2` damped steps with Huber fallback if $\hat{\sigma}_z \approx 0$).

  * Compute per-zone dynamic LLR scaled by valid-pixel ratio and $1 / \hat{\sigma}_z^2$; emit `LLR = 0` (erasure) when specular glare or occlusion clips `>60%` of a zone.

* **Pilot-Only AWB DC Removal**: Subtract the mean of the 4 balanced (`+1/-1`) outer pilots (smoothed by a short EMA) from all 32 data zones—eliminating Night Shift / AWB bias with zero data-imbalance distortion.

* **2-Stage Hybrid Projective Rectification**:

  1. *Stage A*: **Halir & Flusser (1998)** numerically stable partitioned conic fit on the orb boundary → coarse affine rectification + chiral pilot angle lock (resolving the 2-fold tilt-sign duality).

  2. *Stage B*: Solve the remaining 3 projective DOF (vanishing line $\mathbf{l}_\infty$ + fine in-plane roll $\phi$) jointly from the outer conic $C$ and the 4 outer-ring chiral pilots (`r = 0.82–0.85`).

* **Decoupled Trackers & Bounded Rolling-Shutter Compensation**:

  * Track image-space ellipse geometry `[cx, cy, a, b, ψ]` + velocity in a linear constant-velocity KF, decoupled from a **phase-wrapped 2-state PLL** (`[φ, ω]`, innovations wrapped to $[-\pi, \pi)$).

  * Apply rolling-shutter phase compensation $\phi_z = \omega_c (t_{\text{frame}} + \alpha_{\text{rs}} \cdot y_z / H)$ using a bounded prior $\alpha_{\text{rs}} \in [0, 0.9]$ with heavy EMA damping rather than unconstrained 4-point online fitting.

## 4. Phased Implementation Roadmap (Phase 0 – Phase 4)

| Phase | Target Files | Deliverables | Quantitative Exit Gate | 
| ----- | ----- | ----- | ----- | 
| **Phase 0: Realistic Optical Simulator & CI Harness** | `src/simulator/opticalChannel.ts`, `tests/loopback.test.ts`, `tests/benchmark.test.ts` | Deterministic simulator modeling particle sand texture, `0–45°` projective tilt (true center shift), rolling shutter (`10–30 ms`), `20–33.3 ms` boxcar exposure mixing, localized specular glare, Night Shift/AWB gain shifts, and handheld jitter | `vitest run` reproduces v4.2 failure modes (`30°` tilt, partial glare, warm AWB) with repeatable BER & TTFD baseline scores | 
| **Phase 1: v5 Visual Renderer Overhaul** | `src/renderer/particleOrb.ts`, `src/style.css`, `index.html` | `RGBA16F` FBO (`EXT_color_buffer_float`/`half_float` + completeness check), `srgb` preservation, verified `#83AEFC↔#2BB9FB` & `#6081F3↔#008AF3` pairs, continuous mist floor ($f \ge 0.70$) + curl-noise caustic layer, luminance-only 1/4-res bloom, Quick Start morph UI, stale comment cleanup | Zero SNR regression in Phase 0 simulator (`DEEP` SNR `+98%`, `ΔL* = -0.01`); side-by-side real-iPhone visual parity check passes | 
| **Phase 2: GPU Polar FBO & Zero-GC Worker** | `src/main.ts`, `src/decoder/glUnwarp.ts`, `src/decoder/cvPipeline.ts`, `src/decoder/worker.ts` | Texture-backed `72×12` RGBA8 polar FBO, double-buffered PBO + `fenceSync` (fallback: direct FBO `readPixels`), `rVFC` `captureTime`/`presentationTime` + `presentedFrames` tracking, zero-GC 1-pass Median+MAD+Tukey, pilot-only AWB DC removal | Main-thread camera cost `< 2 ms/frame` on iOS Safari; glare & warm-AWB BER cut by `> 70%` in Phase 0 | 
| **Phase 3: Hybrid Projective Rectifier & Decoupled Tracking** | `src/decoder/geometry.ts`, `src/decoder/tracker.ts`, `src/decoder/cvPipeline.ts` | Halir & Flusser (1998) conic fit, 2-stage conic+pilot homography, decoupled geometry KF + phase-wrapped `[φ, ω]` PLL, bounded rolling-shutter compensation | `> 95%` decode success at `30°` tilt + handheld tremor in Phase 0 simulator and real iPhone testing | 
| **Phase 4: v5 High-Speed Physical Layer & FEC** | `src/core/zones.ts`, `src/core/modem.ts`, `src/core/protocol.ts`, `src/core/rs.ts`, `src/core/crc24.ts` | v5 wire-version header, 36-zone layout (`32` data + `4` outer chiral pilots), `100 ms` DBPSK (`66.7 ms` 60 fps profile), diagonal interleaving, `RS(32,22)` / `RS(48,34)` + `CRC-24` + locked-shift Chase-6, optional `3+1` multi-block parity | `16 B` in `0.80 s`, `45 B` URL in `1.2–2.4 s` (30 fps) / `1.07–1.60 s` (60 fps); `0` false accepts across 10-min synthetic noise stress test | 

## 5. Revisit Triggers & Risk Controls

* **36-Zone Outer Ring Optical Bleed**: If Phase 0 / real-iPhone tests at `30 cm` viewing distance show `> 8%` adjacent-sector cross-talk with 20 outer sectors (`18°` width), rebalance the 36 zones to `4 + 14 + 18` (`20°` outer sectors) or revert to `28` zones (`24` data + `4` outer pilots, still `2.0×` faster than v4.2 via `100 ms` DBPSK).

* **Low-Light 30 fps Exposure Floor**: If a receiver's measured frame delta exceeds `36 ms` (`<28 fps`) or pilot SNR drops below threshold, automatically recommend or fall back to the `125 ms` conservative slot profile.

* **iOS Safari PBO Readback Variance**: Benchmark `PIXEL_PACK_BUFFER` + `fenceSync` vs. direct texture-backed FBO `readPixels` (`3,456 B`) on target iPhone hardware in Phase 2; retain whichever yields lower p95 frame-to-worker latency.

## 6. References

* Apple Inc., *Invisible optical label for transmitting information between computing devices*, [US9022291B1](https://patents.google.com/patent/US9022291B1/en) & [US9022292B1](https://patents.google.com/patent/US9022292B1/en) (2015).

* SEEMOO Lab, *magiccode — Apple Watch VisualPairing analysis (NDSS 2027 artifact)*, [GitHub: seemoo-lab/magiccode](https://github.com/seemoo-lab/magiccode).

* Ghiasi, Kaldenbach, Zuniga, *PassiveCam: Real-time Imperceptible Display-to-Camera Communication*, [arXiv:2403.16185](https://arxiv.org/html/2403.16185v1) (2024).

* Zhang et al., *ChromaCode: A Fully Imperceptible Screen-Camera Communication System*, ACM MobiCom 2018 / IEEE TMC 2021, [Project Page](https://walleve.github.io/ChromaCode/).

* Display Field Communication Survey, [MDPI Photonics 11(11):1000](https://www.mdpi.com/2304-6732/11/11/1000) (2024); Implicit DFC, [MDPI Photonics 12(10):1004](https://www.mdpi.com/2304-6732/12/10/1004) (2025).

* Patterson Gentile et al., *Temporal sensitivity of human chromatic and luminance channels*, [J. Neurosci. / PMC11112647](https://pmc.ncbi.nlm.nih.gov/articles/PMC11112647/) (2024); Jiang, Zhou & He, [Nature Neuroscience / PubMed 17396122](https://pubmed.ncbi.nlm.nih.gov/17396122/) (2007).

* Fitzgibbon, Pilu & Fisher, *Direct Least Squares Fitting of Ellipses*, [IEEE TPAMI 1999](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/02/ellipse-pami.pdf); Halir & Flusser (1998) numerically stable formulation.

* Liang, Chang & Chen, *Analysis and Compensation of Rolling Shutter Effect*, [IEEE TIP 2008](https://chiakailiang.org/papers/liang_tip08.pdf).

* WebKit Bugzilla, *WebGL2 `readPixels` / `IOSurfaceClientLock` on iOS Metal backend*, [WebKit Bug 235002](https://bugs.webkit.org/show_bug.cgi?id=235002); MDN Web Docs: [`EXT_color_buffer_float`](https://developer.mozilla.org/en-US/docs/Web/API/EXT_color_buffer_float), [`EXT_float_blend`](https://developer.mozilla.org/en-US/docs/Web/API/EXT_float_blend), [`requestVideoFrameCallback`](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback).

## 7. Implementation Completion Status (v5.0 — `feat/v5-overhaul`)

All five roadmap phases (Phase 0 – Phase 4) and their multi-track code audits have been implemented, verified (`npm test` 30/30 PASS, `tsc --noEmit && vite build` green), and committed on `feat/v5-overhaul`:

| Phase | Implementation Commit | Audit Remediation Commit | Key Outcome |
| :--- | :--- | :--- | :--- |
| **Phase 0** | `ea03a63` | `c7cd86f` | Deterministic linear-light optical channel simulator & 8-preset benchmark harness |
| **Phase 1** | `2e687b6` | `15609ad` | `RGBA16F` FBO, audited `MID`/`DEEP` pairs, 49,760-particle curl-noise caustics, luminance-only bloom |
| **Phase 2** | `50ad993` | `ceff810` | Texture-backed GPU polar unwarp FBO + PBO/`fenceSync`, `rVFC`, Zero-GC Median+MAD+Tukey worker |
| **Phase 3** | `dea606f` | `00ba418` | Halir & Flusser conic fit + Sampson IRLS, 2-stage projective homography, decoupled KF/PLL, bounded RS comp |
| **Phase 4** | `c99679f` | `c603e85` | v5 wire header, 36-zone layout (`120×12` polar FBO), `100 ms` DBPSK, diagonal interleaving, `RS(32,22)`/`RS(48,34)` + GMD erasures + `CRC-24` + Chase-6 + `3+1` XOR parity |

### Final Verified Benchmark Snapshot (`c603e85`, `QuickStart!` 3 Trials)

- `clean_baseline`: **100%** / `0.93 s` (`0.0%` BER, `2.60` pilot SNR)
- `handheld_realistic_30fps`: **100%** / `1.03 s` (`5.4%` BER, `2.71` pilot SNR)
- `steep_tilt_30deg`: **100%** / `0.93 s` (`7.9%` BER, `2.28` pilot SNR)
- `steep_tilt_35deg`: **100%** / `1.10 s` (`11.5%` BER, `2.37` pilot SNR)
- `heavy_night_shift_awb`: **100%** / `0.93 s` (`1.4%` BER, `2.63` pilot SNR)
- `indoor_dim_33ms_exposure`: **100%** / `0.93 s` (`9.4%` BER, `2.45` pilot SNR)
- `soft_specular_glare` / `combined_stress_handheld` (22 px broad glare exceeding `RS(32,22)` `nsym = 10` erasure cap): `0%` / `TIMEOUT` (`26.7%` / `25.7%` BER)
- 60 fps `66.7 ms` 16 B loopback: **PASS (`< 1.0 s`)**; 10-minute noise stress (6,000 soft slots): **0 false accepts**.