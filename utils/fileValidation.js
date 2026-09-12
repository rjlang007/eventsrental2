const fs = require('fs');

const SIGNATURES = {
  'image/jpeg': (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  'image/png': (bytes) => bytes.slice(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'binary')),
  'image/webp': (bytes) => bytes.slice(0, 4).toString('ascii') === 'RIFF' && bytes.slice(8, 12).toString('ascii') === 'WEBP',
  'application/pdf': (bytes) => bytes.slice(0, 5).toString('ascii') === '%PDF-',
};

async function hasValidSignature(filePath, mimeType) {
  const check = SIGNATURES[mimeType];
  if (!check) return false;
  const bytes = await fs.promises.readFile(filePath);
  return check(bytes);
}

module.exports = { hasValidSignature };
