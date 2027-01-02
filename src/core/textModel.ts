/**
 * Compact coding for short texts and URLs.
 *
 * General compressors need a few hundred bytes before they gain anything, while a typical payload
 * here is a 20..60 byte URL. This is a small context-mixing model (orders 1-4) whose statistics are
 * warmed up on a built-in sample before the first byte, followed by an arithmetic coder.
 *
 * All arithmetic is integer so that every device computes identical probabilities.
 * The sample and every constant below are part of the wire format: changing them breaks decoding.
 */

const WARMUP = [
  'https://www.google.com/search?q= https://www.youtube.com/watch?v= https://youtu.be/ ',
  'https://github.com/ https://x.com/ https://twitter.com/ https://www.instagram.com/ https://note.com/ ',
  'https://maps.app.goo.gl/ https://docs.google.com/document/d/ https://drive.google.com/file/d/ ',
  'https://example.com/index.html https://www.amazon.co.jp/dp/ https://ja.wikipedia.org/wiki/ https://qiita.com/ ',
  'https://user.github.io/project/ https://app.vercel.app/ https://site.pages.dev/ https://api.workers.dev/ ',
  'https://www.city.tokyo.lg.jp/ https://www.u-tokyo.ac.jp/ https://shop.co.jp/ https://blog.ne.jp/ https://event.or.jp/ ',
  'http://localhost:3000/ http://192.168.1.1/ mailto:info@example.com user.name@gmail.com ',
  'WIFI:T:WPA;S:network;P:password;; BEGIN:VCARD VERSION:3.0 TEL:+81-90-0000-0000 END:VCARD ',
  '/about /contact /login /news /item /user /page /posts /blog /docs /products /category /images/photo.jpg /file.pdf ',
  '?id=1 &page=2 &lang=ja ?utm_source=qr&utm_medium=code&utm_campaign=2026 #section ?ref=share &t=10s ',
  'Hello, world! Thank you. Please open this link. The password is on the card. See you at the station at 10:30. ',
  'connect device share hello test message data camera screen project event ticket member school office ',
  '2026/12/31 2027-01-01 12:00 0123456789 1000 2000 100 50% ',
  'こんにちは。ありがとうございます。よろしくお願いします。お疲れ様です。これはテストです。',
  '東京都 大阪府 京都市 駅前 集合 時間 場所 明日 今日 です ます でした ました してください しました ',
  'について という ものです することができます ください。ですか？ サイト アプリ スマートフォン カメラ テスト メッセージ リンク ',
  'https://',
].join('');

const ORDERS = 5; // order-0..4
const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;

const STRETCH = new Int32Array(4096);
function squash(x: number): number {
  // Integer logistic: 4096 / (1 + e^(-x/256)), interpolated from a fixed table.
  if (x > 2047) return 4095;
  if (x < -2047) return 1;
  const w = x & 127;
  const i = (x >> 7) + 16;
  return (SQUASH_TABLE[i] * (128 - w) + SQUASH_TABLE[i + 1] * w + 64) >> 7;
}
const SQUASH_TABLE = [
  1, 2, 4, 6, 10, 17, 27, 45, 74, 120, 194, 311, 488, 747, 1101, 1546, 2048, 2550, 2995, 3349, 3608,
  3785, 3902, 3976, 4022, 4051, 4069, 4079, 4086, 4090, 4092, 4094, 4095,
];
{
  let p = 0;
  for (let x = -2047; x <= 2047; x++) {
    const v = squash(x);
    for (let i = p; i <= v; i++) STRETCH[i] = x;
    p = Math.max(p, v + 1);
  }
  for (let i = p; i < 4096; i++) STRETCH[i] = 2047;
}

/** Adaptation rate by visit count, in 1/65536 (about 1 / (n + 1.6), floored near 1/12). */
const RATE = [40960, 25206, 18204, 14247, 11703, 9930, 8623, 7620, 6826, 6183, 5650];

class Model {
  private readonly probs = Array.from({ length: ORDERS }, () => new Uint16Array(HASH_SIZE).fill(2048 << 4));
  private readonly counts = Array.from({ length: ORDERS }, () => new Uint8Array(HASH_SIZE));
  private readonly weights = new Int32Array(ORDERS * 8);
  private readonly slots = new Int32Array(ORDERS);
  private readonly inputs = new Int32Array(ORDERS);
  private readonly hashes = new Int32Array(ORDERS);
  private history = 0;
  private partial = 1;
  private weightSet = 0;
  private p = 2048;

  constructor() {
    for (let i = 0; i < this.weights.length; i++) this.weights[i] = 22000;
    this.startByte();
  }

  clone(): Model {
    const m: Model = Object.create(Model.prototype);
    return Object.assign(m, {
      probs: this.probs.map((a) => a.slice()),
      counts: this.counts.map((a) => a.slice()),
      weights: this.weights.slice(),
      slots: this.slots.slice(),
      inputs: this.inputs.slice(),
      hashes: this.hashes.slice(),
      history: this.history,
      partial: this.partial,
      weightSet: this.weightSet,
      p: this.p,
    });
  }

  private startByte(): void {
    let h = 0;
    for (let o = 0; o < ORDERS; o++) {
      this.hashes[o] = Math.imul(h + o + 1, 0x2f0b4c47) | 0;
      h = Math.imul(h ^ (((this.history >>> (8 * o)) & 0xff) + 1), 0x3d4d51cb) | 0;
    }
    this.partial = 1;
  }

