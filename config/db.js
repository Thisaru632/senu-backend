const mongoose = require("mongoose");
const dns = require("dns");

const MONGO_URI = process.env.MONGO_URI;

if (!MONGO_URI) {
  throw new Error("Please define MONGO_URI in your environment variables");
}

/**
 * Global is used here to maintain a cached connection across hot reloads
 * in development. This prevents connections from growing exponentially
 * during API Route usage.
 */
let cached = global.mongoose;

if (!cached) {
  cached = global.mongoose = { conn: null, promise: null, listenerAttached: false };
}

async function connectDB() {
  if (cached.conn && mongoose.connection.readyState === 1) {
    return cached.conn;
  }

  // Clear stale cached handle if underlying connection dropped in a warm serverless instance
  if (cached.conn && mongoose.connection.readyState !== 1 && mongoose.connection.readyState !== 2) {
    cached.conn = null;
  }

  if (!cached.listenerAttached) {
    cached.listenerAttached = true;
    mongoose.connection.on("disconnected", () => {
      cached.conn = null;
      cached.promise = null;
    });
  }

  if (!cached.promise) {
    const opts = {
      bufferCommands: false,
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
    };

    cached.promise = mongoose.connect(MONGO_URI, opts).catch(async (err) => {
      // Fallback to public DNS resolvers when local ISP/router DNS rejects MongoDB Atlas SRV lookups (e.g. querySrv EBADRESP on Windows)
      if (err && /querySrv|EBADRESP|ECONNREFUSED|ETIMEOUT/i.test(err.message || "")) {
        try {
          dns.setServers(["8.8.8.8", "1.1.1.1"]);
          return await mongoose.connect(MONGO_URI, opts);
        } catch (retryErr) {
          cached.promise = null;
          cached.conn = null;
          throw retryErr;
        }
      }
      cached.promise = null;
      cached.conn = null;
      throw err;
    }).then((mongooseInstance) => {
      console.log("MongoDB Connected Successfully");
      return mongooseInstance;
    });
  }

  try {
    cached.conn = await cached.promise;
  } catch (e) {
    cached.promise = null;
    cached.conn = null;
    throw e;
  }

  return cached.conn;
}

module.exports = connectDB;
