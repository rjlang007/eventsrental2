const fs = require('fs');
const os = require('os');
const path = require('path');
const { hasValidSignature } = require('../../utils/fileValidation');

describe('hasValidSignature', () => {
  let tempFile;

  afterEach(async () => {
    if (tempFile) await fs.promises.unlink(tempFile).catch(() => {});
    tempFile = null;
  });

  test('accepts a JPEG signature', async () => {
    tempFile = path.join(os.tmpdir(), `rental-jpeg-${Date.now()}.bin`);
    await fs.promises.writeFile(tempFile, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    await expect(hasValidSignature(tempFile, 'image/jpeg')).resolves.toBe(true);
  });

  test('rejects a mislabeled file', async () => {
    tempFile = path.join(os.tmpdir(), `rental-html-${Date.now()}.bin`);
    await fs.promises.writeFile(tempFile, Buffer.from('<script>alert(1)</script>'));
    await expect(hasValidSignature(tempFile, 'image/png')).resolves.toBe(false);
  });
});