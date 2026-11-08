/**
 * Real-Debrid Preferences - LocalStorage management for Real-Debrid API key
 *
 * This enables users to unlock 4K/premium streaming sources by entering their
 * Real-Debrid API key. Without a key, the app falls back to free sources.
 */

const STORAGE_KEY = 'flyx_realdebrid_key';

/**
 * Get the stored Real-Debrid API key
 */
export function getRealDebridKey(): string | null {
  if (typeof window === 'undefined') {
    return null;
  }

  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch (error) {
    console.error('[RealDebrid] Error reading API key from localStorage:', error);
    return null;
  }
}

/**
 * Save the Real-Debrid API key to localStorage
 */
export function saveRealDebridKey(key: string): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    localStorage.setItem(STORAGE_KEY, key);
    console.log('[RealDebrid] API key saved');
  } catch (error) {
    console.error('[RealDebrid] Error saving API key to localStorage:', error);
  }
}

/**
 * Clear the Real-Debrid API key from localStorage
 */
export function clearRealDebridKey(): void {
  if (typeof window === 'undefined') {
    return;
  }

  try {
    localStorage.removeItem(STORAGE_KEY);
    console.log('[RealDebrid] API key cleared');
  } catch (error) {
    console.error('[RealDebrid] Error clearing API key from localStorage:', error);
  }
}

/**
 * Check if a Real-Debrid API key is stored
 */
export function hasRealDebridKey(): boolean {
  const key = getRealDebridKey();
  return key !== null && key.length > 0;
}
