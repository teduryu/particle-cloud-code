import { describe, expect, it } from 'vitest';
import { CarouselAssembler, decodeSuperframeSoft, encodeMessage } from '../src/core/protocol.ts';

describe('Multi-Block Superframe Protocol & Cyclic Carousel', () => {
  it('round-trips a short single-block token starting mid-superframe (cyclic alignment)', async () => {
    const text = 'Hello, iOS!';
    const encoded = await encodeMessage(text, 1, false);
    expect(encoded.totalBlocks).toBe(1);
    expect(encoded.slots.length).toBe(8);

    // Start receiving at slot 3 (arbitrary mid-superframe offset!)
    const assembler = new CarouselAssembler();
    let status = assembler.getStatus();
    for (let i = 0; i < 8; i++) {
      const slot = encoded.slots[(i + 3) % 8];
      status = await assembler.pushSlot(slot);
    }

    expect(status.complete).toBe(true);
    expect(status.text).toBe(text);
  });

  it('round-trips a long Japanese + URL string across multiple blocks out of order', async () => {
    const longText =
      'https://teduryu.github.io/particle-cloud-code/?mode=demo&note=Apple公式風の青いパーティクルクラウドで長文URLや日本語テキストをQRコードの代わりに送受信するテストです！';
    const encoded = await encodeMessage(longText, 2, true);
    expect(encoded.totalBlocks).toBeGreaterThan(3);

    // Feed blocks in reverse order with a cyclic slot offset of 5
    const assembler = new CarouselAssembler();
    const totalSlots = encoded.slots.length;
    const startOffset = 13;

    let status = assembler.getStatus();
    for (let step = 0; step < totalSlots + 8; step++) {
      const slot = encoded.slots[(startOffset + step) % totalSlots];
      status = await assembler.pushSlot(slot);
      if (status.complete) break;
    }

    expect(status.complete).toBe(true);
    expect(status.text).toBe(longText);
  });

  it('recovers cleanly when up to 3 bytes are corrupted inside a superframe', async () => {
    const text = 'https://example.com/quick-start';
    const encoded = await encodeMessage(text, 3, false);

    const assembler = new CarouselAssembler();
    let status = assembler.getStatus();
    for (let i = 0; i < encoded.slots.length; i++) {
      const slot = encoded.slots[i].slice();
      // Corrupt 1 byte in slots 1, 4, and 6 of each superframe (3 corrupted bytes <= t=4!)
      if (i % 8 === 1 || i % 8 === 4 || i % 8 === 6) {
        slot[i % 3] ^= 0xa5;
      }
      status = await assembler.pushSlot(slot);
    }

    expect(status.complete).toBe(true);
    expect(status.text).toBe(text);
    expect(status.lastErrorsCorrected).toBe(3);
  });

  it('Chase-4 soft-decision RS recovers 7 simultaneous corrupted bytes (beyond standard 4-byte RS limit)', async () => {
    const msg = await encodeMessage('Chase4OK!');
    const cw = msg.superframes[0];
    const soft192 = new Float32Array(192);
    for (let i = 0; i < 192; i++) {
      const bit = (cw[i >> 3] >> (7 - (i & 7))) & 1;
      soft192[i] = bit === 1 ? 1.0 : -1.0;
    }
    // Corrupt 4 strong bytes (handled by RS(24,16)) + 3 additional weak low-confidence bits in distinct bytes (7 byte errors total!)
    for (const byteIdx of [0, 5, 11, 18]) {
      soft192[byteIdx * 8] *= -0.9;
    }
    for (const byteIdx of [2, 8, 15]) {
      soft192[byteIdx * 8 + 3] *= -0.02;
    }
    const decoded = decodeSuperframeSoft(soft192);
    expect(decoded).not.toBeNull();
    expect(new TextDecoder().decode(decoded!.payload)).toBe('Chase4OK!');
  });
});
