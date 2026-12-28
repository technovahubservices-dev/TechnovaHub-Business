import mongoose from 'mongoose';

let connectionAttempt = null;
let databaseInitializationComplete = false;

const PERMANENT_INDEX_ERROR_CODES = new Set([85, 11000]);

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

export function beginDatabaseInitialization() {
  databaseInitializationComplete = false;
}

export function markDatabaseInitializationComplete() {
  databaseInitializationComplete = true;
}

export function markDatabaseInitializationFailed() {
  databaseInitializationComplete = false;
}

export function isDatabaseInitializationComplete() {
  return databaseInitializationComplete;
}

export function isDatabaseReady() {
  return isDatabaseConnected() && databaseInitializationComplete;
}

export function shouldRetryDatabaseInitialization(error) {
  if (!error) return true;
  if (PERMANENT_INDEX_ERROR_CODES.has(Number(error.code)) || (error.name === 'MongoServerError' && /index build failed|cannot create index|index already exists/i.test(String(error.message)))) return false;
  return error.cause && error.cause !== error ? shouldRetryDatabaseInitialization(error.cause) : true;
}

export async function waitForDatabase(timeoutMs = 10_000) {
  if (isDatabaseReady()) return true;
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
  return isDatabaseReady();
}

export async function disconnectDatabase() {
  connectionAttempt = null;
  databaseInitializationComplete = false;
  return mongoose.disconnect();
}
