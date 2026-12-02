import { SERVER_ONLY_ENV_KEYS, type ServerOnlyEnvKey } from "@paperclipai/adapter-utils/server-utils";

/**
 * GEM-3186: the server spawns children from ~25 call sites (heartbeat adapters, CSKH replies, cron scripts,
 * workspace commands...) and most of them copy `process.env` whole. Instead of filtering at every call site,
 * the signing / guard keys leave `process.env` once at boot and live only in this module.
 *
 * Read these keys through `readServerSecret`, never through `process.env` directly.
 */
const sealed = new Map<ServerOnlyEnvKey, string>();

export function readServerSecret(key: ServerOnlyEnvKey): string | undefined {
  return process.env[key] ?? sealed.get(key);
}

/** Move server-only keys out of `process.env`. Call once the .env files are loaded, before any child is spawned. */
export function sealServerSecrets(): ServerOnlyEnvKey[] {
  const moved: ServerOnlyEnvKey[] = [];
  for (const key of SERVER_ONLY_ENV_KEYS) {
    const value = process.env[key];
    if (value === undefined) continue;
    sealed.set(key, value);
    delete process.env[key];
    moved.push(key);
  }
  return moved;
}
