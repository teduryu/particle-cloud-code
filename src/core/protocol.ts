import { crc24 } from './crc24.ts';
import {
  RS_PROFILE_SHORT,
  RS_PROFILE_STANDARD,
  RsProfile,
  rsDecode,
  rsDecodeWithErasures,
  rsEncode,
} from './rs.ts';
import { BYTES_PER_SLOT, DATA_ZONES } from './zones.ts';

export const WIRE_VERSION_V5 = 1;
export const HEADER_BYTES = 3;
export const CRC_BYTES = 3;
export const MAX_BLOCKS = 64;

export const SHORT_PAYLOAD_PER_BLOCK = RS_PROFILE_SHORT.k - HEADER_BYTES - CRC_BYTES; // 12 B
export const STANDARD_PAYLOAD_PER_BLOCK = RS_PROFILE_STANDARD.k - HEADER_BYTES - CRC_BYTES; // 22 B
export const MAX_RAW_BYTES = MAX_BLOCKS * STANDARD_PAYLOAD_PER_BLOCK; // 1408 B


// Default exported constants for backwards compatibility
export const SLOTS_PER_SUPERFRAME = RS_PROFILE_SHORT.slots; // 8
export const PAYLOAD_PER_BLOCK = SHORT_PAYLOAD_PER_BLOCK; // 16

export const FLAG_RAW = 0;
export const FLAG_DEFLATE_RAW = 1;

export type EncodingProfileOption = 'auto' | 'short' | 'standard';

export interface EncodedMessage {
  text: string;
  wireVersion: number;
  profile: RsProfile;
  compressed: boolean;
  msgId: number;
  rawByteLength: number;
  encodedByteLength: number;
  totalBlocks: number;
  parityBlockCount: number;
  superframes: Uint8Array[];
  slots: Uint8Array[];
  /** Precomputed 2*N DBPSK polarity states (+1 / -1) for seamless periodic carousel wrap-around. */
  dbpskStates: Int8Array[];
}

export interface DecodedBlock {
  wireVersion: number;
  profile: RsProfile;
  flags: number;
  isParity: boolean;
  msgId: number;
  chunkLen: number;
  blockIndex: number;
  totalBlocks: number;
  payload: Uint8Array;
  errorsCorrected: number;
}

/**
 * Bijective diagonal time-zone interleaver for S ∈ {8, 12} slots × 4 bytes/slot.
 * Maps RS codeword byte j -> (slot = j % S, byteInSlot = (floor(j / S) + slot) % 4).
 * Disperses both single-slot frame drops and localized spatial glare across distinct RS symbols.
 */
export function interleaveSuperframe(codeword: Uint8Array, slots: number): Uint8Array {
  const n = slots * BYTES_PER_SLOT;
  const out = new Uint8Array(n);
  for (let j = 0; j < n; j++) {
    const slot = j % slots;
    const q = Math.floor(j / slots);
    const byteInSlot = (q + slot) & 3;
    const wireIdx = slot * BYTES_PER_SLOT + byteInSlot;
    out[wireIdx] = codeword[j];
  }
  return out;
}

/**
 * Exact inverse of interleaveSuperframe (unwhitens and deinterleaves).
 * Since S ∈ {8, 12} is a multiple of 4, (q + slot) mod 4 uniquely inverts to q = (byteInSlot - slot) mod 4.
 */
export function deinterleaveSuperframe(
  interleaved: Uint8Array,
  slots: number,
  out = new Uint8Array(slots * BYTES_PER_SLOT)
): Uint8Array {
  const pad = slots * 4;
  for (let slot = 0; slot < slots; slot++) {
    const base = slot * BYTES_PER_SLOT;
    for (let byteInSlot = 0; byteInSlot < BYTES_PER_SLOT; byteInSlot++) {
      const q = (byteInSlot - slot + pad) & 3;
      const wireIdx = base + byteInSlot;
      out[q * slots + slot] = interleaved[wireIdx];
    }
  }
  return out;
}

/**
 * Precompute 2*N DBPSK polarity states (+1 / -1) for all 32 data zones.
 * Convention: bit = 1 -> FLIP polarity; bit = 0 -> HOLD polarity.
 * Running 2 full passes guarantees even flip parity per zone so state[2N-1] -> state[0] is seamless.
 */
