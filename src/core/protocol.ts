import { crc24 } from './crc24.ts';
import { CODE_RATE_INV, convEncode, streamOrder, trellisSteps, viterbiDecode } from './fec.ts';
import { packText, unpackText } from './textModel.ts';
import { DATA_ZONES } from './zones.ts';

/**
 * v6 wire format: an endless, self-locating stream.
 *
 * text -> packed bytes -> frame (header, CRC-24) -> convolutional code -> cells x slots
 *
 * - Each slot carries DATA_ZONES symbols of +1 / -1: a few known sync symbols and the coded stream.
 * - The cell order is reshuffled in every slot. A reflection that sits on the same cells for the
 *   whole scan therefore thins out the stream evenly instead of deleting fixed bytes.
 * - The receiver may start anywhere. It finds its position from the sync symbols, whose places and
 *   values depend on the format and the slot number, and needs no header slot or cycle start.
 */

export const WIRE_VERSION = 6;
export const SYNC_PER_SLOT = 4;
const CODED_PER_SLOT = DATA_ZONES - SYNC_PER_SLOT;
const CRC_BYTES = 3;

/** Frame sizes in bytes. Short messages get a small frame so that no airtime is spent on padding. */
export const FRAME_SIZES = [6, 8, 10, 12, 14, 16, 18, 20, 23, 26, 30, 35, 41, 48, 56, 66, 78, 92, 110, 128] as const;
export const MAX_BLOCKS = 16;
const LARGE_FRAME = FRAME_SIZES[FRAME_SIZES.length - 1];

const ENC_RAW = 0;
const ENC_TEXT = 1;

export interface StreamFormat {
  readonly id: number;
  /** Bytes per frame including header and CRC. */
  readonly frameBytes: number;
  /** Number of frames the message is split into; their slots are interleaved one by one. */
  readonly blocks: number;
  /** Slots after which the stream repeats (always even, matching the pilot alternation). */
  readonly period: number;
}

export const FORMATS: readonly StreamFormat[] = (() => {
  const list: StreamFormat[] = [];
  const add = (frameBytes: number, blocks: number) => {
    const perBlock = Math.ceil((trellisSteps(frameBytes) * CODE_RATE_INV) / CODED_PER_SLOT);
    list.push({ id: list.length, frameBytes, blocks, period: perBlock * 2 * blocks });
  };
  for (const size of FRAME_SIZES) add(size, 1);
  for (let b = 2; b <= MAX_BLOCKS; b++) add(LARGE_FRAME, b);
  return list;
})();

/** Header bytes: encoding + padding, and for split messages a tag that identifies the message. */
function headerBytes(format: StreamFormat): number {
  return format.blocks > 1 ? 2 : 1;
}
function capacity(format: StreamFormat): number {
  return format.frameBytes - headerBytes(format) - CRC_BYTES;
}
export const MAX_BODY_BYTES = MAX_BLOCKS * (LARGE_FRAME - 2 - CRC_BYTES);

function hash32(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return (h ^ (h >>> 15)) >>> 0;
}

/**
 * Where every symbol of one slot goes. cell[0..SYNC_PER_SLOT-1] are sync cells; the rest carry coded
 * symbols in stream order. sign[] is the known sync value or the whitening sign.
 */
interface SlotMap {
  readonly cell: Uint8Array;
  readonly sign: Int8Array;
}
const slotMapCache = new Map<number, SlotMap>();

function slotMap(format: StreamFormat, slot: number): SlotMap {
  const key = format.id * 65536 + slot;
  let map = slotMapCache.get(key);
  if (map) return map;
  const cell = Uint8Array.from({ length: DATA_ZONES }, (_, i) => i);
  const sign = new Int8Array(DATA_ZONES);
  let seed = hash32(WIRE_VERSION * 1000 + format.id, slot);
  for (let i = DATA_ZONES - 1; i >= 0; i--) {
    seed = hash32(seed, i);
    const j = (seed >>> 8) % (i + 1);
    const tmp = cell[i];
    cell[i] = cell[j];
    cell[j] = tmp;
    sign[i] = seed & 1 ? 1 : -1;
  }
  map = { cell, sign };
  slotMapCache.set(key, map);
  return map;
}

/** Coded-stream position of the first data symbol of a slot within its own block. */
function streamStart(format: StreamFormat, slot: number): number {
  return Math.floor(slot / format.blocks) * CODED_PER_SLOT;
}

export interface EncodedMessage {
  readonly text: string;
  readonly format: StreamFormat;
  readonly compressed: boolean;
  readonly rawByteLength: number;
  readonly encodedByteLength: number;
  /** Cell states (+1 / -1) per slot, repeating. */
  readonly slotStates: readonly Int8Array[];
}

