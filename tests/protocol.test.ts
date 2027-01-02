import { describe, expect, it } from 'vitest';
import {
  CarouselAssembler,
  decodeSuperframeSoft,
  deinterleaveSuperframe,
  encodeMessage,
  interleaveSuperframe,
  WIRE_VERSION_V5,
} from '../src/core/protocol.ts';
import { RS_PROFILE_SHORT, RS_PROFILE_STANDARD } from '../src/core/rs.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('v5 Multi-Block Superframe Protocol, Diagonal Interleaving, Chase-6 & 3+1 Parity', () => {
  it('diagonal interleaver is an exact bijection for 8-slot (32 B) and 12-slot (48 B) superframes', () => {
    for (const prof of [RS_PROFILE_SHORT, RS_PROFILE_STANDARD]) {
      const orig = new Uint8Array(prof.n);
      for (let i = 0; i < prof.n; i++) orig[i] = (i * 37 + 11) & 0xff;
      const interleaved = interleaveSuperframe(orig, prof.slots);
      const restored = deinterleaveSuperframe(interleaved, prof.slots);
      expect(Array.from(restored)).toEqual(Array.from(orig));
    }
  });

  it('round-trips a 16 B short token in 1 single 8-slot RS(32,22) block starting mid-superframe', async () => {
    const text = 'Hello, iOS v5.0!'; // 16 B exact
    const encoded = await encodeMessage(text, 1, false);
    expect(encoded.wireVersion).toBe(WIRE_VERSION_V5);
    expect(encoded.profile.name).toBe('short');
    expect(encoded.totalBlocks).toBe(1);
    expect(encoded.slots.length).toBe(8);

    const assembler = new CarouselAssembler();
    let status = assembler.getStatus();
    for (let i = 0; i < 8; i++) {
      const slot = encoded.slots[(i + 3) % 8];
      status = await assembler.pushSlot(slot);
    }

    expect(status.complete).toBe(true);
    expect(status.text).toBe(text);
    expect(status.activeProfile).toBe('short');
  });

  it('round-trips a long Japanese + URL string across multiple RS(48,34) blocks out of order', async () => {
    const longText =
      'https://teduryu.github.io/particle-cloud-code/?mode=demo&note=Apple公式風の青いパーティクルクラウドで長文URLや日本語テキストをQRコードの代わりに送受信するテストです！';
    const encoded = await encodeMessage(longText, 2, true);
    expect(encoded.profile.name).toBe('standard');
    expect(encoded.totalBlocks).toBeGreaterThanOrEqual(3);
    expect(encoded.parityBlockCount).toBeGreaterThanOrEqual(1);

    const assembler = new CarouselAssembler();
    const totalSlots = encoded.slots.length;
    const startOffset = 17;

    let status = assembler.getStatus();
    for (let step = 0; step < totalSlots + 12; step++) {
      const slot = encoded.slots[(startOffset + step) % totalSlots];
      status = await assembler.pushSlot(slot);
      if (status.complete) break;
    }

    expect(status.complete).toBe(true);
    expect(status.text).toBe(longText);
  });

  it('recovers a completely dropped data block using 3+1 multi-block XOR parity without waiting for repeat', async () => {
    // 100-byte payload -> 4 standard blocks (28 B each) + 1 parity block covering blocks [0, 1, 2]
    const text =
      'Block0-Data-AAAAAAAAAAAA-Block1-Data-BBBBBBBBBBBB-Block2-Data-CCCCCCCCCCCC-Block3-Tail-DDDDDDDD';
    const encoded = await encodeMessage(text, 1, false, 'standard', true);
    expect(encoded.totalBlocks).toBeGreaterThanOrEqual(3);
    expect(encoded.parityBlockCount).toBeGreaterThanOrEqual(1);

    // Drop block 1 completely; feed blocks 0, 2, 3.. and parity block 0!
    const assembler = new CarouselAssembler();
    let status = assembler.getStatus();
    const S = encoded.profile.slots;
    for (let sfIdx = 0; sfIdx < encoded.superframes.length; sfIdx++) {
      if (sfIdx === 1) continue; // completely erase data block 1!
      const sf = encoded.superframes[sfIdx];
      for (let s = 0; s < S; s++) {
        status = await assembler.pushSlot(sf.slice(s * 4, (s + 1) * 4));
      }
    }

    expect(status.complete).toBe(true);
    expect(status.text).toBe(text);
  });

  it('recovers cleanly when up to 5 bytes are corrupted inside an RS(32,22) or 7 bytes inside an RS(48,34) superframe', async () => {
    const text = 'https://example.com/quick-start';
    const encoded = await encodeMessage(text, 3, false, 'standard');
    expect(encoded.profile.name).toBe('standard');

    const assembler = new CarouselAssembler();
    let status = assembler.getStatus();
    const S = encoded.profile.slots; // 12
    for (let i = 0; i < encoded.slots.length; i++) {
      const slot = encoded.slots[i].slice();
      // Corrupt 1 byte in 7 distinct slots per 12-slot superframe (7 <= t=7!)
      if (i % S < 7) {
        slot[i % 4] ^= 0xa5;
      }
      status = await assembler.pushSlot(slot);
    }

    expect(status.complete).toBe(true);
    expect(status.text).toBe(text);
    expect(status.lastErrorsCorrected).toBe(7);
  });

  it('Locked-shift Chase-6 soft-decision RS(32,22) recovers 10 simultaneous corrupted bytes', async () => {
    const msg = await encodeMessage('Chase6OK!', 0, false, 'short');
    const cw = msg.superframes[0];
    const soft256 = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const bit = (cw[i >> 3] >> (7 - (i & 7))) & 1;
      soft256[i] = bit === 1 ? 1.0 : -1.0;
    }
    // Corrupt 5 strong bytes (handled by RS(32,22) t=5) + 5 weak low-confidence bits in distinct bytes (10 byte errors total!)
    for (const byteIdx of [0, 6, 12, 18, 25]) {
      soft256[byteIdx * 8] *= -0.9;
    }
    for (const byteIdx of [2, 8, 15, 21, 29]) {
      soft256[byteIdx * 8 + 3] *= -0.02;
    }
    const decoded = decodeSuperframeSoft(soft256, RS_PROFILE_SHORT, 6);
    expect(decoded).not.toBeNull();
    expect(new TextDecoder().decode(decoded!.payload)).toBe('Chase6OK!');
  });

  it('produces 0 false accepts across 6,000 random soft slots (10-minute synthetic noise stress test)', async () => {
    const rand = mulberry32(20270501);
    const assembler = new CarouselAssembler();
    const soft32 = new Float32Array(32);
    // 6,000 slots @ 100 ms/slot = 600 seconds = 10 full minutes of continuous pure noise
    for (let s = 0; s < 6000; s++) {
      for (let i = 0; i < 32; i++) {
        soft32[i] = (rand() - 0.5) * 0.2;
      }
      const st = await assembler.pushSoftSlot(soft32, true);
      expect(st.receivedCount).toBe(0);
      expect(st.complete).toBe(false);
    }
  }, 30000);
});
