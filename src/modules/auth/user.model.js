import mongoose from 'mongoose';

/**
 * Removes sensitive hashes and internal version metadata when serializing User documents.
 *
 * @param {unknown} _doc
 * @param {Record<string, unknown>} ret
 * @returns {Record<string, unknown>}
 */
function stripSensitiveFields(_doc, ret) {
  delete ret.passwordHash;
  delete ret.refreshTokenHash;
  delete ret.__v;
  return ret;
}

const userSchema = new mongoose.Schema(
  {
    googleId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
    },
    storeName: {
      type: String,
      required: true,
      trim: true,
    },
    role: {
      type: String,
      enum: ['OWNER', 'ADMIN'],
      default: 'OWNER',
    },
    refreshTokenHash: {
      type: String,
      select: false,
    },
    lastSyncedCatalogVersion: {
      type: Number,
      default: 0,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
    toJSON: { transform: stripSensitiveFields },
    toObject: { transform: stripSensitiveFields },
  }
);

export const User = mongoose.model('User', userSchema);

export default User;
