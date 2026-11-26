import mongoose from 'mongoose';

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
  }
);

export const User = mongoose.model('User', userSchema);

export default User;
