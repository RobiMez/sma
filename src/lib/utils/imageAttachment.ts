/**
 * Images get the treatment voice notes already had: encrypted to the room
 * owner and the sender, signed by the sender, in the sender's browser. The
 * server, and anyone holding the share link (`GET /api/pgp` is public and
 * `/api/images` serves by id), only ever sees ciphertext.
 *
 * This file is the part either side of the encryption. Before it: redraw the
 * picture so nothing but pixels leaves the phone. After it: decide whether the
 * decrypted bytes are a picture this app is willing to draw.
 */

/** What the picker accepts. Big phone photos are fine, they get scaled down. */
export const MAX_SOURCE_MB = 25;

/**
 * Ceiling for the re-encoded bytes. Armoring grows them by about 4/3 plus
 * line breaks, so 2MB lands near 2.75M characters, under the 3M the server
 * accepts (MAX_IMAGE_CHARS in /api/pgp).
 */
export const MAX_IMAGE_BYTES = 2_000_000;

// Tried in order until the result fits. A message card tops out around 830px
// and the lightbox at 768px, so 2048 on the long edge leaves room to zoom.
const ATTEMPTS = [
  { edge: 2048, quality: 0.85 },
  { edge: 1600, quality: 0.75 },
  { edge: 1280, quality: 0.7 }
];

export class ImageTooLargeError extends Error {}
export class ImageUnreadableError extends Error {}

export interface PreparedImage {
  bytes: Uint8Array;
  mime: string;
}

interface Decoded {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

async function decode(file: Blob): Promise<Decoded> {
  try {
    // from-image applies the EXIF rotation to the pixels, which matters
    // because the EXIF block is about to be thrown away with everything else.
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close()
    };
  } catch {
    // Safari's createImageBitmap refuses some things its <img> decodes fine
    // (SVG, HEIC on some versions), so try the element before giving up.
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (!img.naturalWidth || !img.naturalHeight) throw new ImageUnreadableError();
      return {
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        close: () => URL.revokeObjectURL(url)
      };
    } catch {
      URL.revokeObjectURL(url);
      throw new ImageUnreadableError();
    }
  }
}

const encode = (canvas: HTMLCanvasElement, type: string, quality: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));

/**
 * Redraws the picture on a canvas and re-encodes it.
 *
 * The redraw is what strips metadata: a canvas holds pixels and nothing else,
 * so EXIF GPS coordinates, camera make and serial, capture time, XMP edit
 * history and embedded thumbnails don't survive the trip. On an app whose
 * point is that the sender is anonymous, a phone photo carrying the street it
 * was taken on is a bigger leak than the image being unencrypted ever was.
 *
 * Side effects worth knowing: an animated GIF keeps only its first frame, and
 * an SVG is rasterised (so no scripts ride along either).
 */
export async function prepareImage(file: Blob): Promise<PreparedImage> {
  const img = await decode(file);
  try {
    for (const { edge, quality } of ATTEMPTS) {
      const scale = Math.min(1, edge / Math.max(img.width, img.height));
      const width = Math.max(1, Math.round(img.width * scale));
      const height = Math.max(1, Math.round(img.height * scale));

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new ImageUnreadableError();
      ctx.drawImage(img.source, 0, 0, width, height);

      let blob = await encode(canvas, 'image/webp', quality);
      if (blob?.type !== 'image/webp') {
        // Safari can't encode WebP and quietly hands back a PNG. JPEG instead,
        // which has no alpha, so paint white under the picture first or every
        // transparent pixel comes out black.
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        blob = await encode(canvas, 'image/jpeg', quality);
      }

      if (blob && blob.size <= MAX_IMAGE_BYTES) {
        return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type };
      }
    }
  } finally {
    img.close();
  }
  throw new ImageTooLargeError();
}

/** New images are armored PGP; anything sent before that is a plain data URI. */
export const isArmoredMessage = (stored: string) =>
  stored.startsWith('-----BEGIN PGP MESSAGE-----');

const hasBytes = (b: Uint8Array, at: number, sig: number[]) =>
  b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const hasAscii = (b: Uint8Array, at: number, s: string) =>
  hasBytes(
    b,
    at,
    [...s].map((c) => c.charCodeAt(0))
  );

/**
 * The type of a decrypted image, read from its first bytes rather than from
 * anything the sender labelled it as. Raster formats only: anything else is
 * refused, so a modified client can't get an SVG (scripts) or an HTML page
 * into a blob URL the owner's browser opens.
 */
export function sniffImageMime(b: Uint8Array): string | null {
  if (hasBytes(b, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (hasBytes(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (hasAscii(b, 0, 'GIF8')) return 'image/gif';
  if (hasAscii(b, 0, 'RIFF') && hasAscii(b, 8, 'WEBP')) return 'image/webp';
  if (hasAscii(b, 4, 'ftyp') && (hasAscii(b, 8, 'avif') || hasAscii(b, 8, 'avis'))) {
    return 'image/avif';
  }
  return null;
}