export function buildDbpskStates(slots: Uint8Array[]): Int8Array[] {
  const numSlots = slots.length;
  const totalStates = numSlots * 2;
  const states: Int8Array[] = new Array(totalStates);
  const curr = new Int8Array(DATA_ZONES);
  // Spatially balanced initial polarity (+1, -1, +1, -1, ...)
  for (let z = 0; z < DATA_ZONES; z++) {
    curr[z] = (z & 1) === 0 ? 1 : -1;
  }

  for (let s = 0; s < totalStates; s++) {
    const slotBytes = slots[s % numSlots];
    const next = new Int8Array(DATA_ZONES);
    for (let z = 0; z < DATA_ZONES; z++) {
      const bit = (slotBytes[z >> 3] >> (7 - (z & 7))) & 1;
      const val = bit === 1 ? -curr[z] : curr[z];
      curr[z] = val;
      next[z] = val;
    }
    states[s] = next;
  }
  return states;
}

export async function compressDeflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate-raw');
    const readPromise = new Response(cs.readable).arrayBuffer();
    const writer = cs.writable.getWriter();
    await writer.write(new Uint8Array(input));
    await writer.close();
    const out = await readPromise;
    return new Uint8Array(out);
  } catch {
    return null;
  }
}

export async function decompressDeflateRaw(input: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const ds = new DecompressionStream('deflate-raw');
    const readPromise = new Response(ds.readable).arrayBuffer();
    const writer = ds.writable.getWriter();
    await writer.write(new Uint8Array(input));
    await writer.close();
    const out = await readPromise;
    return new Uint8Array(out);
  } catch {
    return null;
  }
}

function packHeader(
  out: Uint8Array,
  profile: RsProfile,
  flags: number,
  isParity: boolean,
  msgId: number,
  chunkLen: number,
  blockIndex: number,
  totalBlocks: number
): void {
  out[0] =
    ((WIRE_VERSION_V5 & 0x03) << 6) |
    ((profile.id & 0x01) << 5) |
    ((flags & 0x01) << 4) |
    ((isParity ? 1 : 0) << 3) |
    ((msgId & 0x03) << 1) |
    ((chunkLen >> 4) & 0x01);
  out[1] = ((chunkLen & 0x0f) << 4) | ((blockIndex >> 2) & 0x0f);
  out[2] = ((blockIndex & 0x03) << 6) | ((totalBlocks - 1) & 0x3f);
}

function encodeBlockFrame(
  profile: RsProfile,
  flags: number,
  isParity: boolean,
  msgId: number,
  chunkLen: number,
  blockIndex: number,
  totalBlocks: number,
  payloadSlice: Uint8Array
): Uint8Array {
  const frameData = new Uint8Array(profile.k);
  packHeader(frameData, profile, flags, isParity, msgId, chunkLen, blockIndex, totalBlocks);
  frameData.set(payloadSlice, HEADER_BYTES);

  const crcOffset = profile.k - CRC_BYTES;
  const checksum = crc24(frameData, 0, crcOffset);
  frameData[crcOffset] = (checksum >> 16) & 0xff;
  frameData[crcOffset + 1] = (checksum >> 8) & 0xff;
  frameData[crcOffset + 2] = checksum & 0xff;

  const codeword = rsEncode(frameData, profile.nsym);
  return interleaveSuperframe(codeword, profile.slots);
}

