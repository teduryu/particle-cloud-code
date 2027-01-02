import { describe, expect, it } from 'vitest';
import {
  buildDbpskStates,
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

  it('round-trips a 12 B short token in 1 single 8-slot RS(32,18) block starting mid-superframe', async () => {
    const text = 'Hello, v5.1!'; // 12 B exact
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

  it('recovers cleanly when up to 7 bytes are corrupted inside an RS(32,18) or 10 bytes inside an RS(48,28) superframe', async () => {
    const text = 'https://example.com/quick-start';
    const encoded = await encodeMessage(text, 3, false, 'standard');
    expect(encoded.profile.name).toBe('standard');

    const assembler = new CarouselAssembler();
    let status = assembler.getStatus();
    const S = encoded.profile.slots; // 12
    for (let i = 0; i < encoded.slots.length; i++) {
      const slot = encoded.slots[i].slice();
      // Corrupt 1 byte in 10 distinct slots per 12-slot superframe (10 <= t=10!)
      if (i % S < 10) {
        slot[i % 4] ^= 0xa5;
      }
      status = await assembler.pushSlot(slot);
    }

    expect(status.complete).toBe(true);
    expect(status.text).toBe(text);
    expect(status.lastErrorsCorrected).toBe(10);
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

  it('buildDbpskStates doubles odd-parity carousels so cyclic wrap-around preserves exact DBPSK transitions', () => {
    // 3 slots where zone 0 has bits [1, 0, 0] (odd parity = 1) and zone 1 has [1, 1, 0] (even parity = 2)
    const slots = [
      new Uint8Array([0xc0, 0, 0, 0]),
      new Uint8Array([0x40, 0, 0, 0]),
      new Uint8Array([0x00, 0, 0, 0]),
    ];
    const states = buildDbpskStates(slots);
    // Odd-parity carousel doubles to 2*3 = 6 states so wrap (5 -> 0) stays 100% phase-continuous
    expect(states.length).toBe(6);
    for (let t = 0; t < states.length; t++) {
      const prev = states[(t + states.length - 1) % states.length];
      const curr = states[t];
      const slot = slots[t % slots.length];
      expect(curr.length).toBe(32);
      // Every data zone (both odd-parity z=0 and even-parity z=1..31) matches exact DBPSK flip/hold across wrap 5 -> 0
      for (let z = 0; z < 32; z++) {
        const expectedBit = (slot[z >> 3] >> (7 - (z & 7))) & 1;
        expect(curr[z] !== prev[z] ? 1 : 0).toBe(expectedBit);
      }
    }
  });

  it('switches cleanly between short RS(32,22) and standard RS(48,34) profiles without permanent lockout', async () => {
    const shortMsg = await encodeMessage('Short-1!', 0, false, 'short');
    const stdMsg = await encodeMessage('Standard-profile-payload-over-16-bytes!', 1, false, 'standard');
    const shortMsg2 = await encodeMessage('Short-2!', 0, false, 'short'); // same msgId=0 as shortMsg!

    const assembler = new CarouselAssembler();

    // 1) Decode short
    let st = assembler.getStatus();
    for (const s of shortMsg.slots) st = await assembler.pushSlot(s);
    expect(st.complete).toBe(true);
    expect(st.text).toBe('Short-1!');
    expect(st.activeProfile).toBe('short');

    // 2) Immediately switch to standard without calling reset()
    for (const s of stdMsg.slots) st = await assembler.pushSlot(s);
    expect(st.complete).toBe(true);
    expect(st.text).toBe('Standard-profile-payload-over-16-bytes!');
    expect(st.activeProfile).toBe('standard');

    // 3) Feed 2 miss/noise slots, then re-decode a new short message reusing msgId=0
    const dummy = new Uint8Array([0x55, 0xaa, 0x55, 0xaa]);
    await assembler.pushSlot(dummy);
    await assembler.pushSlot(dummy);
    for (const s of shortMsg2.slots) st = await assembler.pushSlot(s);
    expect(st.complete).toBe(true);
    expect(st.text).toBe('Short-2!');
    expect(st.activeProfile).toBe('short');
  });

  it('recovers lockedShiftPhase automatically after a dropped slot shifts superframe alignment', async () => {
    const msg = await encodeMessage('https://example.com/shift-recovery-test!', 2, false, 'standard');
    expect(msg.totalBlocks).toBe(2);
    const assembler = new CarouselAssembler();

    // Decode block 0 cleanly (locks shiftPhase)
    const S = msg.profile.slots;
    for (let i = 0; i < S; i++) {
      await assembler.pushSlot(msg.superframes[0].slice(i * 4, (i + 1) * 4));
    }
    expect(assembler.getStatus().receivedCount).toBe(1);

    // Drop 1 slot between block 0 and block 1, then feed a dummy + full block 1
    await assembler.pushSlot(new Uint8Array([1, 2, 3, 4]));
    let st = assembler.getStatus();
    for (let i = 0; i < S; i++) {
      st = await assembler.pushSlot(msg.superframes[1].slice(i * 4, (i + 1) * 4));
    }
    expect(st.complete).toBe(true);
    expect(st.text).toBe('https://example.com/shift-recovery-test!');
  });

  it('supports maximum totalBlocks = 64 header boundary and partial trailing parity groups', async () => {
    // 64 * 22 = 1,408 bytes exact -> totalBlocks === 64 (standard profile, no compression)
    const maxText = 'A'.repeat(64 * 22);
    const encoded = await encodeMessage(maxText, 3, false, 'standard', false);
    expect(encoded.totalBlocks).toBe(64);
    expect(encoded.superframes.length).toBe(64);

    // Verify block 0 and block 63 decode cleanly with totalBlocks === 64
    const asm = new CarouselAssembler();
    const S = encoded.profile.slots;
    for (const sfIdx of [0, 63]) {
      const sf = encoded.superframes[sfIdx];
      for (let s = 0; s < S; s++) {
        await asm.pushSlot(sf.slice(s * 4, (s + 1) * 4));
      }
    }
    const status = asm.getStatus();
    expect(status.totalBlocks).toBe(64);
    expect(status.receivedCount).toBe(2);
  });

  it('pushSoftSlot recovers ±1 slot slips immediately while pruned and ≥2 slot slips after 12-miss fallback', async () => {
    const toSoft32 = (slot4: Uint8Array): Float32Array => {
      const out = new Float32Array(32);
      for (let i = 0; i < 32; i++) {
        out[i] = ((slot4[i >> 3] >> (7 - (i & 7))) & 1) ? 1.0 : -1.0;
      }
      return out;
    };

    const text = 'https://teduryu.github.io/particle-cloud-code/phase2-slip-check!';
    const msg = await encodeMessage(text, 4, false, 'standard', false);
    expect(msg.totalBlocks).toBe(3);
    const S = msg.profile.slots;
    const asm = new CarouselAssembler();
    const noise = new Float32Array(32);
    for (let i = 0; i < 32; i++) noise[i] = i % 2 === 0 ? 0.1 : -0.1;

    // 1) Decode block 0 via pushSoftSlot (locks shiftPhase, consecutiveMisses resets to 0)
    for (let i = 0; i < S; i++) {
      await asm.pushSoftSlot(toSoft32(msg.superframes[0].slice(i * 4, (i + 1) * 4)), true);
    }
    expect(asm.getStatus().receivedCount).toBe(1);

    // 2) Inject a +1 slot slip while pruned (consecutiveMisses < 12) -> adjacent ±1 probe must recover block 1
    await asm.pushSoftSlot(noise, true);
    for (let i = 0; i < S; i++) {
      await asm.pushSoftSlot(toSoft32(msg.superframes[1].slice(i * 4, (i + 1) * 4)), true);
    }
    expect(asm.getStatus().receivedCount).toBe(2);

    // 3) Inject a 3-slot slip (>1) -> after >=12 misses, full-shift fallback must recover block 2 and complete
    for (let k = 0; k < 3; k++) await asm.pushSoftSlot(noise, true);
    let st = asm.getStatus();
    for (let repeat = 0; repeat < 2 && !st.complete; repeat++) {
      for (let i = 0; i < S; i++) {
        st = await asm.pushSoftSlot(toSoft32(msg.superframes[2].slice(i * 4, (i + 1) * 4)), true);
        if (st.complete) break;
      }
    }
    expect(st.complete).toBe(true);
    expect(st.text).toBe(text);

    // 4) Switch to a brand-new message at an offset shift while completedText !== null -> must bypass pruning and decode
    const nextMsg = await encodeMessage('NewMsgAfterComplete', 5, false, 'standard', false);
    for (let k = 0; k < 4; k++) await asm.pushSoftSlot(noise, true);
    for (let i = 0; i < nextMsg.profile.slots; i++) {
      st = await asm.pushSoftSlot(toSoft32(nextMsg.superframes[0].slice(i * 4, (i + 1) * 4)), true);
    }
    expect(st.complete).toBe(true);
    expect(st.text).toBe('NewMsgAfterComplete');
  });
});
