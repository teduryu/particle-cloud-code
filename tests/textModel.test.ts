import { describe, expect, it } from 'vitest';
import { packText, unpackText } from '../src/core/textModel.ts';
import { seeded } from './random.ts';

const pack = (text: string) => packText(new TextEncoder().encode(text));

describe('text compression', () => {
  it('restores every kind of text', () => {
    const samples = [
      'a',
      'https://teduryu.github.io/particle-cloud-code/',
      'https://example.com/search?q=%E3%81%82&lang=ja#top',
      'こんにちは！パーティクルクラウド検証テスト',
      '👩‍🚀 emoji, \u0000 control \n and ﾊﾝｶｸ',
      'WIFI:T:WPA;S:my network;P:p@ss\\;word;;',
      'x'.repeat(500),
    ];
    for (const text of samples) {
      expect(new TextDecoder().decode(unpackText(pack(text))!)).toBe(text);
    }
  });

  it('restores random bytes', () => {
    const rng = seeded(3);
    for (let n = 1; n < 120; n += 7) {
      const data = Uint8Array.from({ length: n }, () => rng() * 256);
      expect(Array.from(unpackText(packText(data))!)).toEqual(Array.from(data));
    }
  });

  it('about halves typical links', () => {
    expect(pack('https://teduryu.github.io/particle-cloud-code/').length).toBeLessThanOrEqual(26);
    expect(pack('https://www.youtube.com/watch?v=dQw4w9WgXcQ').length).toBeLessThanOrEqual(28);
  });

  it('never changes: packed bytes are part of the wire format', () => {
    const hex = Array.from(pack('https://apple.com'), (b) => b.toString(16).padStart(2, '0')).join('');
    expect(hex).toBe('83cd445957');
  });
});
