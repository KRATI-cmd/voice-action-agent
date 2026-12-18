import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  PORT: z.string().default("3001"),
  GEMINI_API_KEY: z.string().min(1, "GEMINI_API_KEY is required"),
  GOOGLE_CREDENTIALS_PATH: z.string().default("./src/config/google-credentials.json"),
  GOOGLE_TOKEN_PATH: z.string().default("./src/config/google-token.json"),
  // Adzuna job search (free key at developer.adzuna.com). With these set, job search needs no browser or PC.
  ADZUNA_APP_ID: z.string().optional(),
  ADZUNA_APP_KEY: z.string().optional(),
  ADZUNA_COUNTRY: z.string().default("in"),
  // Which job source the agent uses: "adzuna" or "naukri". Default: adzuna when its keys are set and this is a hosted copy.
  JOB_SOURCE: z.preprocess((v) => (typeof v === "string" ? v.trim().toLowerCase() || undefined : v), z.enum(["adzuna", "naukri"]).optional()),
  NAUKRI_PROFILE_DIR: z.string().default("./naukri-browser-profile"),
  // Shared secret required for /api/* calls that don't come straight from this PC (LAN, tunnel).
  APP_ACCESS_KEY: z.string().optional(),
  // OAuth redirect; must match the Google Cloud client (Desktop clients accept any localhost port/path).
  GMAIL_REDIRECT_URI: z.string().optional(),
});

export const env = envSchema.parse(process.env);

// Hosts like Railway have no way to upload files, so the Google OAuth files can be supplied as variables
// holding the file's JSON. They are written to the usual paths at startup (only if no file is there yet).
for (const [json, file] of [[process.env.GOOGLE_CREDENTIALS_JSON, env.GOOGLE_CREDENTIALS_PATH], [process.env.GOOGLE_TOKEN_JSON, env.GOOGLE_TOKEN_PATH]] as const) {
  if (!json || fs.existsSync(file)) continue;
  try {
    JSON.parse(json); // refuse to write something that isn't JSON
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, json);
  } catch {
    console.warn(`Ignoring ${file === env.GOOGLE_TOKEN_PATH ? "GOOGLE_TOKEN_JSON" : "GOOGLE_CREDENTIALS_JSON"}: it is not valid JSON.`);
  }
}