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

function getIntEnv(key: string, fallback: number, allowZero = false): number {
  const raw = getOptionalEnv(key);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  if (allowZero ? parsed >= 0 : parsed > 0) return parsed;
  return fallback;
}

export function hasExternalSearchProviders(config: CollectorConfig): boolean {
  const p = config.searchProviders;
  return Boolean(
    p.serpapi.apiKey ||
      p.exa.apiKey ||
      p.tavily.apiKey ||
      p.brave.apiKey ||
      p.serper.apiKey,
  );
}

export function loadCollectorConfig(): CollectorConfig {
  return {
    supabaseUrl: getRequiredEnv("SUPABASE_URL").replace(/\/+$/, ""),
    supabaseServiceRoleKey: getRequiredEnv("SUPABASE_SERVICE_ROLE_KEY"),
    tmdbToken: getRequiredEnv("TMDB_API_READ_TOKEN"),
    youtubeApiKey: getRequiredEnv("YOUTUBE_API_KEY"),
    geminiApiKey: getRequiredEnv("GEMINI_API_KEY"),
    geminiModel: getOptionalEnv("GEMINI_MODEL") ?? "gemini-3.5-flash",
    ondemandQuotaLimit: getIntEnv("ONDEMAND_QUOTA_LIMIT", 600),
    batchQuotaLimit: getIntEnv("BATCH_QUOTA_LIMIT", 9000),
    maintenanceQuotaLimit: getIntEnv("MAINTENANCE_QUOTA_LIMIT", 0, true),
    totalDailyQuotaLimit: getIntEnv("TOTAL_DAILY_QUOTA_LIMIT", 9600),
    youtubeDetailsReserveUnits: getIntEnv("YOUTUBE_DETAILS_RESERVE_UNITS", 500, true),
    searchProviders: {
      serpapi: {
        apiKey: getOptionalEnv("SERPAPI_API_KEY"),
        dailyLimit: getIntEnv("SERPAPI_DAILY_LIMIT", 8, true),
        monthlyLimit: getIntEnv("SERPAPI_MONTHLY_LIMIT", 240, true),
        lifetimeLimit: 0,
      },
      exa: {
        apiKey: getOptionalEnv("EXA_API_KEY"),
        dailyLimit: getIntEnv("EXA_DAILY_LIMIT", 65, true),
        monthlyLimit: getIntEnv("EXA_MONTHLY_LIMIT", 1950, true),
        lifetimeLimit: 0,
      },
      tavily: {
        apiKey: getOptionalEnv("TAVILY_API_KEY"),
        dailyLimit: getIntEnv("TAVILY_DAILY_LIMIT", 32, true),
        monthlyLimit: getIntEnv("TAVILY_MONTHLY_LIMIT", 960, true),
        lifetimeLimit: 0,
      },
      brave: {
        apiKey: getOptionalEnv("BRAVE_API_KEY"),
        dailyLimit: getIntEnv("BRAVE_DAILY_LIMIT", 30, true),
        monthlyLimit: getIntEnv("BRAVE_MONTHLY_LIMIT", 950, true),
        lifetimeLimit: 0,
      },
      serper: {
        apiKey: getOptionalEnv("SERPER_API_KEY"),
        dailyLimit: getIntEnv("SERPER_DAILY_LIMIT", 100, true),
        monthlyLimit: 0,
        lifetimeLimit: getIntEnv("SERPER_LIFETIME_LIMIT", 2450, true),
      },
    },
  };
}