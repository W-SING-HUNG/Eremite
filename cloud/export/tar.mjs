export const tarBlockBytes = 512;

export function tarHeader(name, size, timestamp) {
  if (!/^[a-z0-9][a-z0-9._/-]*$/u.test(name) || name.length > 100 || name.split('/').some(part => part === '..' || part === '.' || !part)) {
    throw new TypeError('invalid archive path');
  }
  const header = Buffer.alloc(tarBlockBytes);
  const writeOctal = (value, offset, width) => {
    if (!Number.isSafeInteger(value) || value < 0 || value.toString(8).length >= width) throw new RangeError('invalid archive value');
    header.write(value.toString(8).padStart(width - 1, '0'), offset, width - 1, 'ascii');
  };
  header.write(name, 0, 100, 'ascii');
  writeOctal(0o600, 100, 8);
  writeOctal(0, 108, 8);
  writeOctal(0, 116, 8);
  writeOctal(size, 124, 12);
  writeOctal(timestamp, 136, 12);
  header.fill(0x20, 148, 156);
  header.write('0', 156, 'ascii');
  header.write('ustar\0' + '00', 257, 'ascii');
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return header;
}

export function tarPadding(size) {
  return Buffer.alloc((tarBlockBytes - size % tarBlockBytes) % tarBlockBytes);
}