export async function encodeMessage(
  text: string,
  msgId = 0,
  allowCompression = true,
  profileOption: EncodingProfileOption = 'auto',
  enableMultiBlockParity = true
): Promise<EncodedMessage> {
  const utf8 = new TextEncoder().encode(text);
  let body: Uint8Array = utf8;
  let flags = FLAG_RAW;

  if (allowCompression && utf8.length > SHORT_PAYLOAD_PER_BLOCK) {
    const compressed = await compressDeflateRaw(utf8);
    if (compressed && compressed.length < utf8.length) {
      body = compressed;
      flags = FLAG_DEFLATE_RAW;
    }
  }

  let profile: RsProfile;
  if (profileOption === 'short') {
    profile = RS_PROFILE_SHORT;
  } else if (profileOption === 'standard') {
    profile = RS_PROFILE_STANDARD;
  } else {
    profile = body.length <= SHORT_PAYLOAD_PER_BLOCK ? RS_PROFILE_SHORT : RS_PROFILE_STANDARD;
  }

  const payloadCap = profile.k - HEADER_BYTES - CRC_BYTES;
  const maxBytesForProfile = MAX_BLOCKS * payloadCap;
  if (body.length > maxBytesForProfile) {
    throw new Error(`Encoded payload (${body.length}B) exceeds maximum ${maxBytesForProfile}B`);
  }

  const totalBlocks = Math.max(1, Math.ceil(body.length / payloadCap));
  const superframes: Uint8Array[] = [];
  const slots: Uint8Array[] = [];
  const maskedMsgId = msgId & 0x03;

  const blockPayloads: Uint8Array[] = [];
  const blockLengths: number[] = [];

  for (let b = 0; b < totalBlocks; b++) {
    const start = b * payloadCap;
    const end = Math.min(body.length, start + payloadCap);
    const chunkLen = end - start;
    const chunk = body.subarray(start, end);
    blockPayloads.push(chunk);
    blockLengths.push(chunkLen);

    const interleaved = encodeBlockFrame(
      profile,
      flags,
      false,
      maskedMsgId,
      chunkLen,
      b,
      totalBlocks,
      chunk
    );
    superframes.push(interleaved);

    for (let s = 0; s < profile.slots; s++) {
      slots.push(interleaved.slice(s * BYTES_PER_SLOT, (s + 1) * BYTES_PER_SLOT));
    }
  }

  // Optional 3+1 systematic XOR parity blocks for multi-block payloads (>= 3 blocks)
  let parityBlockCount = 0;
  if (enableMultiBlockParity && totalBlocks >= 3) {
    const numGroups = Math.floor(totalBlocks / 3);
    for (let g = 0; g < numGroups; g++) {
      const parityBuf = new Uint8Array(payloadCap);
      let lenXor = 0;
      for (let m = 0; m < 3; m++) {
        const bIdx = g * 3 + m;
        const p = blockPayloads[bIdx];
        lenXor ^= blockLengths[bIdx];
        for (let i = 0; i < p.length; i++) {
          parityBuf[i] ^= p[i];
        }
      }
      const interleavedParity = encodeBlockFrame(
        profile,
        flags,
        true,
        maskedMsgId,
        lenXor,
        g,
        totalBlocks,
        parityBuf
      );
      superframes.push(interleavedParity);
      for (let s = 0; s < profile.slots; s++) {
        slots.push(interleavedParity.slice(s * BYTES_PER_SLOT, (s + 1) * BYTES_PER_SLOT));
      }
      parityBlockCount++;
    }
  }

  const dbpskStates = buildDbpskStates(slots);

  return {
    text,
    wireVersion: WIRE_VERSION_V5,
    profile,
    compressed: flags === FLAG_DEFLATE_RAW,
    msgId: maskedMsgId,
    rawByteLength: utf8.length,
    encodedByteLength: body.length,
    totalBlocks,
    parityBlockCount,
    superframes,
    slots,
    dbpskStates,
  };
}

// Preallocated scratch buffers for zero-GC hot-path decoding
const deintScratch32 = new Uint8Array(RS_PROFILE_SHORT.n);
const deintScratch48 = new Uint8Array(RS_PROFILE_STANDARD.n);
const hardScratch32 = new Uint8Array(RS_PROFILE_SHORT.n);
const hardScratch48 = new Uint8Array(RS_PROFILE_STANDARD.n);
const candScratch32 = new Uint8Array(RS_PROFILE_SHORT.n);
const candScratch48 = new Uint8Array(RS_PROFILE_STANDARD.n);
const weakIdxScratch = new Int32Array(8);
const weakAbsScratch = new Float64Array(8);
const byteRelScratch = new Float64Array(RS_PROFILE_STANDARD.n);
const erasureIdxScratch = new Int32Array(RS_PROFILE_STANDARD.nsym);
const erasureRelScratch = new Float64Array(RS_PROFILE_STANDARD.nsym);

