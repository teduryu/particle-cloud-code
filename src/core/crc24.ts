/**
 * CRC-24 (RFC 4880 / OpenPGP polynomial 0x864CFB, init = 0xB704CE, no reflection).
 * Provides 256x lower false-accept probability than CRC-16 (~6e-8 per candidate).
 */

const CRC24_POLY = 0x864cfb;
const CRC24_INIT = 0xb704ce;

const CRC24_TABLE = new Uint32Array(256);

(function initCrc24Table() {
  for (let i = 0; i < 256; i++) {
    let crc = i << 16;
    for (let bit = 0; bit < 8; bit++) {
      crc <<= 1;
      if ((crc & 0x1000000) !== 0) {
        crc ^= CRC24_POLY;
      }
    }
    CRC24_TABLE[i] = crc & 0xffffff;
  }
})();

export function crc24(data: Uint8Array, offset = 0, length = data.length - offset): number {
  if (offset < 0 || length < 0 || offset + length > data.length) {
    throw new RangeError(
      `crc24 slice out of bounds: offset=${offset}, length=${length}, data.length=${data.length}`
    );
  }
  let crc = CRC24_INIT;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    const idx = ((crc >> 16) ^ data[i]) & 0xff;
    crc = ((crc << 8) ^ CRC24_TABLE[idx]) & 0xffffff;
  }
  return crc;
}