function buildFrame(format: StreamFormat, encoding: number, tag: number, body: Uint8Array): Uint8Array {
  const head = headerBytes(format);
  const frame = new Uint8Array(format.frameBytes);
  frame[0] = (encoding << 7) | (capacity(format) - body.length);
  if (head > 1) frame[1] = tag;
  frame.set(body, head);
  const end = format.frameBytes - CRC_BYTES;
  const crc = crc24(frame, 0, end);
  frame[end] = crc >> 16;
  frame[end + 1] = (crc >> 8) & 0xff;
  frame[end + 2] = crc & 0xff;
  return frame;
}

export function encodeMessage(text: string): EncodedMessage {
  const utf8 = new TextEncoder().encode(text);
  const packed = utf8.length > 0 ? packText(utf8) : utf8;
  const compressed = packed.length < utf8.length;
  const body = compressed ? packed : utf8;
  const format = FORMATS.find((f) => capacity(f) * f.blocks >= body.length);
  if (!format) {
    throw new Error(`長すぎるため送れません（圧縮後 ${body.length} B / 上限 ${MAX_BODY_BYTES} B）`);
  }

  const cap = capacity(format);
  const tag = crc24(body) & 0xff;
  const coded: Int8Array[] = [];
  for (let b = 0; b < format.blocks; b++) {
    const chunk = body.subarray(b * cap, (b + 1) * cap);
    coded.push(convEncode(buildFrame(format, compressed ? ENC_TEXT : ENC_RAW, tag, chunk)));
  }

  const steps = trellisSteps(format.frameBytes);
  const slotStates: Int8Array[] = [];
  for (let slot = 0; slot < format.period; slot++) {
    const { cell, sign } = slotMap(format, slot);
    const symbols = coded[slot % format.blocks];
    const start = streamStart(format, slot);
    const states = new Int8Array(DATA_ZONES);
    for (let i = 0; i < DATA_ZONES; i++) {
      states[cell[i]] =
        i < SYNC_PER_SLOT ? sign[i] : sign[i] * symbols[streamOrder(start + i - SYNC_PER_SLOT, steps)];
    }
    slotStates.push(states);
  }
  return {
    text,
    format,
    compressed,
    rawByteLength: utf8.length,
    encodedByteLength: body.length,
    slotStates,
  };
}

export interface ReceiverStatus {
  readonly complete: boolean;
  readonly text: string | null;
  /** 0..1, how much of the evidence needed for decoding has been collected. */
  readonly progress: number;
  readonly receivedBlocks: number;
  readonly totalBlocks: number;
  /** Frame size in bytes once the format is known. */
  readonly frameBytes: number | null;
  readonly collectedSlots: number;
}

interface Candidate {
  format: StreamFormat;
  offset: number;
  score: number;
}

/** Decoding is attempted once the collected evidence could carry the frame at all. */
const MIN_RATE_MARGIN = 1.04;
const MAX_CANDIDATES = 6;
/** LLR magnitude treated as one fully known symbol when counting evidence. */
const CONFIDENT_LLR = 3;
/** Twice the longest message; older slots are dropped so that a long, hopeless scan stays fast. */
const MAX_SLOTS = 640;
/** The newest slots alone settle format and position; using more would only cost time. */
const SYNC_SLOTS = 90;

/**
 * Collects per-slot log-likelihood ratios and decodes as early as the evidence allows.
 * Slot numbers are the receiver's own running count; slot parity must match the pilot polarity
 * (even = positive pilots positive).
 */
export class StreamReceiver {
  private readonly slots = new Map<number, Float32Array>();
  private evidence = 0;
  private locked: { format: StreamFormat; offset: number } | null = null;
  private tag = -1;
  private encoding = ENC_RAW;
  private readonly bodies = new Map<number, Uint8Array>();
  private text: string | null = null;
  /** Evidence per block at the last failed attempt, to skip repeats that add nothing. */
  private readonly attempted = new Map<number, number>();

  reset(): void {
    this.slots.clear();
    this.evidence = 0;
    this.locked = null;
    this.tag = -1;
    this.bodies.clear();
    this.attempted.clear();
    this.text = null;
  }

  /** Set (or refine) the LLRs of one slot; positive = state +1. */
  setSlot(slot: number, llr: Float32Array): void {
    const old = this.slots.get(slot);
    if (old) this.evidence -= StreamReceiver.weigh(old);
    this.evidence += StreamReceiver.weigh(llr);
    this.slots.set(slot, llr);
    if (this.slots.size > MAX_SLOTS) {
      const oldest = Math.min(...this.slots.keys());
      this.evidence -= StreamReceiver.weigh(this.slots.get(oldest)!);
      this.slots.delete(oldest);
    }
  }

  private static weigh(llr: Float32Array): number {
    let sum = 0;
    for (let i = 0; i < llr.length; i++) sum += Math.min(1, Math.abs(llr[i]) / CONFIDENT_LLR);
    return sum;
  }

  /** Try to decode with everything collected so far. */
  decode(): ReceiverStatus {
    if (this.text !== null || this.slots.size === 0) return this.getStatus();
    if (this.locked) {
      this.decodeBlocks(this.locked.format, this.locked.offset);
    } else {
      for (const c of this.rankCandidates()) {
        if (this.decodeBlocks(c.format, c.offset)) break;
      }
    }
    return this.getStatus();
  }