export function decodeSuperframe(
  candidateInterleaved: Uint8Array,
  profile: RsProfile = candidateInterleaved.length === RS_PROFILE_STANDARD.n
    ? RS_PROFILE_STANDARD
    : RS_PROFILE_SHORT,
  erasureByteIndices?: Int32Array,
  erasureCount = 0
): DecodedBlock | null {
  if (candidateInterleaved.length !== profile.n) return null;

  const deint = profile.n === RS_PROFILE_STANDARD.n ? deintScratch48 : deintScratch32;
  deinterleaveSuperframe(candidateInterleaved, profile.slots, deint);

  const rs =
    erasureByteIndices && erasureCount > 0
      ? rsDecodeWithErasures(deint, profile.nsym, erasureByteIndices, erasureCount)
      : rsDecode(deint, profile.nsym);
  if (!rs) return null;

  const d = rs.data;
  const crcOffset = profile.k - CRC_BYTES;
  const expectedCrc = (d[crcOffset] << 16) | (d[crcOffset + 1] << 8) | d[crcOffset + 2];
  const actualCrc = crc24(d, 0, crcOffset);
  if (expectedCrc !== actualCrc) return null;

  const h0 = d[0];
  const h1 = d[1];
  const h2 = d[2];

  const wireVersion = (h0 >> 6) & 0x03;
  const profileId = (h0 >> 5) & 0x01;
  const flags = (h0 >> 4) & 0x01;
  const isParity = ((h0 >> 3) & 0x01) === 1;
  const msgId = (h0 >> 1) & 0x03;
  const chunkLen = ((h0 & 0x01) << 4) | ((h1 >> 4) & 0x0f);
  const blockIndex = ((h1 & 0x0f) << 2) | ((h2 >> 6) & 0x03);
  const totalBlocks = (h2 & 0x3f) + 1;

  if (wireVersion !== WIRE_VERSION_V5) return null;
  if (profileId !== profile.id) return null;
  if (flags !== FLAG_RAW && flags !== FLAG_DEFLATE_RAW) return null;
  if (totalBlocks < 1 || totalBlocks > MAX_BLOCKS) return null;

  const payloadCap = profile.k - HEADER_BYTES - CRC_BYTES;
  if (isParity) {
    const maxGroups = Math.floor(totalBlocks / 3);
    if (maxGroups < 1 || blockIndex >= maxGroups) return null;
    if (chunkLen > 31) return null;
    return {
      wireVersion,
      profile,
      flags,
      isParity: true,
      msgId,
      chunkLen,
      blockIndex,
      totalBlocks,
      payload: d.slice(HEADER_BYTES, HEADER_BYTES + payloadCap),
      errorsCorrected: rs.errorsCorrected,
    };
  }

  if (blockIndex >= totalBlocks) return null;
  if (chunkLen > payloadCap) return null;

  return {
    wireVersion,
    profile,
    flags,
    isParity: false,
    msgId,
    chunkLen,
    blockIndex,
    totalBlocks,
    payload: d.slice(HEADER_BYTES, HEADER_BYTES + chunkLen),
    errorsCorrected: rs.errorsCorrected,
  };
}

export interface AssemblerStatus {
  msgId: number | null;
  receivedCount: number;
  totalBlocks: number;
  receivedMask: boolean[];
  complete: boolean;
  text: string | null;
  lastErrorsCorrected: number;
  activeProfile: 'short' | 'standard' | null;
}

/**
 * Chase-4 / Locked-Shift Chase-7 Soft-Decision RS + CRC-24 decoder.
 * - Default live-tick search uses Chase-4 (16 patterns).
 * - When cyclic shift is locked, Chase-7 (128 patterns) runs on the single locked shift only.
 */
