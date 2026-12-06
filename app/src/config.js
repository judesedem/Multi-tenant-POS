import fs from 'node:fs';
import { readSecret, weakSecret } from './secrets.js';

const secrets = {
  DB_OWNER_PASSWORD: readSecret('DB_OWNER_PASSWORD'),
  DB_APP_PASSWORD: readSecret('DB_APP_PASSWORD'),
  JWT_SECRET: readSecret('JWT_SECRET'),
  // US-1202: key that encrypts backups (32 bytes, base64 or hex). Optional in
  // development, where one is derived from JWT_SECRET; required in production.
  BACKUP_ENCRYPTION_KEY: readSecret('BACKUP_ENCRYPTION_KEY', { required: false }),
};
if (process.env.SECRETS_REQUIRE_FILES === '1') {
  for (const [name, value] of Object.entries(secrets)) {
    const problem = weakSecret(name, value) || (value ? null : `${name} is required in production`);
    if (problem) throw new Error(`Refusing to start: ${problem}`);
  }
}

/**
 * US-1202: TLS to PostgreSQL. DB_SSL=require encrypts the connection;
 * DB_SSL=verify-full also checks the server's certificate against DB_SSL_CA
 * (a CA file) and its name, which stops a man in the middle.
 */
function dbSsl(env = process.env) {
  const mode = (env.DB_SSL || 'disable').toLowerCase();
  if (mode === 'disable') return false;
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full') {
    if (!env.DB_SSL_CA) throw new Error('DB_SSL=verify-full needs DB_SSL_CA, the CA certificate file');
    return { rejectUnauthorized: true, ca: fs.readFileSync(env.DB_SSL_CA, 'utf8'), minVersion: 'TLSv1.2' };
  }
  throw new Error(`DB_SSL must be disable, require or verify-full (got ${mode})`);
}

export const config = {
  port: Number(process.env.PORT || 8080),
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME || 'pos',
    ownerUser: process.env.DB_OWNER_USER || 'pos_owner',
    ownerPassword: secrets.DB_OWNER_PASSWORD,
    appUser: 'pos_app',
    appPassword: secrets.DB_APP_PASSWORD,
    sslMode: (process.env.DB_SSL || 'disable').toLowerCase(),
    ssl: dbSsl(),
    // F2: pool sizes. Two instances run side by side during a blue/green release,
    // so 2 × (admin + app + job + jobApp) = 86 must stay under PostgreSQL's max_connections (100).
    pools: {
      admin: Number(process.env.DB_POOL_ADMIN || 15),
      app: Number(process.env.DB_POOL_APP || 20),
      job: Number(process.env.DB_POOL_JOB || 5),
      jobApp: Number(process.env.DB_POOL_JOB_APP || 3),
    },
    limits: {
      request: {
        connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS || 5_000),
        statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS || 60_000),
        idle_in_transaction_session_timeout: Number(process.env.DB_IDLE_TX_TIMEOUT_MS || 30_000),
      },
      // Jobs (backups, exports, metrics) may run longer statements, and wait longer for a connection.
      job: {
        connectionTimeoutMillis: Number(process.env.DB_JOB_CONNECT_TIMEOUT_MS || 30_000),
        statement_timeout: Number(process.env.DB_JOB_STATEMENT_TIMEOUT_MS || 300_000),
        idle_in_transaction_session_timeout: Number(process.env.DB_JOB_IDLE_TX_TIMEOUT_MS || 120_000),
      },
    },
  },
  jwtSecret: secrets.JWT_SECRET,
  backupKey: secrets.BACKUP_ENCRYPTION_KEY,
  // US-1202: behind a TLS-terminating proxy (TRUST_PROXY=1, one hop) plain
  // HTTP is redirected to HTTPS and browsers are told to use HTTPS only (HSTS).
  trustProxy: process.env.TRUST_PROXY === '1',
  forceHttps: process.env.FORCE_HTTPS === '1',
  // Absolute session lifetime; idle locking is configured per business.
  sessionHours: Number(process.env.SESSION_HOURS || 12),
  // Public address of the app, used in links inside emails. Deliberately not
  // taken from the request's Host header, which a client can forge.
  appUrl: (process.env.APP_URL || 'http://localhost:8080').replace(/\/+$/, ''),
  passwordResetMinutes: 30,
  emailVerifyMinutes: 48 * 60,
};
export { dbSsl };
