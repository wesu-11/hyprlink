/**
 * Non-sensitive browser preferences only.
 *
 * The device credential is an HttpOnly cookie and is intentionally
 * inaccessible here: nothing in this module can read, store or leak it.
 */

const DEVICE_NAME_KEY = "hyprlink.deviceName";

export function loadDeviceName(fallback = "Phone"): string {
  try {
    const value = localStorage.getItem(DEVICE_NAME_KEY);
    return value !== null && value.trim().length > 0 ? value.slice(0, 64) : fallback;
  } catch {
    return fallback;
  }
}

export function saveDeviceName(name: string): void {
  try {
    localStorage.setItem(DEVICE_NAME_KEY, name.slice(0, 64));
  } catch {
    // Private mode: the pairing still works, the name is just not remembered.
  }
}

const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Reads the one-time secret from a URL fragment. */
export function readPairingSecret(hash: string): string | null {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  return SECRET_PATTERN.test(value) ? value : null;
}

/** Accepts either a full pairing URL or a bare secret/`#secret`. */
export function secretFromInput(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  try {
    const url = new URL(trimmed);
    return readPairingSecret(url.hash);
  } catch {
    return readPairingSecret(trimmed);
  }
}

/** Removes the one-time secret from the address bar and history entry. */
export function clearPairingHash(): void {
  if (window.location.hash.length === 0) return;
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}