export function decodeSuperframeSoft(
  softBits: Float32Array,
  profile: RsProfile = softBits.length === RS_PROFILE_STANDARD.n * 8
    ? RS_PROFILE_STANDARD
    : RS_PROFILE_SHORT,
  chaseDepth: 4 | 6 | 7 = 4,
  allowGmd = true
): DecodedBlock | null {
  const numBits = profile.n * 8;
  if (softBits.length !== numBits) return null;

  const hard = profile.n === RS_PROFILE_STANDARD.n ? hardScratch48 : hardScratch32;
  hard.fill(0);
  for (let i = 0; i < numBits; i++) {
    if (softBits[i] >= 0) {
      hard[i >> 3] |= 1 << (7 - (i & 7));
    }
  }

  const direct = decodeSuperframe(hard, profile);
  if (direct) return direct;

  // Find the `chaseDepth` lowest-confidence bit indices across the superframe
  for (let k = 0; k < chaseDepth; k++) {
    weakIdxScratch[k] = -1;
    weakAbsScratch[k] = Infinity;
  }
  const lastK = chaseDepth - 1;
  for (let i = 0; i < numBits; i++) {
    const mag = Math.abs(softBits[i]);
    if (mag < weakAbsScratch[lastK]) {
      weakAbsScratch[lastK] = mag;
      weakIdxScratch[lastK] = i;
      for (let j = lastK; j > 0 && weakAbsScratch[j] < weakAbsScratch[j - 1]; j--) {
        const tmpA = weakAbsScratch[j - 1];
        weakAbsScratch[j - 1] = weakAbsScratch[j];
        weakAbsScratch[j] = tmpA;
        const tmpI = weakIdxScratch[j - 1];
        weakIdxScratch[j - 1] = weakIdxScratch[j];
        weakIdxScratch[j] = tmpI;
      }
    }
  }

  const candidate = profile.n === RS_PROFILE_STANDARD.n ? candScratch48 : candScratch32;
  const maxMask = 1 << chaseDepth;
  for (let mask = 1; mask < maxMask; mask++) {
    candidate.set(hard);
    for (let k = 0; k < chaseDepth; k++) {
      if ((mask & (1 << k)) !== 0 && weakIdxScratch[k] >= 0) {
        const bit = weakIdxScratch[k];
        candidate[bit >> 3] ^= 1 << (7 - (bit & 7));
      }
    }
    const decoded = decodeSuperframe(candidate, profile);
    if (decoded) return decoded;
  }

  if (!allowGmd) return null;

  // Generalized Minimum Distance (GMD) errors-and-erasures RS decoding:
  // Rank codeword bytes by minimum |softBit| reliability and try erasing the
  // 2, 4, ..., nsym - 2 least-reliable bytes (preserving >=2 parity bytes for
  // algebraic syndrome checking in addition to CRC-24).
  const slots = profile.slots;
  const n = profile.n;
  const nsym = profile.nsym;
  for (let j = 0; j < n; j++) {
    const slot = j % slots;
    const byteInSlot = (Math.floor(j / slots) + slot) & 3;
    const wireByte = slot * BYTES_PER_SLOT + byteInSlot;
    const bitBase = wireByte * 8;
    let minMag = Infinity;
    for (let b = 0; b < 8; b++) {
      const m = Math.abs(softBits[bitBase + b]);
      if (m < minMag) minMag = m;
    }
    byteRelScratch[j] = minMag;
  }

  for (let k = 0; k < nsym; k++) {
    erasureIdxScratch[k] = -1;
    erasureRelScratch[k] = Infinity;
  }
  const lastE = nsym - 1;
  for (let j = 0; j < n; j++) {
    const rel = byteRelScratch[j];
    if (rel < erasureRelScratch[lastE]) {
      erasureRelScratch[lastE] = rel;
      erasureIdxScratch[lastE] = j;
      for (let i = lastE; i > 0 && erasureRelScratch[i] < erasureRelScratch[i - 1]; i--) {
        const tmpR = erasureRelScratch[i - 1];
        erasureRelScratch[i - 1] = erasureRelScratch[i];
        erasureRelScratch[i] = tmpR;
        const tmpI = erasureIdxScratch[i - 1];
        erasureIdxScratch[i - 1] = erasureIdxScratch[i];
        erasureIdxScratch[i] = tmpI;
      }
    }
  }

  const maxErasures = Math.max(0, nsym - 2);
  for (let e = 2; e <= maxErasures; e += 2) {
    const decoded = decodeSuperframe(hard, profile, erasureIdxScratch, e);
    if (decoded) return decoded;
  }

  return null;
}

const MAX_SOFT_WINDOW_SLOTS = RS_PROFILE_STANDARD.slots; // 12

export class CarouselAssembler {
  private slotRing: Uint8Array[] = [];
  private readonly softRing: Float32Array[] = Array.from(
    { length: MAX_SOFT_WINDOW_SLOTS },
    () => new Float32Array(DATA_ZONES)
  );
  private softRingHead = 0;
  private softRingCount = 0;
  private totalSlotsPushed = 0;
  private activeMsgId: number | null = null;
  private activeFlags: number | null = null;
  private activeProfile: RsProfile | null = null;
  private lockedShiftPhase: number | null = null;
  private totalBlocks = 0;
  private blocks = new Map<number, Uint8Array>();
  private parityBlocks = new Map<number, { payload: Uint8Array; lenXor: number }>();
  private completedText: string | null = null;
  private lastErrorsCorrected = 0;
  private consecutiveMisses = 0;
  private decompressionFailed = false;

  private readonly alignedSoft32 = new Float32Array(RS_PROFILE_SHORT.n * 8);
  private readonly alignedSoft48 = new Float32Array(RS_PROFILE_STANDARD.n * 8);
  private readonly windowSoft32 = new Float32Array(RS_PROFILE_SHORT.n * 8);
  private readonly windowSoft48 = new Float32Array(RS_PROFILE_STANDARD.n * 8);

