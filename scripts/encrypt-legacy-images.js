// One-off: images sent before 2026-12-02 were stored as plain data URIs with
// their metadata intact. This strips them, encrypts them to the room owner and
// the sender, and replaces the plaintext copy.
//
//   node scripts/encrypt-legacy-images.js           dry run, changes nothing
//   node scripts/encrypt-legacy-images.js --write   replaces the images
//
// Back up the database first, and deploy the inbox's `legacy` support on both
// frontends first, or the encrypted images won't display. Safe to run again:
// it only ever picks up images that are still plaintext.
import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import * as openpgp from 'openpgp';
import sharp from 'sharp';

// Same long edge and chunk size the send page uses.
const MAX_EDGE = 2048;
const CHUNK = 1000;

const PLAINTEXT = { 'dataURI.0': /^data:/ };

/** Re-encodes the picture. sharp drops EXIF, XMP and comments unless asked not to. */
export async function stripImage(dataURI) {
  const match = /^data:image\/[\w.+-]+;base64,/.exec(dataURI);
  if (!match) throw new Error('not a base64 image');
  const source = Buffer.from(dataURI.slice(match[0].length), 'base64');

  const bytes = await sharp(source, { animated: true })
    .autoOrient() // the rotation lives in the EXIF block that's about to go
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 85 })
    .toBuffer();

  const meta = await sharp(bytes).metadata();
  if (meta.exif || meta.xmp || meta.iptc) throw new Error('metadata survived the strip');
  return bytes;
}

/** Encrypts to every key given. Unsigned: only the sender could sign it. */
export async function encryptImage(bytes, armoredKeys) {
  const encryptionKeys = await Promise.all(
    armoredKeys.map((armoredKey) => openpgp.readKey({ armoredKey }))
  );
  const armored = await openpgp.encrypt({
    message: await openpgp.createMessage({ binary: new Uint8Array(bytes) }),
    encryptionKeys
  });

  const recipients = (await openpgp.readMessage({ armoredMessage: armored })).getEncryptionKeyIDs();
  if (recipients.length !== encryptionKeys.length) throw new Error('a recipient key is missing');
  return armored.match(new RegExp(`[\\s\\S]{1,${CHUNK}}`, 'g'));
}

export async function run(db, { write = false, log = console.log } = {}) {
  const images = db.collection('images');
  const messages = db.collection('messages');
  const listeners = db.collection('listeners');
  const totals = { found: 0, done: 0, skipped: 0 };

  const ids = await images.find(PLAINTEXT).project({ _id: 1 }).toArray();
  for (const { _id } of ids) {
    totals.found++;
    try {
      const message = await messages.findOne({ image: _id });
      if (!message) throw new Error('no message points at it');
      const owner = await listeners.findOne({ messages: message._id });
      if (!owner?.pbKey) throw new Error('no room owner key');
      const sender = await listeners.findOne({ rid: message.author });

      const image = await images.findOne({ _id });
      const bytes = await stripImage(image.dataURI.join(''));
      const keys = [...new Set([owner.pbKey, sender?.pbKey].filter(Boolean))];
      const dataURI = await encryptImage(bytes, keys);

      if (write) {
        await images.updateOne({ _id, ...PLAINTEXT }, { $set: { dataURI, legacy: true } });
      }
      totals.done++;
      log(`${write ? 'encrypted' : 'would encrypt'} ${_id}`);
    } catch (error) {
      totals.skipped++;
      log(`skipped ${_id}: ${error.message}`);
    }
  }
  return totals;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const write = process.argv.includes('--write');
  await mongoose.connect(process.env.SECRET_MONGO_URI);
  try {
    const { found, done, skipped } = await run(mongoose.connection.db, { write });
    console.log(
      `${found} plaintext images: ${done} ${write ? 'encrypted' : 'ready'}, ${skipped} skipped`
    );
    if (!write) console.log('Dry run, nothing was changed. Run again with --write to apply.');
  } finally {
    await mongoose.disconnect();
  }
}