import fs from 'fs';
import path from 'path';
import { z } from 'zod';

// Bank-specific settings, read once from bank.config.json at the repo root (copied next to dist/
// in the Docker image). BANK_CONFIG_FILE points elsewhere, e.g. in tests.

const STAFF_ROLES = ['branch_staff', 'branch_manager', 'circle_office', 'aml_central', 'analyst', 'investigator'] as const;

const bankConfigSchema = z.object({
  leaDesk: z.object({
    visibleToRoles: z.array(z.enum(STAFF_ROLES)),
  }),
});

export type BankConfig = z.infer<typeof bankConfigSchema>;

const configFile = () => process.env.BANK_CONFIG_FILE
  ? path.resolve(process.env.BANK_CONFIG_FILE)
  : path.resolve(__dirname, '../../bank.config.json');

let cached: BankConfig | null = null;

export function getBankConfig(): BankConfig {
  if (cached) return cached;
  const file = configFile();
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`bank.config.json could not be read (${file}): ${err instanceof Error ? err.message : err}`);
  }
  const parsed = bankConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
    throw new Error(`bank.config.json is invalid (${file}): ${problems}`);
  }
  cached = parsed.data;
  return cached;
}

export const canViewLeaDesk = (role: string): boolean =>
  (getBankConfig().leaDesk.visibleToRoles as readonly string[]).includes(role);
