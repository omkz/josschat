/**
 * Persisted Privacy_Mode preference (R9.8). Stored in `localStorage` so the
 * setting survives page reloads. Storage can be missing or throw (private
 * browsing, disabled storage); then the preference falls back to off and is
 * not persisted. Only `"1"`/`"0"` is ever written.
 */
export const PRIVACY_STORAGE_KEY = 'josschat.privacyMode';

export type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function readPrivacyPreference(storage: PreferenceStorage | null): boolean {
  try {
    return storage?.getItem(PRIVACY_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writePrivacyPreference(storage: PreferenceStorage | null, privacyMode: boolean): void {
  try {
    storage?.setItem(PRIVACY_STORAGE_KEY, privacyMode ? '1' : '0');
  } catch {
    // Storage full or disabled: the setting still applies to this page.
  }
}

/** `window.localStorage`, or null when the browser refuses access to it. */
export function browserStorage(): PreferenceStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}
