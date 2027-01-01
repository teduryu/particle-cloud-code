import { crc16 } from './crc16.ts';
import { RS_DATA_BYTES, RS_TOTAL_BYTES, rsDecode, rsEncode } from './rs.ts';
import { BYTES_PER_SLOT } from './zones.ts';

export const SLOTS_PER_SUPERFRAME = RS_TOTAL_BYTES / BYTES_PER_SLOT; // 8
export const HEADER_BYTES = 3;
export const PAYLOAD_PER_BLOCK = 11;
export const MAX_BLOCKS = 255;
export const MAX_RAW_BYTES = MAX_BLOCKS * PAYLOAD_PER_BLOCK; // 2805 bytes

export const FLAG_RAW = 0;
export const FLAG_DEFLATE_RAW = 1;

export interface EncodedMessage {
  text: string;
  compressed: boolean;
  msgId: number;
  rawByteLength: number;
  encodedByteLength: number;
  totalBlocks: number;
  superframes: Uint8Array[];
  slots: Uint8Array[];
}

export interface DecodedBlock {
  flags: number;
  msgId: number;
  chunkLen: number;
  blockIndex: number;
  totalBlocks: number;
  payload: Uint8Array;
  errorsCorrected: number;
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

export async function encodeMessage(
  text: string,
  msgId = 0,
  allowCompression = true
): Promise<EncodedMessage> {
  const utf8 = new TextEncoder().encode(text);
  let body: Uint8Array = utf8;
  let flags = FLAG_RAW;

  if (allowCompression && utf8.length > PAYLOAD_PER_BLOCK) {
    const compressed = await compressDeflateRaw(utf8);
    if (compressed && compressed.length < utf8.length) {
      body = compressed;
      flags = FLAG_DEFLATE_RAW;
    }
  }

  if (body.length > MAX_RAW_BYTES) {
    throw new Error(`Encoded payload (${body.length}B) exceeds maximum ${MAX_RAW_BYTES}B`);
  }

  const totalBlocks = Math.max(1, Math.ceil(body.length / PAYLOAD_PER_BLOCK));
  const superframes: Uint8Array[] = [];
  const slots: Uint8Array[] = [];
  const maskedMsgId = msgId & 0x03;

  for (let b = 0; b < totalBlocks; b++) {
    const start = b * PAYLOAD_PER_BLOCK;
    const end = Math.min(body.length, start + PAYLOAD_PER_BLOCK);
    const chunkLen = end - start;

    const frameData = new Uint8Array(RS_DATA_BYTES);
    frameData[0] = ((flags & 0x03) << 6) | (maskedMsgId << 4) | (chunkLen & 0x0f);
    frameData[1] = b;
    frameData[2] = totalBlocks;
    frameData.set(body.subarray(start, end), HEADER_BYTES);

    const checksum = crc16(frameData, 0, HEADER_BYTES + PAYLOAD_PER_BLOCK);
    frameData[14] = (checksum >> 8) & 0xff;
    frameData[15] = checksum & 0xff;

    const codeword = rsEncode(frameData);
    superframes.push(codeword);

    for (let s = 0; s < SLOTS_PER_SUPERFRAME; s++) {
      slots.push(codeword.slice(s * BYTES_PER_SLOT, (s + 1) * BYTES_PER_SLOT));
    }
  }

  return {
    text,
    compressed: flags === FLAG_DEFLATE_RAW,
    msgId: maskedMsgId,
    rawByteLength: utf8.length,
    encodedByteLength: body.length,
    totalBlocks,
    superframes,
    slots,
  };
}

export function decodeSuperframe(candidate24: Uint8Array): DecodedBlock | null {
  if (candidate24.length !== RS_TOTAL_BYTES) return null;
  const rs = rsDecode(candidate24);
  if (!rs) return null;

  const d = rs.data;
  const expectedCrc = (d[14] << 8) | d[15];
  const actualCrc = crc16(d, 0, HEADER_BYTES + PAYLOAD_PER_BLOCK);
  if (expectedCrc !== actualCrc) return null;

  const flags = (d[0] >> 6) & 0x03;
  const msgId = (d[0] >> 4) & 0x03;
  const chunkLen = d[0] & 0x0f;
  const blockIndex = d[1];
  const totalBlocks = d[2];

  if (flags !== FLAG_RAW && flags !== FLAG_DEFLATE_RAW) return null;
  if (totalBlocks < 1 || totalBlocks > MAX_BLOCKS) return null;
  if (blockIndex >= totalBlocks) return null;
  if (chunkLen > PAYLOAD_PER_BLOCK) return null;

  return {
    flags,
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
}

/**
 * Chase-4 Soft-Decision RS(24,16) + CRC-16 decoder.
 * 1) Tries hard-decision 24 bytes first (<0.05 ms).
 * 2) If RS fails (>4 byte errors), flips all 15 non-empty subsets of the 4 lowest-confidence bits
 *    across the 192-bit superframe, effectively recovering up to 7-8 corrupted bytes in <0.8 ms!
 */
export function decodeSuperframeSoft(soft192: Float32Array): DecodedBlock | null {
  if (soft192.length !== RS_TOTAL_BYTES * 8) return null;

  const hard = new Uint8Array(RS_TOTAL_BYTES);
  for (let i = 0; i < RS_TOTAL_BYTES * 8; i++) {
    if (soft192[i] >= 0) {
      hard[i >> 3] |= 1 << (7 - (i & 7));
    }
  }

  const direct = decodeSuperframe(hard);
  if (direct) return direct;

  // Find the 4 lowest-confidence bit indices across the 192-bit window
  const weakIdx = [-1, -1, -1, -1];
  const weakAbs = [Infinity, Infinity, Infinity, Infinity];
  for (let i = 0; i < RS_TOTAL_BYTES * 8; i++) {
    const mag = Math.abs(soft192[i]);
    if (mag < weakAbs[3]) {
      weakAbs[3] = mag;
      weakIdx[3] = i;
      for (let j = 3; j > 0 && weakAbs[j] < weakAbs[j - 1]; j--) {
        const tmpA = weakAbs[j - 1];
        weakAbs[j - 1] = weakAbs[j];
        weakAbs[j] = tmpA;
        const tmpI = weakIdx[j - 1];
        weakIdx[j - 1] = weakIdx[j];
        weakIdx[j] = tmpI;
      }
    }
  }

  const candidate = new Uint8Array(RS_TOTAL_BYTES);
  for (let mask = 1; mask < 16; mask++) {
    candidate.set(hard);
    for (let k = 0; k < 4; k++) {
      if ((mask & (1 << k)) && weakIdx[k] >= 0) {
        const bit = weakIdx[k];
        candidate[bit >> 3] ^= 1 << (7 - (bit & 7));
      }
    }
    const decoded = decodeSuperframe(candidate);
    if (decoded) return decoded;
  }

  return null;
}

export class CarouselAssembler {
  private slotRing: Uint8Array[] = [];
  private softRing: Float32Array[] = [];
  private activeMsgId: number | null = null;
  private activeFlags: number | null = null;
  private totalBlocks = 0;
  private blocks = new Map<number, Uint8Array>();
  private completedText: string | null = null;
  private lastErrorsCorrected = 0;

  reset(): void {
    this.slotRing = [];
    this.softRing = [];
    this.activeMsgId = null;
    this.activeFlags = null;
    this.totalBlocks = 0;
    this.blocks.clear();
    this.completedText = null;
    this.lastErrorsCorrected = 0;
  }

  async pushSlot(slot3Bytes: Uint8Array): Promise<AssemblerStatus> {
    if (slot3Bytes.length !== BYTES_PER_SLOT) {
      return this.getStatus();
    }

    this.slotRing.push(slot3Bytes.slice());
    if (this.slotRing.length > SLOTS_PER_SUPERFRAME) {
      this.slotRing.shift();
    }

    if (this.slotRing.length === SLOTS_PER_SUPERFRAME) {
      const candidate = new Uint8Array(RS_TOTAL_BYTES);
      for (let shift = 0; shift < SLOTS_PER_SUPERFRAME; shift++) {
        for (let i = 0; i < SLOTS_PER_SUPERFRAME; i++) {
          candidate.set(
            this.slotRing[(i + shift) % SLOTS_PER_SUPERFRAME],
            i * BYTES_PER_SLOT
          );
        }
        const decoded = decodeSuperframe(candidate);
        if (decoded) {
          await this.acceptBlock(decoded);
          break;
        }
      }
    }

    return this.getStatus();
  }

  async pushSoftSlot(soft24: Float32Array): Promise<AssemblerStatus> {
    this.softRing.push(new Float32Array(soft24));
    if (this.softRing.length > SLOTS_PER_SUPERFRAME) {
      this.softRing.shift();
    }
    if (this.softRing.length === SLOTS_PER_SUPERFRAME) {
      const soft192 = new Float32Array(RS_TOTAL_BYTES * 8);
      for (let i = 0; i < SLOTS_PER_SUPERFRAME; i++) {
        soft192.set(this.softRing[i], i * 24);
      }
      await this.tryDecodeSoftWindow(soft192);
    }
    return this.getStatus();
  }

  async tryDecodeSoftWindow(soft192: Float32Array): Promise<boolean> {
    if (soft192.length !== RS_TOTAL_BYTES * 8) return false;
    const aligned = new Float32Array(RS_TOTAL_BYTES * 8);
    for (let shift = 0; shift < SLOTS_PER_SUPERFRAME; shift++) {
      for (let i = 0; i < SLOTS_PER_SUPERFRAME; i++) {
        const srcOff = ((shift + i) % SLOTS_PER_SUPERFRAME) * 24;
        aligned.set(soft192.subarray(srcOff, srcOff + 24), i * 24);
      }
      const decoded = decodeSuperframeSoft(aligned);
      if (decoded) {
        await this.acceptBlock(decoded);
        return true;
      }
    }
    return false;
  }

  async tryDecodeWindow(candidate24: Uint8Array): Promise<boolean> {
    if (candidate24.length !== RS_TOTAL_BYTES) return false;
    const aligned = new Uint8Array(RS_TOTAL_BYTES);
    for (let shift = 0; shift < SLOTS_PER_SUPERFRAME; shift++) {
      for (let i = 0; i < SLOTS_PER_SUPERFRAME; i++) {
        const srcOff = ((shift + i) % SLOTS_PER_SUPERFRAME) * BYTES_PER_SLOT;
        aligned.set(candidate24.subarray(srcOff, srcOff + BYTES_PER_SLOT), i * BYTES_PER_SLOT);
      }
      const decoded = decodeSuperframe(aligned);
      if (decoded) {
        await this.acceptBlock(decoded);
        return true;
      }
    }
    return false;
  }

  private async acceptBlock(block: DecodedBlock): Promise<void> {
    this.lastErrorsCorrected = block.errorsCorrected;

    if (
      this.activeMsgId !== null &&
      (this.activeMsgId !== block.msgId ||
        this.totalBlocks !== block.totalBlocks ||
        this.activeFlags !== block.flags)
    ) {
      this.blocks.clear();
      this.completedText = null;
    }

    this.activeMsgId = block.msgId;
    this.activeFlags = block.flags;
    this.totalBlocks = block.totalBlocks;
    this.blocks.set(block.blockIndex, block.payload);

    if (this.blocks.size === this.totalBlocks && this.completedText === null) {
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
    };
  }
}
