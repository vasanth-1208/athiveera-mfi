import mongoose from 'mongoose';
import { ENV } from './env';
import { setMadathukulamConnection } from './tenantContext';
import '../models';

let mongod: { getUri(): string; stop(): Promise<void> } | null = null;
let madathukulamConn: mongoose.Connection | null = null;

export async function connectDB(): Promise<void> {
  try {
    let uri = ENV.MONGODB_URI;

    if (!uri) {
      console.log('No MONGODB_URI provided in environment. Initializing MongoMemoryServer for development/testing...');
      const memoryPkg = 'mongodb-memory-server';
      const { MongoMemoryServer } = require(memoryPkg);
      mongod = await MongoMemoryServer.create();
      uri = mongod!.getUri();
      console.log(`MongoMemoryServer running at: ${uri}`);
    } else {
      if (uri && uri.endsWith('/')) {
        uri = `${uri}athiveera_mfi?retryWrites=true&w=majority`;
      }
      console.log(`Connecting to Primary MongoDB at: ${uri.replace(/\/\/[^:]+:[^@]+@/, '//***:***@')}`);
    }

    await mongoose.connect(uri);
    console.log('Primary MongoDB (Pollachi) connected successfully.');

    // Connect to Madathukulam cluster if configured
    const mdUri = ENV.MONGODB_URI_MADATHUKULAM;
    if (mdUri) {
      console.log(`Connecting to Madathukulam MongoDB at: ${mdUri.replace(/\/\/[^:]+:[^@]+@/, '//***:***@')}`);
      madathukulamConn = await mongoose.createConnection(mdUri).asPromise();
      setMadathukulamConnection(madathukulamConn);
      console.log('Madathukulam MongoDB connected successfully.');
    } else {
      console.log('Notice: MONGODB_URI_MADATHUKULAM not set; running in single-database mode.');
    }
  } catch (error) {
    console.error('MongoDB connection error:', error);
    process.exit(1);
  }
}

export async function disconnectDB(): Promise<void> {
  try {
    await mongoose.disconnect();
    if (madathukulamConn) {
      await madathukulamConn.close();
      setMadathukulamConnection(null);
    }
    if (mongod) {
      await mongod.stop();
    }
    console.log('MongoDB disconnected.');
  } catch (error) {
    console.error('Error disconnecting MongoDB:', error);
  }
}
