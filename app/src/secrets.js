// US-1202: secrets come from a managed vault, not from the image or the code.
//
// Every secret can be given as NAME_FILE, the path of a file holding it. That
// is how Docker and Kubernetes secrets, HashiCorp Vault Agent and the AWS/GCP
// secret-manager CSI drivers hand secrets to a process: the vault renders them
// into an in-memory file, rotated without rebuilding the image. Plain NAME
// environment variables are accepted for local development only: with
// SECRETS_REQUIRE_FILES=1 (production) a secret given any other way stops the
// server at start-up.
import fs from 'node:fs';

/** Where each secret was read from (never the value), for the security status page. */
export const secretSources = {};

export function readSecret(name, { required = true, env = process.env } = {}) {
  const file = env[`${name}_FILE`];
  let value;
  if (file) {
    try {
      value = fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    } catch (err) {
      throw new Error(`Cannot read secret ${name} from ${file}: ${err.code || err.message}`);
    }
    secretSources[name] = 'file';
  } else if (env[name]) {
    if (env.SECRETS_REQUIRE_FILES === '1') {
      throw new Error(`Secret ${name} was given as an environment variable; this deployment requires ${name}_FILE (a vault-mounted file)`);
    }
    value = env[name];
    secretSources[name] = 'environment';
  }
  if (!value) {
    if (required) throw new Error(`Missing required secret ${name} (set ${name}_FILE, or ${name} in development)`);
    return null;
  }
  return value;
}

/** Placeholders from .env.example and other values that must never reach production. */
export function weakSecret(name, value) {
  if (!value) return null;
  if (/^change-me/i.test(value)) return `${name} is still the example value`;
  if (name === 'JWT_SECRET' && value.length < 32) return `${name} must be at least 32 characters`;
  return null;
}
