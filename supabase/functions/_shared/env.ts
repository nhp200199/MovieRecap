import type { CollectorConfig } from "./types.ts";

interface RuntimeGlobals {
  Deno?: {
    env?: {
      get(key: string): string | undefined;
    };
  };
  process?: {
    env?: Record<string, string | undefined>;
    argv?: string[];
    exit?: (code?: number) => never;
  };
}

export function getCliArgs(): string[] {
  const g = globalThis as unknown as RuntimeGlobals;
  return g.process?.argv?.slice(2) ?? [];
}

export function exitProcess(code = 1): never {
  const g = globalThis as unknown as RuntimeGlobals;
  if (g.process?.exit) {
    return g.process.exit(code);
  }
  throw new Error(`Process exited with code ${code}`);
}

export function getOptionalEnv(key: string): string | undefined {
  const g = globalThis as unknown as RuntimeGlobals;
  const raw = g.Deno?.env?.get(key) ?? g.process?.env?.[key];
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

export function getRequiredEnv(key: string): string {
  const val = getOptionalEnv(key);
  if (!val) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return val;
}

function getIntEnv(key: string, fallback: number): number {
  const raw = getOptionalEnv(key);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadCollectorConfig(): CollectorConfig {
  return {
    supabaseUrl: getRequiredEnv("SUPABASE_URL").replace(/\/+$/, ""),
    supabaseServiceRoleKey: getRequiredEnv("SUPABASE_SERVICE_ROLE_KEY"),
    tmdbToken: getRequiredEnv("TMDB_API_READ_TOKEN"),
    youtubeApiKey: getRequiredEnv("YOUTUBE_API_KEY"),
    geminiApiKey: getRequiredEnv("GEMINI_API_KEY"),
    geminiModel: getOptionalEnv("GEMINI_MODEL") ?? "gemini-3.5-flash",
    ondemandQuotaLimit: getIntEnv("ONDEMAND_QUOTA_LIMIT", 4000),
    batchQuotaLimit: getIntEnv("BATCH_QUOTA_LIMIT", 5200),
    maintenanceQuotaLimit: getIntEnv("MAINTENANCE_QUOTA_LIMIT", 400),
    totalDailyQuotaLimit: getIntEnv("TOTAL_DAILY_QUOTA_LIMIT", 9600),
  };
}