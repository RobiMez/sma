import mongoose from 'mongoose';

const ImageFileSchema = new mongoose.Schema({
  timestamp: { type: Date, default: Date.now },
  dataURI: [{ type: String, default: '' }],
  blurhash: { type: String, default: '' },
  nsfw: { type: Boolean, default: false },
  // Set only by hand in the database, on an image that was sent in the clear
  // before 2026-12-02 and encrypted afterwards. Such an image has no
  // sender signature, because only the sender's browser could have made one,
  // and this is what tells the inbox not to expect it. PATCH /api/pgp never
  // writes it, so a sender can't use it to skip the signature check.
  convertedAt: { type: Date }
});

export default mongoose.models.Image || mongoose.model('Image', ImageFileSchema);
