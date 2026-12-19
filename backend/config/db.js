import mongoose from 'mongoose';

let connectionAttempt = null;

mongoose.connection.on('error', (error) => {
  console.error('MongoDB connection error', { name: error.name });
});

mongoose.connection.on('connected', () => {
  console.info('MongoDB connection ready');
});

mongoose.connection.on('disconnected', () => {
  console.warn('MongoDB connection lost');
});

mongoose.connection.on('reconnected', () => {
  console.info('MongoDB connection re-established');
});

export async function connectDatabase(uri) {
  if (isDatabaseConnected()) return;
  if (connectionAttempt) return connectionAttempt;

  const options = {
    bufferCommands: false,
    serverSelectionTimeoutMS: 10_000,
    connectTimeoutMS: 10_000,
    socketTimeoutMS: 45_000,
  };

  connectionAttempt = (async () => {
    try {
      await mongoose.connect(uri, options);
    } catch (error) {
      throw new Error('MongoDB connection failed. Check MONGODB_URI and database availability.', {
        cause: error,
      });
    }
  })();

  try {
    await connectionAttempt;
  } finally {
    connectionAttempt = null;
  }
}

export function isDatabaseConnected() {
  return mongoose.connection.readyState === mongoose.ConnectionStates.connected;
}

export async function waitForDatabase(timeoutMs = 10_000) {
  if (isDatabaseConnected()) return true;
  if (!connectionAttempt) return false;

  let timer;
  try {
    await Promise.race([
      connectionAttempt,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('MongoDB readiness wait timed out.')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return isDatabaseConnected();
}

export async function disconnectDatabase() {
  connectionAttempt = null;
  return mongoose.disconnect();
}
