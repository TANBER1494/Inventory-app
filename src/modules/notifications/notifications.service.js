import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import firebaseConfig from '../../config/firebase.js';
import { ApiError } from '../../shared/utils/ApiError.js';
import { User } from '../auth/user.model.js';
import { Notification } from './notification.model.js';

/**
 * Builds the MongoDB filter for notifications visible to a specific store/user.
 * ADMIN users only see notifications explicitly targeted to their account
 * (targetScope: 'SINGLE_STORE', targetStoreId: userId) rather than store-only
 * ALL_STORES broadcasts.
 *
 * @param {mongoose.Types.ObjectId} storeObjectId
 * @param {string | null} [userRole]
 */
function buildVisibleFilter(storeObjectId, userRole = null) {
  if (userRole === 'ADMIN') {
    return {
      targetScope: 'SINGLE_STORE',
      targetStoreId: storeObjectId,
    };
  }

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
 * Lists paginated notifications visible to the authenticated user (ALL_STORES or targeted to them;
 * for ADMIN users, strictly SINGLE_STORE notifications targeted to that admin), sorted newest first,
 * with computed `isRead` per item and total `unreadCount`.
 *
 * @param {string} userId
 * @param {{ page?: number, limit?: number }} [query]
 * @param {{ userRole?: string | null }} [options]
 */
export async function listUserNotifications(userId, query = {}, { userRole = null } = {}) {
  const page = query.page ?? 1;
  const limit = query.limit ?? 20;
  const userIdStr = String(userId);
  const storeObjectId = new mongoose.Types.ObjectId(userIdStr);
  const visibleFilter = buildVisibleFilter(storeObjectId, userRole);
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
 * @param {{ userRole?: string | null }} [options]
 */
export async function markNotificationAsRead(userId, notificationId, { userRole = null } = {}) {
  const userIdStr = String(userId);
  const storeObjectId = new mongoose.Types.ObjectId(userIdStr);
  const visibleFilter = buildVisibleFilter(storeObjectId, userRole);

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
 * @param {{ userRole?: string | null }} [options]
 */
export async function markAllNotificationsAsRead(userId, { userRole = null } = {}) {
  const userIdStr = String(userId);
  const storeObjectId = new mongoose.Types.ObjectId(userIdStr);
  const visibleFilter = buildVisibleFilter(storeObjectId, userRole);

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

/**
 * Creates a persistent STORE_SYNCED notification and sends an FCM push to `store_<admin._id>`
 * for every active ADMIN user whenever an OWNER store finishes syncing the master catalog.
 *
 * FCM delivery failures are logged rather than thrown so store sync completion is never blocked.
 *
 * @param {{
 *   store: { _id: import('mongoose').Types.ObjectId | string, storeName: string },
 *   catalogVersion: number,
 * }} params
 */
export async function notifyAdminsOnStoreSync({ store, catalogVersion }) {
  const activeAdmins = await User.find({ role: 'ADMIN', isActive: true })
    .select('_id')
    .lean();

  if (activeAdmins.length === 0) {
    return [];
  }

  const title = 'مزامنة كتالوج جديدة';
  const body = `قام متجر ${store.storeName} بمزامنة الكتالوج (نسخة #${catalogVersion})`;
  const messaging = firebaseConfig.getFirebaseMessaging();
  const createdNotifications = [];

  for (const admin of activeAdmins) {
    const notification = new Notification({
      title,
      body,
      type: 'STORE_SYNCED',
      catalogVersion,
      actionUrl: null,
      targetScope: 'SINGLE_STORE',
      targetStoreId: admin._id,
      readByStores: [],
      createdBy: store._id,
    });

    await notification.save();
    createdNotifications.push(notification);

    const topic = `store_${admin._id.toString()}`;
    const message = {
      topic,
      notification: {
        title: notification.title,
        body: notification.body,
      },
      data: {
        type: notification.type,
        notificationId: notification._id.toString(),
        catalogVersion: String(catalogVersion),
        actionUrl: '',
        storeId: store._id.toString(),
        storeName: store.storeName,
      },
    };

    if (!messaging) {
      if (env.NODE_ENV === 'production') {
        console.warn(
          '[FCM Admin Sync Notify Skipped] Notification persisted in MongoDB, but Firebase credentials are not configured.'
        );
      } else if (env.NODE_ENV !== 'test') {
        console.info('[FCM Simulated Admin Sync Notify]', JSON.stringify(message));
      }
      continue;
    }

    try {
      await messaging.send(message);
    } catch (err) {
      console.warn(
        `[FCM Admin Sync Notify Failed] topic=${topic}:`,
        err?.message || err
      );
    }
  }

  return createdNotifications;
}
