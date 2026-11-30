import mongoose from 'mongoose';
import { ApiError } from '../../shared/utils/ApiError.js';
import { Notification } from './notification.model.js';

/**
 * Builds the MongoDB filter for notifications visible to a specific store/user.
 *
 * @param {mongoose.Types.ObjectId} storeObjectId
 */
function buildVisibleFilter(storeObjectId) {
  return {
    $or: [
      { targetScope: 'ALL_STORES' },
      { targetScope: 'SINGLE_STORE', targetStoreId: storeObjectId },
    ],
  };
}

/**
 * Serializes a notification document for a store user with computed `isRead`
 * and without leaking other stores' IDs from `readByStores`.
 *
 * @param {Record<string, any>} doc
 * @param {string} userIdStr
 */
function formatNotificationForUser(doc, userIdStr) {
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const readByStores = Array.isArray(plain.readByStores) ? plain.readByStores : [];
  const isRead = readByStores.some((id) => String(id) === userIdStr);

  delete plain.readByStores;
  delete plain.__v;

  return {
    ...plain,
    isRead,
  };
}

/**
 * Lists paginated notifications visible to the authenticated user (ALL_STORES or targeted to them),
 * sorted newest first, with computed `isRead` per item and total `unreadCount`.
 *
 * @param {string} userId
 * @param {{ page?: number, limit?: number }} [query]
 */
export async function listUserNotifications(userId, query = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  const userIdStr = String(userId);
  const storeObjectId = new mongoose.Types.ObjectId(userIdStr);
  const visibleFilter = buildVisibleFilter(storeObjectId);
  const unreadFilter = {
    ...visibleFilter,
    readByStores: { $ne: storeObjectId },
  };

  const [docs, total, unreadCount] = await Promise.all([
    Notification.find(visibleFilter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Notification.countDocuments(visibleFilter),
    Notification.countDocuments(unreadFilter),
  ]);

  const items = docs.map((doc) => formatNotificationForUser(doc, userIdStr));

  return {
    items,
    unreadCount,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
}

/**
 * Marks a single visible notification as read for the authenticated user via $addToSet.
 *
 * @param {string} userId
 * @param {string} notificationId
 */
export async function markNotificationAsRead(userId, notificationId) {
  const userIdStr = String(userId);
  const storeObjectId = new mongoose.Types.ObjectId(userIdStr);
  const visibleFilter = buildVisibleFilter(storeObjectId);

  const updated = await Notification.findOneAndUpdate(
    {
      _id: notificationId,
      ...visibleFilter,
    },
    {
      $addToSet: { readByStores: storeObjectId },
    },
    { new: true }
  ).lean();

  if (!updated) {
    throw new ApiError(404, 'Notification not found');
  }

  return formatNotificationForUser(updated, userIdStr);
}

/**
 * Marks all visible notifications as read for the authenticated user.
 *
 * @param {string} userId
 */
export async function markAllNotificationsAsRead(userId) {
  const userIdStr = String(userId);
  const storeObjectId = new mongoose.Types.ObjectId(userIdStr);
  const visibleFilter = buildVisibleFilter(storeObjectId);

  const result = await Notification.updateMany(
    {
      ...visibleFilter,
      readByStores: { $ne: storeObjectId },
    },
    {
      $addToSet: { readByStores: storeObjectId },
    }
  );

  return {
    modifiedCount: result?.modifiedCount ?? 0,
    unreadCount: 0,
  };
}
