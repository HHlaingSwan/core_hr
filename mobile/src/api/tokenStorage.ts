import * as SecureStore from "expo-secure-store";
import { UserDto } from "../types";

export const SESSION_KEYS = {
  ACCESS_TOKEN: "access_token",
  REFRESH_TOKEN: "refresh_token",
  USER_PROFILE: "user_profile",
} as const;

const BIOMETRIC_ACCOUNTS_INDEX_KEY = "biometric_accounts_index";
const BIOMETRIC_TOKEN_PREFIX = "bio_rt_";
const MAX_BIOMETRIC_ACCOUNTS = 6;

export interface BiometricAccountMeta {
  userId: string;
  email: string;
  fullName: string;
  role: string;
  department?: string;
  updatedAt: number;
}

function buildBiometricTokenKey(userId: string): string {
  const safeId = userId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${BIOMETRIC_TOKEN_PREFIX}${safeId}`;
}

async function safeGetItem(key: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

async function safeSetItem(key: string, value: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(key, value);
  } catch {
    // Ignore non-device / storage errors gracefully
  }
}

async function safeDeleteItem(key: string): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(key);
  } catch {
    // Ignore cleanup errors gracefully
  }
}

export async function getAccessToken(): Promise<string | null> {
  return safeGetItem(SESSION_KEYS.ACCESS_TOKEN);
}

export async function getRefreshToken(): Promise<string | null> {
  return safeGetItem(SESSION_KEYS.REFRESH_TOKEN);
}

export async function getStoredUserProfile(): Promise<UserDto | null> {
  const raw = await safeGetItem(SESSION_KEYS.USER_PROFILE);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as UserDto;
  } catch {
    return null;
  }
}

export async function setSessionTokens(
  accessToken: string,
  refreshToken?: string,
  user?: UserDto,
): Promise<void> {
  await safeSetItem(SESSION_KEYS.ACCESS_TOKEN, accessToken);
  if (refreshToken) {
    await safeSetItem(SESSION_KEYS.REFRESH_TOKEN, refreshToken);
  }
  if (user) {
    await safeSetItem(SESSION_KEYS.USER_PROFILE, JSON.stringify(user));
  }
}

export async function saveUserProfile(user: UserDto): Promise<void> {
  await safeSetItem(SESSION_KEYS.USER_PROFILE, JSON.stringify(user));
}

/**
 * Clears only the active session tokens. Enrolled biometric credentials remain
 * intact so users can sign back in with Face ID / Fingerprint after logout.
 */
export async function clearSessionStorage(): Promise<void> {
  await safeDeleteItem(SESSION_KEYS.ACCESS_TOKEN);
  await safeDeleteItem(SESSION_KEYS.REFRESH_TOKEN);
  await safeDeleteItem(SESSION_KEYS.USER_PROFILE);
}

async function readBiometricIndex(): Promise<BiometricAccountMeta[]> {
  const raw = await safeGetItem(BIOMETRIC_ACCOUNTS_INDEX_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is BiometricAccountMeta =>
          Boolean(item) &&
          typeof item.userId === "string" &&
          typeof item.email === "string" &&
          typeof item.fullName === "string",
      )
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch {
    return [];
  }
}

async function writeBiometricIndex(
  accounts: BiometricAccountMeta[],
): Promise<void> {
  await safeSetItem(BIOMETRIC_ACCOUNTS_INDEX_KEY, JSON.stringify(accounts));
}

/**
 * Returns enrolled biometric accounts verified to still hold a refresh token
 * in SecureStore, ordered with the most recently used account first.
 */
export async function getBiometricAccounts(): Promise<BiometricAccountMeta[]> {
  const index = await readBiometricIndex();
  if (index.length === 0) return [];

  const verified: BiometricAccountMeta[] = [];
  let pruned = false;

  for (const account of index) {
    const token = await safeGetItem(buildBiometricTokenKey(account.userId));
    if (token) {
      verified.push(account);
    } else {
      pruned = true;
    }
  }

  if (pruned) {
    await writeBiometricIndex(verified);
  }

  return verified;
}

export async function isBiometricEnrolledForUser(
  userId: string,
): Promise<boolean> {
  if (!userId) return false;
  const index = await readBiometricIndex();
  const existsInIndex = index.some((a) => a.userId === userId);
  if (!existsInIndex) return false;
  const token = await safeGetItem(buildBiometricTokenKey(userId));
  return Boolean(token);
}

export async function getBiometricRefreshToken(
  userId: string,
): Promise<string | null> {
  if (!userId) return null;
  return safeGetItem(buildBiometricTokenKey(userId));
}

/**
 * Enrolls or updates an account's biometric refresh token in its own
 * SecureStore key so multi-account storage never hits Android's 2KB limit.
 */
export async function enrollBiometricAccount(
  user: Pick<UserDto, "id" | "email" | "fullName" | "role" | "department">,
  refreshToken: string,
): Promise<void> {
  await safeSetItem(buildBiometricTokenKey(user.id), refreshToken);

  const existing = await readBiometricIndex();
  const normalizedEmail = user.email.toLowerCase();
  const filtered = existing.filter(
    (entry) =>
      entry.userId !== user.id && entry.email.toLowerCase() !== normalizedEmail,
  );

  const nextEntry: BiometricAccountMeta = {
    userId: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    department: user.department,
    updatedAt: Date.now(),
  };

  const combined = [nextEntry, ...filtered];
  const kept = combined.slice(0, MAX_BIOMETRIC_ACCOUNTS);
  const evicted = combined.slice(MAX_BIOMETRIC_ACCOUNTS);

  for (const old of evicted) {
    await safeDeleteItem(buildBiometricTokenKey(old.userId));
  }

  await writeBiometricIndex(kept);
}

/**
 * Keeps an already-enrolled account's biometric refresh token synchronized
 * across password logins and silent token rotations without auto-enrolling
 * accounts that have opted out.
 */
export async function syncBiometricRefreshToken(
  user: Pick<UserDto, "id" | "email" | "fullName" | "role" | "department">,
  refreshToken: string,
): Promise<void> {
  const enrolled = await isBiometricEnrolledForUser(user.id);
  if (!enrolled) return;
  await enrollBiometricAccount(user, refreshToken);
}

/**
 * Updates only the stored refresh token for an enrolled userId immediately
 * after server-side token rotation so SecureStore stays synchronized.
 */
export async function rotateStoredBiometricToken(
  userId: string,
  refreshToken: string,
): Promise<void> {
  const enrolled = await isBiometricEnrolledForUser(userId);
  if (!enrolled) return;
  await safeSetItem(buildBiometricTokenKey(userId), refreshToken);
}

export async function removeBiometricAccount(userId: string): Promise<void> {
  await safeDeleteItem(buildBiometricTokenKey(userId));
  const existing = await readBiometricIndex();
  const next = existing.filter((entry) => entry.userId !== userId);
  await writeBiometricIndex(next);
}
