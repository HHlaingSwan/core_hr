import { z } from "zod";
import { validateAvatarUrl } from "../../utils/avatar.js";

export const registerSchema = z.object({
  orgName: z
    .string({ error: "orgName is required" })
    .trim()
    .min(1, "orgName is required"),
  orgCode: z
    .string({ error: "orgCode is required" })
    .trim()
    .min(1, "orgCode is required"),
  adminName: z
    .string({ error: "adminName is required" })
    .trim()
    .min(1, "adminName is required"),
  adminEmail: z
    .string({ error: "adminEmail is required" })
    .trim()
    .email("adminEmail must be a valid email address"),
  adminPassword: z
    .string({ error: "adminPassword is required" })
    .min(8, "adminPassword must be at least 8 characters"),
  taxId: z.string().trim().optional(),
  phone: z.string().trim().optional(),
  address: z.string().trim().optional(),
  officeName: z.string().trim().optional(),
  officeLat: z.string().trim().optional(),
  officeLng: z.string().trim().optional(),
  officeRadius: z.number().positive("officeRadius must be a positive number").optional(),
});

export const loginSchema = z.object({
  email: z
    .string({ error: "Email is required" })
    .trim()
    .min(1, "Email is required"),
  password: z.string().optional(),
  client: z
    .enum(["web", "mobile"], {
      error: "Invalid client platform",
    })
    .optional(),
});

export const updateProfileSchema = z.object({
  phone: z.string().optional(),
  currentAddress: z.string().optional(),
  avatarUrl: z
    .string()
    .superRefine((val, ctx) => {
      const err = validateAvatarUrl(val);
      if (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err,
        });
      }
    })
    .optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().optional(),
  newPassword: z
    .string({ error: "Password must be at least 8 characters" })
    .min(8, "Password must be at least 8 characters"),
});

export const refreshTokenSchema = z.object({
  refreshToken: z
    .string({ error: "Refresh token is required" })
    .min(1, "Refresh token is required"),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type RefreshTokenInput = z.infer<typeof refreshTokenSchema>;

export function formatAuthValidationError(error: z.ZodError) {
  const firstIssue = error.issues[0];
  return {
    statusCode: 400,
    error: "Bad Request",
    message: firstIssue?.message || "Invalid request payload",
    details: error.flatten().fieldErrors,
  };
}
