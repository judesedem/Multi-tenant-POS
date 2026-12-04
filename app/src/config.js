function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export const config = {
  port: Number(process.env.PORT || 8080),
  db: {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME || 'pos',
    ownerUser: process.env.DB_OWNER_USER || 'pos_owner',
    ownerPassword: required('DB_OWNER_PASSWORD'),
    appUser: 'pos_app',
    appPassword: required('DB_APP_PASSWORD'),
  },
  jwtSecret: required('JWT_SECRET'),
  // Absolute session lifetime; idle locking is configured per business.
  sessionHours: Number(process.env.SESSION_HOURS || 12),
  // Public address of the app, used in links inside emails. Deliberately not
  // taken from the request's Host header, which a client can forge.
  appUrl: (process.env.APP_URL || 'http://localhost:8080').replace(/\/+$/, ''),
  passwordResetMinutes: 30,
  emailVerifyMinutes: 48 * 60,
};
