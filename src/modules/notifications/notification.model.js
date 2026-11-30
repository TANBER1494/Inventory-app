import mongoose from 'mongoose';

export const NOTIFICATION_TYPES = [
  'CATALOG_UPDATE',
  'APP_UPDATE',
  'GENERAL',
  'STORE_SYNCED',
  'SUBSCRIPTION_ALERT',
  'ACCOUNT_ACTIVATION',
];
export const NOTIFICATION_TARGET_SCOPES = ['ALL_STORES', 'SINGLE_STORE'];

/**
 * Validates that catalogVersion is either null or a non-negative safe integer.
 *
 * @param {number | null} value
 * @returns {boolean}
 */
function isNullableNonNegativeInteger(value) {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

const notificationSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    body: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2000,
    },
    type: {
      type: String,
      enum: NOTIFICATION_TYPES,
      default: 'CATALOG_UPDATE',
      required: true,
    },
    catalogVersion: {
      type: Number,
      default: null,
      validate: {
        validator: isNullableNonNegativeInteger,
        message: 'catalogVersion must be null or a non-negative integer',
      },
    },
    actionUrl: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: null,
    },
    targetScope: {
      type: String,
      enum: NOTIFICATION_TARGET_SCOPES,
      default: 'ALL_STORES',
      required: true,
    },
    targetStoreId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    readByStores: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'User',
        },
      ],
      default: [],
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

notificationSchema.index({ targetScope: 1, createdAt: -1 });
notificationSchema.index({ targetStoreId: 1, createdAt: -1 });
notificationSchema.index({ createdAt: -1 });

export const Notification = mongoose.model('Notification', notificationSchema);

export default Notification;
