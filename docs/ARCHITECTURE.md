# Particle Cloud Code — Architecture (v6)

Two things are fixed: the cloud looks as close to Apple's particle cloud as possible, and it works on
its own like a QR code (any text, no network, no pairing). Everything else was chosen from scratch
for reading speed and resistance to reflections.

## 1. Why v6 is built this way

| Question | Answer in v6 | Reason |
| :--- | :--- | :--- |
| What carries a bit? | Sign of `R − G` in linear light, per cell and slot | A reflection adds light to red and green almost equally, so it cancels in the difference. Colour pairs of equal luminance stay nearly invisible to the eye. |
| Absolute or differential? | Absolute, polarity from the pilots | Glare lowers the amplitude but cannot flip a sign. Differential coding turns one bad slot into two bad symbols. |
| How many cells? | 66 of near-equal area (58 data + 8 pilots) | A reflection hides a similar share of data wherever it lands, and small cells look like natural speckle. |
| How fast? | 15 slots/s by default; 10 and 20 also recognised | Four refreshes of a 60 Hz display, two frames of a 30 fps camera. |
| Blocks or stream? | Stream: any contiguous stretch is a good code | No waiting for a block start, no repeat lost to one hidden byte. |
| Which code? | Rate-1/3 convolutional code, K = 9, soft Viterbi | Uses graded confidence. Reed-Solomon needs hard byte decisions, and one hidden cell spoils whole bytes. |

## 2. Cells (`src/core/zones.ts`)

Rings at `r = 0 / .24 / .48 / .72 / .96` with 4 / 12 / 20 / 30 sectors, each ring turned by a
different phase so that cell borders never form spokes. Eight pilot cells flip every slot, four
starting positive and four negative; their places were searched for one sharp rotation peak. The
renderer blends neighbouring cells softly (`sampleModField`, mirrored in GLSL).

## 3. Modulation (`src/core/modem.ts`)

- Thin sand: `#83AEFC` (+1) ↔ `#2BB9FB` (−1). Stacked ridges: `#6081F3` (+1) ↔ `#008AF3` (−1).
  Luminance differs by at most 0.0005 in both pairs.
- `DEFAULT_CHROMA_DEPTH = 0.6`: share of the full colour swing that is shown.
- Slot changes use a raised-cosine ramp of 16.7 ms.

## 4. Wire format (`src/core/protocol.ts`, `fec.ts`, `textModel.ts`, `crc24.ts`)

```
text → UTF-8 → packed bytes → frame [header | (tag) | body | padding | CRC-24]
     → rate-1/3 convolutional code → stream order → cells × slots
```

- **Packing**: integer context-mixing model, warmed up with typical link and Japanese text. Used
  when it is shorter than the plain bytes. Model and warm-up text are part of the wire format.
- **Frame**: 20 sizes from 6 to 128 bytes. Longer messages use 2…16 frames of 128 bytes whose slots
  alternate; a tag byte tells messages apart. At most 1,968 packed bytes.
- **Header**: 1 bit encoding, 7 bits padding.
- **Stream order**: coded symbols are sent in golden-ratio order, so any stretch of about 1.1 symbols
  per bit decodes and everything beyond it adds margin.
- **Slot**: 4 sync symbols + 54 coded symbols. Cell order and signs are reshuffled in every slot, so a
  reflection that stays on the same cells thins the stream evenly.
- **Finding the position**: the receiver correlates the sync symbols for every format and offset and
  tries the best few. Streams have an even period; slot parity follows from pilot polarity.

## 5. Reading (`src/decoder/`)

1. **Crop** (`gpuCrop.ts`): each video frame becomes a 128×128 crop, averaged in linear light on the
   GPU (Canvas2D as fallback). Ellipse and colours come from the same crop, in a worker.
2. **Ellipse** (`orbDetector.ts`, `geometry.ts`, `tracker.ts`): blue-ink mask against the estimated
   background, Halir–Flusser fit with robust refinement, Kalman smoothing.
3. **Polar map** (`polar.ts`): 120 angles × 16 radii of linear `R − G`; clipped pixels are left out.
4. **Orientation** (`orientation.ts`): the pilot tone over the last 1.3 s gives rotation, perspective,
   slot clock and, until settled, the slot length.
5. **Cell histories** (`demodulator.ts`): every cell is fitted over the last 2 s with its own baseline,
   drift, amplitude and noise by a two-state forward–backward pass. Frames that straddle a slot change
   count for both slots. The result is one log-likelihood ratio per cell and slot; a cell drowned in
   glare ends up near zero by itself.
6. **Receiver** (`StreamReceiver`): sums the ratios and runs Viterbi once per slot until the CRC fits.

Ratios are stored per pattern cell, not per image position, so they stay valid while the phone turns,
moves or loses the cloud for a moment. `warmUp.ts` reads one drawn message while the camera starts, so
that the first real frame is not slowed down by just-in-time compilation.

## 6. Renderer (`src/renderer/particleOrb.ts`)

Unchanged in look: 49,760 particles (24,000 mist + 25,760 in filaments), additive `RGBA16F`
accumulation (scaled `RGBA8` fallback), quarter-resolution luminance-only bloom, Beer–Lambert
composite. Only the modulation field was replaced. `prefers-reduced-motion` stops the particle flow.

## 7. Testing

`tests/` covers layout, code, compression and protocol, and reads the demo link through a simulated
camera (`src/simulator/opticalChannel.ts`) in every benchmark preset, reflections included. The
simulator does not model the video noise reduction of real phones; speed and colour depth should be
settled on devices with the controls on `/dev/`.
