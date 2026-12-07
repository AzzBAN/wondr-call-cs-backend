import { z } from "zod";

// The ONLY file in core-sim/ that reads process.env.

const optionalString = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());

const CoreSimEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
  CORE_SIM_PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    ),

  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_CONNECT_STRING: z.string().min(1),

  CORE_BANKING_API_KEY: optionalString,
  // Unset defaults to "password123"; explicit empty string disables placeholder password login.
  CORE_SIM_DEV_PASSWORD: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? "password123" : v === "" ? undefined : v)),

  CORE_SIM_RSA_PRIVATE_KEY_PEM: optionalString.transform((v) => v?.replace(/\\n/g, "\n")),
  CORE_SIM_JWT_ISSUER: z.string().min(1).default("http://localhost:4000/wondr"),
  CORE_SIM_JWT_AUDIENCE: z.string().min(1).default("wondr-cs"),
});

export type CoreSimConfig = {
  nodeEnv: "development" | "test" | "staging" | "production";
  port: number;
  corsOrigins: string[];
  db: {
    user: string;
    password: string;
    connectString: string;
  };
  apiKey: string | undefined;
  devPassword: string | undefined;
  jwt: {
    privateKeyPem: string | undefined;
    issuer: string;
    audience: string;
  };
};

/** Validates core-sim environment variables and returns a typed configuration object. */
export function loadCoreSimConfig(rawEnv: Record<string, string | undefined> = process.env): CoreSimConfig {
  const parsed = CoreSimEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid core-sim environment variables (see .env.example):\n${problems}`);
  }
  const env = parsed.data;

  if (env.NODE_ENV === "production" && env.CORE_SIM_DEV_PASSWORD !== undefined) {
    throw new Error(
      "Refusing to start core-sim in production while CORE_SIM_DEV_PASSWORD placeholder fallback is enabled; set CORE_SIM_DEV_PASSWORD= (empty) to disable it.",
    );
  }

  return {
    nodeEnv: env.NODE_ENV,
    port: env.CORE_SIM_PORT,
    corsOrigins: env.CORS_ORIGINS,
    db: {
      user: env.DB_USER,
      password: env.DB_PASSWORD,
      connectString: env.DB_CONNECT_STRING,
    },
    apiKey: env.CORE_BANKING_API_KEY,
    devPassword: env.CORE_SIM_DEV_PASSWORD,
    jwt: {
      privateKeyPem: env.CORE_SIM_RSA_PRIVATE_KEY_PEM,
      issuer: env.CORE_SIM_JWT_ISSUER,
      audience: env.CORE_SIM_JWT_AUDIENCE,
    },
  };
}
