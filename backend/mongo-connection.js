import dns from 'dns';
import mongoose from 'mongoose';

const SYSTEM_DNS_SERVERS = dns.getServers();
const FALLBACK_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];

function applyDnsServers(servers) {
  if (!Array.isArray(servers) || servers.length === 0) return false;
  try {
    dns.setServers(servers);
    return true;
  } catch {
    return false;
  }
}

// On Windows, ISP DNS frequently fails MongoDB SRV queries; on Linux/cloud (Render),
// prefer native VPC/system DNS first and fall back to public DNS if needed.
let usingFallbackDns =
  process.platform === 'win32' ? applyDnsServers(FALLBACK_DNS_SERVERS) : false;

const MONGO_OPTS = {
  serverSelectionTimeoutMS: 15000,
  socketTimeoutMS: 60000,
  connectTimeoutMS: 15000,
  maxPoolSize: 10,
  minPoolSize: 1,
  maxIdleTimeMS: 120000,
  heartbeatFrequencyMS: 10000,
  retryWrites: true,
  retryReads: true,
};

let reconnecting = false;
let handlersRegistered = false;

function isDnsError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (/^(ENOTFOUND|EAI_AGAIN|ETIMEOUT|ESERVFAIL|ECONNREFUSED|NODATA)$/i.test(code)) {
    return true;
  }
  const msg = String(err.message || '');
  return /querySrv|queryTxt|ENOTFOUND|EAI_AGAIN|ETIMEOUT|ESERVFAIL/i.test(msg);
}

function toggleDnsServers() {
  if (usingFallbackDns && SYSTEM_DNS_SERVERS.length > 0) {
    if (applyDnsServers(SYSTEM_DNS_SERVERS)) {
      usingFallbackDns = false;
      return `system DNS (${SYSTEM_DNS_SERVERS.join(', ')})`;
    }
  } else if (applyDnsServers(FALLBACK_DNS_SERVERS)) {
    usingFallbackDns = true;
    return `fallback DNS (${FALLBACK_DNS_SERVERS.join(', ')})`;
  }
  return null;
}

function isTransientMongoError(err) {
  if (!err) return false;
  const name = err.name || '';
  const labels = err.errorLabelSet;
  if (
    name === 'MongoPoolClearedError' ||
    name === 'MongoNetworkError' ||
    name === 'MongoServerSelectionError' ||
    name === 'MongooseServerSelectionError' ||
    name === 'MongoTimeoutError'
  ) {
    return true;
  }
  if (labels?.has?.('PoolRequestedRetry') || labels?.has?.('PoolRequstedRetry')) {
    return true;
  }
  if (isDnsError(err)) {
    return true;
  }
  const msg = String(err.message || '');
  return /connection.*closed|pool.*cleared|topology was destroyed/i.test(msg);
}

export function registerMongoProcessHandlers() {
  if (handlersRegistered) return;
  handlersRegistered = true;

  mongoose.connection.on('error', (err) => {
    console.warn('MongoDB connection error:', err.message);
  });
  mongoose.connection.on('disconnected', () => {
    console.warn('MongoDB disconnected');
  });

  process.on('unhandledRejection', (reason) => {
    if (isTransientMongoError(reason)) {
      console.warn('MongoDB transient (pool/network):', reason.message);
      return;
    }
  });
}

export async function connectMongo(uri) {
  registerMongoProcessHandlers();
  await mongoose.connect(uri, MONGO_OPTS);
}

/** Connect to MongoDB with startup retries and automatic DNS fallback (handles Atlas resume delays). */
export async function connectMongoWithRetry(
  uri,
  { maxAttempts = 5, baseDelayMs = 3000 } = {},
) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (mongoose.connection.readyState !== 0) {
        try {
          await mongoose.disconnect();
        } catch {
          /* ignore */
        }
      }
      await connectMongo(uri);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isTransientMongoError(err)) {
        throw err;
      }
      const switched = isDnsError(err) ? toggleDnsServers() : null;
      const delayMs = Math.min(baseDelayMs * attempt, 10000);
      console.warn(
        `MongoDB connect attempt ${attempt}/${maxAttempts} failed (${err.message})${
          switched ? ` — switching to ${switched}` : ''
        }; retrying in ${Math.round(delayMs / 1000)}s...`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

export async function ensureMongoConnected(uri) {
  if (mongoose.connection.readyState === 1) return;
  if (reconnecting) {
    await new Promise((r) => setTimeout(r, 400));
    if (mongoose.connection.readyState === 1) return;
  }
  if (!uri?.trim()) throw new Error('MONGODB_URI missing');
  reconnecting = true;
  try {
    if (mongoose.connection.readyState !== 0) {
      try {
        await mongoose.disconnect();
      } catch {
        /* ignore */
      }
    }
    await connectMongo(uri);
    console.log('MongoDB reconnected');
  } finally {
    reconnecting = false;
  }
}

/** Retry transient pool/network errors (Atlas blips, sheet sync bursts). */
export async function withMongoRetry(fn, { retries = 2, uri } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      if (mongoose.connection.readyState !== 1 && uri) {
        await ensureMongoConnected(uri);
      }
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientMongoError(err) || attempt >= retries) throw err;
      if (isDnsError(err)) {
        toggleDnsServers();
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      if (uri) {
        try {
          await ensureMongoConnected(uri);
        } catch {
          /* next attempt may still work */
        }
      }
    }
  }
  throw lastErr;
}

export { isTransientMongoError };
