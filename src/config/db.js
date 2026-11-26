import mongoose from 'mongoose';
import { env } from './env.js';

let listenersRegistered = false;

/**
 * Attaches runtime connection lifecycle listeners on mongoose.connection once
 * for operational visibility across disconnects, reconnects, and runtime errors.
 */
export function registerConnectionListeners() {
  if (listenersRegistered) {
    return;
  }

  mongoose.connection.on('error', (err) => {
    console.error('[DB] MongoDB runtime connection error:', err);
  });

  mongoose.connection.on('disconnected', () => {
    console.warn('[DB] MongoDB disconnected');
  });

  mongoose.connection.on('reconnected', () => {
    console.info('[DB] MongoDB reconnected');
  });

  listenersRegistered = true;
}

/**
 * Connects to MongoDB using Mongoose and logs connection status.
 * Exits the process on initial connection failure.
 */
export async function connectDB() {
  registerConnectionListeners();

  try {
    const conn = await mongoose.connect(env.MONGODB_URI);
    console.log(`[DB] MongoDB connected: ${conn.connection.host}`);
    return conn;
  } catch (error) {
    console.error('[DB] MongoDB initial connection failed:', error.message);
    process.exit(1);
  }
}

/**
 * Gracefully closes the active MongoDB connection.
 */
export async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.close();
  }
}
