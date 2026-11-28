import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { env } from './env.js';

let messagingInstance = null;

/**
 * Checks whether all required Firebase Admin credentials are configured.
 *
 * @returns {boolean}
 */
export function isFirebaseConfigured() {
  return Boolean(
    env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY
  );
}

/**
 * Lazily initializes Firebase Admin and returns the Messaging instance,
 * or null if Firebase credentials are not configured.
 *
 * @returns {import('firebase-admin/messaging').Messaging | null}
 */
export function getFirebaseMessaging() {
  if (!firebaseConfig.isFirebaseConfigured()) {
    return null;
  }

  if (messagingInstance) {
    return messagingInstance;
  }

  const app =
    getApps().length > 0
      ? getApps()[0]
      : initializeApp({
          credential: cert({
            projectId: env.FIREBASE_PROJECT_ID,
            clientEmail: env.FIREBASE_CLIENT_EMAIL,
            privateKey: env.FIREBASE_PRIVATE_KEY,
          }),
        });

  messagingInstance = getMessaging(app);
  return messagingInstance;
}

export const firebaseConfig = {
  isFirebaseConfigured,
  getFirebaseMessaging,
};

export default firebaseConfig;