  /** Probability that the next bit is 1, in (0, 4096). */
  predict(): number {
    let dot = 0;
    let confident = 0;
    for (let o = 0; o < ORDERS; o++) {
      const slot = (Math.imul(this.hashes[o] ^ Math.imul(this.partial, 0x9e3779b1), 0x5bd1e995) >>> (32 - HASH_BITS)) | 0;
      this.slots[o] = slot;
      const n = this.counts[o][slot];
      if (n > 0) confident = o;
      // Unseen contexts say nothing; contexts seen once or twice speak more quietly.
      const st = STRETCH[this.probs[o][slot] >> 4];
      this.inputs[o] = n === 0 ? 0 : n === 1 ? (st * 3) >> 2 : st;
    }
    this.weightSet = confident * ORDERS;
    for (let o = 0; o < ORDERS; o++) dot += this.inputs[o] * this.weights[this.weightSet + o];
    this.p = Math.max(1, Math.min(4095, squash(Math.max(-2047, Math.min(2047, Math.trunc(dot / 65536))))));
    return this.p;
  }

  update(bit: number): void {
    const err = (bit << 12) - this.p;
    for (let o = 0; o < ORDERS; o++) {
      const w = this.weightSet + o;
      this.weights[w] += (this.inputs[o] * err * 6 + 0x2000) >> 14;
      const slot = this.slots[o];
      const n = this.counts[o][slot];
      const target = bit ? 65535 : 0;
      const cur = this.probs[o][slot];
      this.probs[o][slot] = cur + Math.trunc(((target - cur) * RATE[n]) / 65536);
      if (n < RATE.length - 1) this.counts[o][slot] = n + 1;
    }
    this.partial = (this.partial << 1) | bit;
    if (this.partial >= 256) {
      this.history = ((this.history << 8) | (this.partial & 0xff)) | 0;
      this.startByte();
    }
  }
}

let warm: Model | null = null;
function freshModel(): Model {
  if (!warm) {
    warm = new Model();
    for (const byte of new TextEncoder().encode(WARMUP)) {
      for (let i = 7; i >= 0; i--) {
        warm.predict();
        warm.update((byte >> i) & 1);
      }
    }
  }
  return warm.clone();
}

/** Probability (of 4096) of "text ends here", asked before each byte after the first. */
const END_P = 96;

function split(lo: number, hi: number, p1: number): number {
  return lo + Math.floor(((hi - lo) * p1) / 4096);
}

/** Encode UTF-8 bytes. The result has no length field; the frame supplies its byte count. */
export function packText(text: Uint8Array): Uint8Array {
  const model = freshModel();
  const out: number[] = [];
  let lo = 0;
  let hi = 0xffffffff;
  const put = (bit: number, p1: number) => {
    const mid = split(lo, hi, p1);
    if (bit) hi = mid;
    else lo = mid + 1;
    while (Math.floor(lo / 0x1000000) === Math.floor(hi / 0x1000000)) {
      out.push(Math.floor(hi / 0x1000000));
      lo = (lo % 0x1000000) * 256;
      hi = (hi % 0x1000000) * 256 + 255;
    }
  };
  text.forEach((byte, n) => {
    if (n > 0) put(0, END_P);
    for (let i = 7; i >= 0; i--) {
      const bit = (byte >> i) & 1;
      put(bit, model.predict());
      model.update(bit);
    }
  });
  put(1, END_P);
  // Shortest tail that stays inside [lo, hi] when the decoder pads with zero bytes.
  for (let keep = 0; keep <= 4; keep++) {
    const unit = 256 ** (4 - keep);
    const v = Math.ceil(lo / unit) * unit;
    if (v <= hi) {
      for (let i = 0; i < keep; i++) out.push(Math.floor(v / 256 ** (3 - i)) & 0xff);
      break;
    }
  }
  while (out.length > 0 && out[out.length - 1] === 0) out.pop();
  return Uint8Array.from(out);
}

/** Inverse of packText; null when the data cannot be a packed text. */
export function unpackText(data: Uint8Array, maxBytes = 65536): Uint8Array | null {
  const model = freshModel();
  const out: number[] = [];
  let pos = 0;
  const nextByte = () => (pos < data.length ? data[pos++] : (pos++, 0));
  let lo = 0;
  let hi = 0xffffffff;
  let code = 0;
  for (let i = 0; i < 4; i++) code = code * 256 + nextByte();
  const get = (p1: number): number => {
    const mid = split(lo, hi, p1);
    const bit = code <= mid ? 1 : 0;
    if (bit) hi = mid;
    else lo = mid + 1;
    while (Math.floor(lo / 0x1000000) === Math.floor(hi / 0x1000000)) {
      lo = (lo % 0x1000000) * 256;
      hi = (hi % 0x1000000) * 256 + 255;
      code = (code % 0x1000000) * 256 + nextByte();
    }
    return bit;
  };
  while (out.length < maxBytes) {
    if (out.length > 0 && get(END_P)) return Uint8Array.from(out);
    if (pos > data.length + 8) return null;
    let byte = 1;
    while (byte < 256) {
      const bit = get(model.predict());
      model.update(bit);
      byte = (byte << 1) | bit;
    }
    out.push(byte & 0xff);
  }
  return null;
}
