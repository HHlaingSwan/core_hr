export const MAX_AVATAR_BYTES = 5 * 1024 * 1024; // 5MB

/**
 * Validates an avatarUrl (http/https URL or data:image/* base64 payload <= 5MB).
 * Returns an error message string if invalid, or null if valid/empty.
 */
export function validateAvatarUrl(avatarUrl: string | null | undefined): string | null {
  if (avatarUrl === undefined || avatarUrl === null) return null;
  const trimmed = avatarUrl.trim();
  if (trimmed === "") return null;

  if (
    !trimmed.startsWith("http://") &&
    !trimmed.startsWith("https://") &&
    !trimmed.startsWith("data:image/")
  ) {
    return "Invalid avatarUrl format";
  }

  if (trimmed.startsWith("data:image/")) {
    const commaIdx = trimmed.indexOf(",");
    if (commaIdx === -1) {
      return "Invalid image data URL";
    }
    const base64 = trimmed.slice(commaIdx + 1).replace(/\s/g, "");
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    const decodedBytes = Math.floor((base64.length * 3) / 4) - padding;
    if (decodedBytes > MAX_AVATAR_BYTES) {
      return "Profile photo is too large (max 5MB)";
    }
  } else if (trimmed.length > 2048) {
    return "Avatar URL is too long";
  }

  return null;
}