  private usable(format: StreamFormat): number {
    return (this.evidence * CODED_PER_SLOT) / DATA_ZONES / (trellisSteps(format.frameBytes) * format.blocks);
  }

  /** Correlate the sync symbols of every format and position; return the most convincing ones. */
  private rankCandidates(): Candidate[] {
    const best: Candidate[] = [];
    const newest = Math.max(...this.slots.keys());
    const entries = [...this.slots].filter(([slot]) => newest - slot < SYNC_SLOTS);
    for (const format of FORMATS) {
      if (this.usable(format) < MIN_RATE_MARGIN) continue;
      for (let offset = 0; offset < format.period; offset += 2) {
        let hit = 0;
        let total = 1e-6;
        for (const [slot, llr] of entries) {
          const { cell, sign } = slotMap(format, mod(slot + offset, format.period));
          for (let i = 0; i < SYNC_PER_SLOT; i++) {
            const v = Math.max(-4, Math.min(4, llr[cell[i]]));
            hit += v * sign[i];
            total += v * v;
          }
        }
        const score = hit / Math.sqrt(total);
        if (score < 2.2) continue;
        if (best.length < MAX_CANDIDATES || score > best[best.length - 1].score) {
          best.push({ format, offset, score });
          best.sort((a, b) => b.score - a.score);
          if (best.length > MAX_CANDIDATES) best.pop();
        }
      }
    }
    return best;
  }

  /** Decode every missing block of a stream hypothesis. True when at least one frame checks out. */
  private decodeBlocks(format: StreamFormat, offset: number): boolean {
    const steps = trellisSteps(format.frameBytes);
    let any = false;
    for (let b = 0; b < format.blocks; b++) {
      if (this.bodies.has(b)) continue;
      const soft = new Float32Array(steps * CODE_RATE_INV);
      let evidence = 0;
      for (const [slot, llr] of this.slots) {
        const pos = mod(slot + offset, format.period);
        if (pos % format.blocks !== b) continue;
        const { cell, sign } = slotMap(format, pos);
        const start = streamStart(format, pos);
        for (let i = SYNC_PER_SLOT; i < DATA_ZONES; i++) {
          const v = llr[cell[i]];
          soft[streamOrder(start + i - SYNC_PER_SLOT, steps)] += v * sign[i];
          evidence += Math.min(1, Math.abs(v) / CONFIDENT_LLR);
        }
      }
      if (evidence < steps * MIN_RATE_MARGIN) continue;
      if (this.locked) {
        if (evidence < (this.attempted.get(b) ?? 0) * 1.03) continue;
        this.attempted.set(b, evidence);
      }
      const frame = viterbiDecode(soft, format.frameBytes);
      if (this.acceptFrame(format, offset, b, frame)) any = true;
      else if (!this.locked) return any;
    }
    return any;
  }

  private acceptFrame(format: StreamFormat, offset: number, block: number, frame: Uint8Array): boolean {
    const end = format.frameBytes - CRC_BYTES;
    if (crc24(frame, 0, end) !== ((frame[end] << 16) | (frame[end + 1] << 8) | frame[end + 2])) return false;
    const head = headerBytes(format);
    const pad = frame[0] & 0x7f;
    if (pad > capacity(format)) return false;
    const tag = head > 1 ? frame[1] : 0;
    if (this.bodies.size > 0 && tag !== this.tag) {
      // The sender switched to another message while we were collecting.
      this.bodies.clear();
    }
    this.locked = { format, offset };
    this.tag = tag;
    this.encoding = frame[0] >> 7;
    this.bodies.set(block, frame.slice(head, end - pad));
    if (this.bodies.size === format.blocks) this.finish(format);
    return true;
  }

  private finish(format: StreamFormat): void {
    const parts = Array.from({ length: format.blocks }, (_, b) => this.bodies.get(b)!);
    const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      body.set(p, at);
      at += p.length;
    }
    const utf8 = this.encoding === ENC_TEXT ? unpackText(body) : body;
    if (!utf8) {
      this.reset();
      return;
    }
    try {
      this.text = new TextDecoder('utf-8', { fatal: true }).decode(utf8);
    } catch {
      this.reset();
    }
  }

  getStatus(): ReceiverStatus {
    const format = this.locked?.format ?? null;
    const complete = this.text !== null;
    const progress = complete
      ? 1
      : format
        ? Math.min(0.97, Math.max(this.bodies.size / format.blocks, this.usable(format) / 1.3))
        : Math.min(0.9, this.evidence / 400);
    return {
      complete,
      text: this.text,
      progress,
      receivedBlocks: this.bodies.size,
      totalBlocks: format?.blocks ?? 0,
      frameBytes: format?.frameBytes ?? null,
      collectedSlots: this.slots.size,
    };
  }
}

function mod(a: number, n: number): number {
  return ((a % n) + n) % n;
}