  reset(): void {
    this.slotRing = [];
    this.softRingHead = 0;
    this.softRingCount = 0;
    this.totalSlotsPushed = 0;
    this.activeMsgId = null;
    this.activeFlags = null;
    this.activeProfile = null;
    this.lockedShiftPhase = null;
    this.totalBlocks = 0;
    this.blocks.clear();
    this.parityBlocks.clear();
    this.completedText = null;
    this.lastErrorsCorrected = 0;
    this.consecutiveMisses = 0;
    this.decompressionFailed = false;
  }

  getActiveProfile(): RsProfile | null {
    return this.activeProfile;
  }

  async pushSlot(slotBytes: Uint8Array): Promise<AssemblerStatus> {
    if (slotBytes.length !== BYTES_PER_SLOT) {
      return this.getStatus();
    }

    this.slotRing.push(slotBytes.slice());
    this.totalSlotsPushed++;
    if (this.slotRing.length > MAX_SOFT_WINDOW_SLOTS) {
      this.slotRing.shift();
    }

    const tryBoth =
      this.activeProfile === null ||
      this.completedText !== null ||
      this.consecutiveMisses >= 16;
    const profilesToTry: readonly RsProfile[] = tryBoth
      ? this.activeProfile?.id === RS_PROFILE_STANDARD.id
        ? [RS_PROFILE_STANDARD, RS_PROFILE_SHORT]
        : [RS_PROFILE_SHORT, RS_PROFILE_STANDARD]
      : [this.activeProfile!];

    for (const prof of profilesToTry) {
      if (this.slotRing.length < prof.slots) continue;
      const startOff = this.slotRing.length - prof.slots;
      const candidate = new Uint8Array(prof.n);
      for (let shift = 0; shift < prof.slots; shift++) {
        for (let i = 0; i < prof.slots; i++) {
          candidate.set(
            this.slotRing[startOff + ((i + shift) % prof.slots)],
            i * BYTES_PER_SLOT
          );
        }
        const decoded = decodeSuperframe(candidate, prof);
        if (decoded) {
          this.lockedShiftPhase = (this.totalSlotsPushed - prof.slots + shift) % prof.slots;
          await this.acceptBlock(decoded);
          return this.getStatus();
        }
      }
    }

    this.consecutiveMisses++;
    return this.getStatus();
  }

  async pushSoftSlot(soft32: Float32Array, pilotLocked = false): Promise<AssemblerStatus> {
    if (soft32.length !== DATA_ZONES) {
      return this.getStatus();
    }
    const writeIdx = (this.softRingHead + this.softRingCount) % MAX_SOFT_WINDOW_SLOTS;
    this.softRing[writeIdx].set(soft32);
    this.totalSlotsPushed++;
    if (this.softRingCount === MAX_SOFT_WINDOW_SLOTS) {
      this.softRingHead = (this.softRingHead + 1) % MAX_SOFT_WINDOW_SLOTS;
    } else {
      this.softRingCount++;
    }

    const tryBoth =
      this.activeProfile === null ||
      this.completedText !== null ||
      this.consecutiveMisses >= 16;
    const profilesToTry: readonly RsProfile[] = tryBoth
      ? this.activeProfile?.id === RS_PROFILE_STANDARD.id
        ? [RS_PROFILE_STANDARD, RS_PROFILE_SHORT]
        : [RS_PROFILE_SHORT, RS_PROFILE_STANDARD]
      : [this.activeProfile!];

    let anyDecoded = false;
    for (const prof of profilesToTry) {
      if (this.softRingCount < prof.slots) continue;
      const startOff = this.softRingCount - prof.slots;
      const winBuf = prof.n === RS_PROFILE_STANDARD.n ? this.windowSoft48 : this.windowSoft32;
      for (let i = 0; i < prof.slots; i++) {
        const ringIdx = (this.softRingHead + startOff + i) % MAX_SOFT_WINDOW_SLOTS;
        winBuf.set(this.softRing[ringIdx], i * DATA_ZONES);
      }
      const ok = await this.tryDecodeSoftWindow(winBuf, prof, pilotLocked);
      if (ok) {
        anyDecoded = true;
        break;
      }
    }
    if (!anyDecoded) {
      this.consecutiveMisses++;
    }

    return this.getStatus();
  }

