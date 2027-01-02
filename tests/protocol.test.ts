import { describe, expect, it } from 'vitest';
import {
  encodeMessage,
  EncodedMessage,
  FORMATS,
  MAX_BODY_BYTES,
  StreamReceiver,
} from '../src/core/protocol.ts';
import { DATA_ZONES } from '../src/core/zones.ts';
import { gaussian, seeded } from './random.ts';

const URL_TEXT = 'https://teduryu.github.io/particle-cloud-code/';

/** Soft values of one slot as a camera with the given noise would report them. */
function hear(msg: EncodedMessage, slot: number, rng: () => number, sigma: number, hidden?: Set<number>) {
  const states = msg.slotStates[slot % msg.slotStates.length];
  return Float32Array.from(states, (s, cell) =>
    hidden?.has(cell) ? 0.2 * gaussian(rng) : (2 * (s + sigma * gaussian(rng))) / sigma ** 2
  );
}

/** Slots needed from a given even start slot, or null after `limit`. */
function slotsUntilText(
  msg: EncodedMessage,
  start: number,
  rng: () => number,
  { sigma = 0.5, hidden = 0, limit = 400 } = {}
): number | null {
  const receiver = new StreamReceiver();
  const cells = new Set<number>();
  while (cells.size < hidden) cells.add(Math.floor(rng() * DATA_ZONES));
  for (let i = 0; i < limit; i++) {
    receiver.setSlot(i, hear(msg, start + i, rng, sigma, cells));
    const status = receiver.decode();
    if (status.complete) {
      expect(status.text).toBe(msg.text);
      expect(status.progress).toBe(1);
      return i + 1;
    }
  }
  return null;
}

describe('stream protocol', () => {
  it('offers formats whose stream length is even, so pilot polarity tells slot parity', () => {
    for (const f of FORMATS) expect(f.period % 2).toBe(0);
  });

  it('reads short messages in a few slots from any starting point', () => {
    const rng = seeded(11);
    for (const text of ['QuickStart!', 'HELLO-PCC-V6.0!', URL_TEXT]) {
      const msg = encodeMessage(text);
      for (let start = 0; start < msg.slotStates.length; start += 6) {
        const needed = slotsUntilText(msg, start, rng);
        expect(needed).not.toBe(null);
        expect(needed!).toBeLessThanOrEqual(text === URL_TEXT ? 6 : 5);
      }
    }
  });

  it('still reads with four of ten cells hidden by a reflection', () => {
    const rng = seeded(12);
    const msg = encodeMessage(URL_TEXT);
    for (let trial = 0; trial < 10; trial++) {
      const needed = slotsUntilText(msg, 2 * trial, rng, { hidden: 24 });
      expect(needed).not.toBe(null);
      expect(needed!).toBeLessThanOrEqual(11);
    }
  });

  it('handles every frame size, several blocks and the empty text', () => {
    const rng = seeded(13);
    const noise = (n: number) =>
      Array.from({ length: n }, () => String.fromCharCode(33 + Math.floor(rng() * 90))).join('');
    const used = new Set<number>();
    for (const n of [0, 1, 3, 5, 8, 12, 18, 26, 40, 60, 90, 120, 260, 700]) {
      const msg = encodeMessage(noise(n));
      used.add(msg.format.id);
      expect(slotsUntilText(msg, 4, rng)).not.toBe(null);
    }
    expect(used.size).toBeGreaterThan(9);
  }, 60_000);

  it('refuses text that does not fit, in words the page can show', () => {
    const rng = seeded(14);
    const text = Array.from({ length: 3 * MAX_BODY_BYTES }, () =>
      String.fromCharCode(33 + Math.floor(rng() * 90))
    ).join('');
    expect(() => encodeMessage(text)).toThrow('長すぎるため送れません');
  });

  it('follows when the sender switches to another message', () => {
    const rng = seeded(15);
    const first = encodeMessage(Array.from({ length: 300 }, (_, i) => (i * i * 31) % 97).join(','));
    const second = encodeMessage(URL_TEXT);
    const receiver = new StreamReceiver();
    for (let i = 0; i < 10; i++) {
      receiver.setSlot(i, hear(first, i, rng, 0.5));
      receiver.decode();
    }
    let status = receiver.getStatus();
    expect(status.complete).toBe(false);
    for (let i = 10; i < 60 && !status.complete; i++) {
      receiver.setSlot(i, hear(second, i, rng, 0.5));
      status = receiver.decode();
    }
    expect(status.text).toBe(URL_TEXT);
  });

  it('reads nothing into noise', () => {
    const rng = seeded(16);
    for (const level of [1, 3, 6]) {
      for (let run = 0; run < 3; run++) {
        const receiver = new StreamReceiver();
        for (let slot = 0; slot < 60; slot++) {
          receiver.setSlot(slot, Float32Array.from({ length: DATA_ZONES }, () => level * gaussian(rng)));
          expect(receiver.decode().frameBytes).toBe(null);
        }
      }
    }
  }, 60_000);
});
