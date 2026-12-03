import { readServerSecret } from "../server-only-secrets.js";

/**
 * Key that encrypts `channel_instances.credentials_encrypted`. Read at call time (the server seals it at boot,
 * after these modules are imported) and never fall back to a literal: this repository is public.
 * Rotating: crypto-pattern-scanner/scripts/rotate_channel_encryption_key.py re-encrypts every row.
 */
export function channelEncryptionKey(name: "ZALO_ENCRYPTION_KEY" | "FACEBOOK_WEB_ENCRYPTION_KEY"): string {
  const key = readServerSecret(name)?.trim();
  if (!key) throw new Error(`${name} is not set in server/.env, channel credentials cannot be read or saved`);
  return key;
}

const CREDENTIAL_COLUMNS = ["credentials_encrypted", "credentials_iv", "credentials_tag"];

/** Rows of `channel_instances` as the dashboard may see them: the encrypted login stays on the server. */
export function withoutCredentials<T extends object>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([column]) => !CREDENTIAL_COLUMNS.includes(column))) as T;
}