  async tryDecodeSoftWindow(
    softWindow: Float32Array,
    profile: RsProfile = softWindow.length === RS_PROFILE_STANDARD.n * 8
      ? RS_PROFILE_STANDARD
      : RS_PROFILE_SHORT,
    pilotLocked = false
  ): Promise<boolean> {
    const expectedLen = profile.n * 8;
    if (softWindow.length !== expectedLen) return false;

    const aligned = profile.n === RS_PROFILE_STANDARD.n ? this.alignedSoft48 : this.alignedSoft32;
    const S = profile.slots;

    const canPrune =
      this.activeProfile?.id === profile.id &&
      this.lockedShiftPhase !== null &&
      this.completedText === null &&
      this.consecutiveMisses < 12;

    // 1. If cyclic shift is locked, try Chase-7 + GMD on the single locked shift first
    let testedLockedShift = -1;
    if (this.activeProfile?.id === profile.id && this.lockedShiftPhase !== null) {
      const basePhase = (this.totalSlotsPushed - S) % S;
      const lockedShift = (((this.lockedShiftPhase - basePhase) % S) + S) % S;
      testedLockedShift = lockedShift;
      for (let i = 0; i < S; i++) {
        const srcOff = ((lockedShift + i) % S) * DATA_ZONES;
        const dstOff = i * DATA_ZONES;
        for (let b = 0; b < DATA_ZONES; b++) aligned[dstOff + b] = softWindow[srcOff + b];
      }
      const decoded = decodeSuperframeSoft(aligned, profile, pilotLocked ? 7 : 4, pilotLocked);
      if (decoded) {
        await this.acceptBlock(decoded);
        return true;
      }

      // When actively locked with recent decodes, probe only ±1 adjacent shifts (Chase-4, no GMD)
      // to cover 1-slot slips while cutting 10Hz locked-slot RS decodes by ~59%.
      if (canPrune) {
        for (const delta of [-1, 1]) {
          const shift = (lockedShift + delta + S) % S;
          for (let i = 0; i < S; i++) {
            const srcOff = ((shift + i) % S) * DATA_ZONES;
            const dstOff = i * DATA_ZONES;
            for (let b = 0; b < DATA_ZONES; b++) aligned[dstOff + b] = softWindow[srcOff + b];
          }
          const adjDecoded = decodeSuperframeSoft(aligned, profile, 4, false);
          if (adjDecoded) {
            this.lockedShiftPhase = (((this.totalSlotsPushed - S + shift) % S) + S) % S;
            await this.acceptBlock(adjDecoded);
            return true;
          }
        }
        return false;
      }
    }

    // 2. Fallback: Chase-4 across remaining cyclic shifts (unlocked, completed, or >=12 consecutive misses)
    for (let shift = 0; shift < S; shift++) {
      if (shift === testedLockedShift) continue;
      for (let i = 0; i < S; i++) {
        const srcOff = ((shift + i) % S) * DATA_ZONES;
        const dstOff = i * DATA_ZONES;
        for (let b = 0; b < DATA_ZONES; b++) aligned[dstOff + b] = softWindow[srcOff + b];
      }
      const decoded = decodeSuperframeSoft(aligned, profile, 4, pilotLocked);
      if (decoded) {
        this.lockedShiftPhase = (((this.totalSlotsPushed - S + shift) % S) + S) % S;
        await this.acceptBlock(decoded);
        return true;
      }
    }
    return false;
  }

  async tryDecodeWindow(
    candidateBytes: Uint8Array,
    profile: RsProfile = candidateBytes.length === RS_PROFILE_STANDARD.n
      ? RS_PROFILE_STANDARD
      : RS_PROFILE_SHORT
  ): Promise<boolean> {
    if (candidateBytes.length !== profile.n) return false;
    const aligned = new Uint8Array(profile.n);
    const S = profile.slots;
    for (let shift = 0; shift < S; shift++) {
      for (let i = 0; i < S; i++) {
        const srcOff = ((shift + i) % S) * BYTES_PER_SLOT;
        aligned.set(candidateBytes.subarray(srcOff, srcOff + BYTES_PER_SLOT), i * BYTES_PER_SLOT);
      }
      const decoded = decodeSuperframe(aligned, profile);
      if (decoded) {
        await this.acceptBlock(decoded);
        return true;
      }
    }
    return false;
  }

