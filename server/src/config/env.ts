import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  PORT: z.string().default("3001"),
  GEMINI_API_KEY: z.string().min(1, "GEMINI_API_KEY is required"),
  GOOGLE_CREDENTIALS_PATH: z.string().default("./src/config/google-credentials.json"),
  GOOGLE_TOKEN_PATH: z.string().default("./src/config/google-token.json"),
  NAUKRI_PROFILE_DIR: z.string().default("./naukri-browser-profile"),
  // Shared secret required for /api/* calls that don't come straight from this PC (LAN, tunnel).
  APP_ACCESS_KEY: z.string().optional(),
  // OAuth redirect; must match the Google Cloud client (Desktop clients accept any localhost port/path).
  GMAIL_REDIRECT_URI: z.string().optional(),
});

export const env = envSchema.parse(process.env);