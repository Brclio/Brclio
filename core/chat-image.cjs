// Chat accepts raster images that the desktop client can preview.
const maxImageBytes = 100_000_000;
const imagePartBytes = 4_000_000;
const imageFormats = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/avif': 'avif'
};
function detectImageMime(bytes) {
  const matches = (offset, values) => values.every((value, index) => bytes[offset + index] === value);
  const tag = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (matches(0, [137, 80, 78, 71, 13, 10, 26, 10])) return 'image/png';
  if (matches(0, [255, 216, 255])) return 'image/jpeg';
  if (tag(0) === 'GIF8' && [55, 57].includes(bytes[4]) && bytes[5] === 97) return 'image/gif';
  if (tag(0) === 'RIFF' && tag(8) === 'WEBP') return 'image/webp';
  if (tag(4) === 'ftyp') {
    // AVIF can use "mif1" as the major brand with "avif" in the compatible list.
    const size = ((bytes[0] * 256 + bytes[1]) * 256 + bytes[2]) * 256 + bytes[3];
    for (let offset = 8; offset + 4 <= Math.min(size, bytes.length); offset += 4) {
      if (offset !== 12 && ['avif', 'avis'].includes(tag(offset))) return 'image/avif';
    }
  }
  return null;
}
module.exports = {detectImageMime, imageFormats, maxImageBytes, imagePartBytes};
