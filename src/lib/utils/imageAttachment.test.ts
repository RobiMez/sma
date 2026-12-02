import { describe, expect, it } from 'vitest';
import { isArmoredMessage, sniffImageMime } from './imageAttachment';

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? ascii(p) : p)));

describe('sniffImageMime', () => {
  it('reads the raster formats from their magic bytes', () => {
    expect(sniffImageMime(bytes([0xff, 0xd8, 0xff, 0xe0], [0, 0]))).toBe('image/jpeg');
    expect(sniffImageMime(bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(sniffImageMime(bytes('GIF89a'))).toBe('image/gif');
    expect(sniffImageMime(bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageMime(bytes([0, 0, 0, 0x1c], 'ftypavif'))).toBe('image/avif');
  });

  // The decrypted bytes are whatever the sender's client chose, and a blob URL
  // of the wrong type is a way to run script in the room owner's origin.
  it('refuses anything that is not a raster image', () => {
    expect(sniffImageMime(bytes('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull();
    expect(sniffImageMime(bytes('<!doctype html><script>'))).toBeNull();
    expect(sniffImageMime(bytes('RIFF', [1, 2, 3, 4], 'WAVEfmt '))).toBeNull();
    expect(sniffImageMime(new Uint8Array())).toBeNull();
  });

  it('does not read past a short buffer', () => {
    expect(sniffImageMime(bytes([0xff, 0xd8]))).toBeNull();
    expect(sniffImageMime(bytes('RIFF'))).toBeNull();
  });
});

describe('isArmoredMessage', () => {
  it('tells an encrypted image from a legacy data URI', () => {
    expect(isArmoredMessage('-----BEGIN PGP MESSAGE-----\n\nwcFMA...')).toBe(true);
    expect(isArmoredMessage('data:image/png;base64,iVBORw0KGgo=')).toBe(false);
  });
});