  private tryRecoverParityGroups(): void {
    if (!this.activeProfile || this.totalBlocks < 3 || this.parityBlocks.size === 0) return;
    const payloadCap = this.activeProfile.k - HEADER_BYTES - CRC_BYTES;

    for (const [g, parity] of this.parityBlocks.entries()) {
      const b0 = g * 3;
      const b1 = b0 + 1;
      const b2 = b0 + 2;
      if (b2 >= this.totalBlocks) continue;

      const has0 = this.blocks.has(b0);
      const has1 = this.blocks.has(b1);
      const has2 = this.blocks.has(b2);
      const presentCount = (has0 ? 1 : 0) + (has1 ? 1 : 0) + (has2 ? 1 : 0);

      if (presentCount === 2) {
        const missingIdx = !has0 ? b0 : !has1 ? b1 : b2;
        const presentA = !has0 ? this.blocks.get(b1)! : this.blocks.get(b0)!;
        const presentB = !has2 ? this.blocks.get(b1)! : this.blocks.get(b2)!;
        const recoveredLen = parity.lenXor ^ presentA.length ^ presentB.length;
        if (recoveredLen <= payloadCap) {
          const recovered = new Uint8Array(recoveredLen);
          for (let i = 0; i < recoveredLen; i++) {
            const pA = i < presentA.length ? presentA[i] : 0;
            const pB = i < presentB.length ? presentB[i] : 0;
            recovered[i] = parity.payload[i] ^ pA ^ pB;
          }
          this.blocks.set(missingIdx, recovered);
        }
      }
    }
  }

  private async acceptBlock(block: DecodedBlock): Promise<void> {
    const prevMisses = this.consecutiveMisses;
    this.consecutiveMisses = 0;
    this.lastErrorsCorrected = block.errorsCorrected;

    const headerChanged =
      this.activeMsgId !== null &&
      (this.activeMsgId !== block.msgId ||
        this.totalBlocks !== block.totalBlocks ||
        this.activeFlags !== block.flags ||
        this.activeProfile?.id !== block.profile.id);
    const freshAfterComplete = this.completedText !== null && prevMisses >= 2;

    if (headerChanged || freshAfterComplete) {
      this.blocks.clear();
      this.parityBlocks.clear();
      this.completedText = null;
      this.decompressionFailed = false;
      if (this.activeProfile?.id !== block.profile.id) {
        this.lockedShiftPhase = null;
      }
    }

    this.activeMsgId = block.msgId;
    this.activeFlags = block.flags;
    this.activeProfile = block.profile;
    this.totalBlocks = block.totalBlocks;

    let addedNewData = false;
    if (block.isParity) {
      if (!this.parityBlocks.has(block.blockIndex)) {
        this.parityBlocks.set(block.blockIndex, {
          payload: block.payload,
          lenXor: block.chunkLen,
        });
        addedNewData = true;
      }
    } else {
      const existing = this.blocks.get(block.blockIndex);
      if (!existing || existing.length !== block.payload.length) {
        addedNewData = true;
      } else {
        for (let i = 0; i < existing.length; i++) {
          if (existing[i] !== block.payload[i]) {
            addedNewData = true;
            break;
          }
        }
      }
      this.blocks.set(block.blockIndex, block.payload);
    }

    const beforeSize = this.blocks.size;
    this.tryRecoverParityGroups();
    if (this.blocks.size > beforeSize) {
      addedNewData = true;
    }
    if (addedNewData) {
      this.decompressionFailed = false;
    }

    if (
      this.blocks.size === this.totalBlocks &&
      this.completedText === null &&
      !this.decompressionFailed
    ) {
      let totalLen = 0;
      for (let i = 0; i < this.totalBlocks; i++) {
        totalLen += this.blocks.get(i)!.length;
      }
      const assembled = new Uint8Array(totalLen);
      let offset = 0;
      for (let i = 0; i < this.totalBlocks; i++) {
        const chunk = this.blocks.get(i)!;
        assembled.set(chunk, offset);
        offset += chunk.length;
      }

      let finalBytes: Uint8Array | null = assembled;
      if (this.activeFlags === FLAG_DEFLATE_RAW) {
        finalBytes = await decompressDeflateRaw(assembled);
      }
      if (finalBytes) {
        this.completedText = new TextDecoder().decode(finalBytes);
      } else {
        this.decompressionFailed = true;
      }
    }
  }

  getStatus(): AssemblerStatus {
    const receivedMask = new Array<boolean>(this.totalBlocks).fill(false);
    for (const idx of this.blocks.keys()) {
      if (idx < this.totalBlocks) receivedMask[idx] = true;
    }
    return {
      msgId: this.activeMsgId,
      receivedCount: this.blocks.size,
      totalBlocks: this.totalBlocks,
      receivedMask,
      complete: this.completedText !== null,
      text: this.completedText,
      lastErrorsCorrected: this.lastErrorsCorrected,
      activeProfile: this.activeProfile ? this.activeProfile.name : null,
    };
  }
}
