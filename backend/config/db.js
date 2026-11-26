import mongoose from 'mongoose';

mongoose.connection.on('error', (error) => {
  console.error('MongoDB connection error', { name: error.name });
});

export async function connectDatabase(uri) {
  try {
    await mongoose.connect(uri, { bufferCommands: false });
  } catch (error) {
    throw new Error('MongoDB connection failed. Check MONGODB_URI and database availability.', {
      cause: error,
    });
  }
}

export function isDatabaseConnected() {
  return mongoose.connection.readyState === mongoose.ConnectionStates.connected;
}

export function disconnectDatabase() {
  return mongoose.disconnect();
}
