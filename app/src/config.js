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
  tokenTtl: process.env.TOKEN_TTL || '12h',
};
