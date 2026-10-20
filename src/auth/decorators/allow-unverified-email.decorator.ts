import { SetMetadata } from "@nestjs/common";

export const ALLOW_UNVERIFIED_EMAIL_KEY = "allowUnverifiedEmail";

/** Allows an authenticated owner to reach email-verification lifecycle routes. */
export const AllowUnverifiedEmail = () => SetMetadata(ALLOW_UNVERIFIED_EMAIL_KEY, true);
