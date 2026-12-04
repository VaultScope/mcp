export type OcdTierKey = 'starter' | 'standard' | 'pro';

export interface OcdTierDefinition {
  key: OcdTierKey;
  label: string;
  priceEurMonthly: number;
  cpuCores: number;
  ramMb: number;
  diskGb: number;
}

export const OCD_TIER_DEFINITIONS: Record<OcdTierKey, OcdTierDefinition> = {
  starter: {
    key: 'starter',
    label: 'OCD Container Starter',
    priceEurMonthly: 2.49,
    cpuCores: 1,
    ramMb: 1024,
    diskGb: 15,
  },
  standard: {
    key: 'standard',
    label: 'OCD Container Standard',
    priceEurMonthly: 5.99,
    cpuCores: 2,
    ramMb: 4096,
    diskGb: 40,
  },
  pro: {
    key: 'pro',
    label: 'OCD Container Pro Stack',
    priceEurMonthly: 9.99,
    cpuCores: 4,
    ramMb: 8192,
    diskGb: 100,
  },
};

export interface ApiOcdAppTemplate {
  id: string;
  slug: string;
  name: string;
  category: string;
  description: string;
  description_de?: string;
  image_repo: string;
  default_tag: string;
  default_port: number;
  spdx_license: string;
  license_tier: string;
  source_code_url: string;
  allow_managed_commercial: boolean;
  allow_byo_vps: boolean;
  min_cpu_cores: string | number;
  min_ram_mb: number;
  min_disk_gb: number;
  compose_template?: {
    pelican_egg_id?: number;
    pelican_egg_uuid?: string;
    tier_verification?: {
      verified_min_tier?: string;
      failed_tiers?: string[];
      tests_run?: number;
      summary?: string;
      warnings?: Record<string, string>;
    };
  };
  featured?: boolean;
}

export interface TierCompatibilityReport {
  slug: string;
  name: string;
  verifiedMinTier: OcdTierKey;
  recommendedPlan: OcdTierDefinition;
  minCpuCores: number;
  minRamMb: number;
  minDiskGb: number;
  allowManagedCommercial: boolean;
  allowByoVps: boolean;
  spdxLicense: string;
  compatibleOnRequestedTier: boolean | null;
  reason: string;
}

export function normalizeTierKey(raw: unknown): OcdTierKey | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'starter' || s.includes('starter')) return 'starter';
  if (s === 'standard' || s.includes('standard')) return 'standard';
  if (s === 'pro' || s.includes('pro')) return 'pro';
  return null;
}

export function resolveVerifiedMinTier(app: ApiOcdAppTemplate): OcdTierKey {
  const cpu = Math.max(0.5, Number(app.min_cpu_cores) || 1);
  const ram = Math.max(128, Number(app.min_ram_mb) || 512);
  const disk = Math.max(1, Number(app.min_disk_gb) || 5);
  const metaMin = normalizeTierKey(app.compose_template?.tier_verification?.verified_min_tier);

  const tierOrder: OcdTierKey[] = ['starter', 'standard', 'pro'];
  const failed = new Set<OcdTierKey>();
  for (const key of tierOrder) {
    const t = OCD_TIER_DEFINITIONS[key];
    if (cpu > t.cpuCores || ram > t.ramMb || disk > t.diskGb) {
      failed.add(key);
    }
  }

  let resolved: OcdTierKey = metaMin ?? 'starter';
  while (failed.has(resolved)) {
    if (resolved === 'starter') resolved = 'standard';
    else if (resolved === 'standard') resolved = 'pro';
    else break;
  }
  return resolved;
}

export function buildTierCompatibilityReport(
  app: ApiOcdAppTemplate,
  requestedTier?: OcdTierKey,
): TierCompatibilityReport {
  const verifiedMinTier = resolveVerifiedMinTier(app);
  const recommendedPlan = OCD_TIER_DEFINITIONS[verifiedMinTier];
  const minCpuCores = Number(app.min_cpu_cores) || 1;
  const minRamMb = Number(app.min_ram_mb) || 512;
  const minDiskGb = Number(app.min_disk_gb) || 5;

  const order: Record<OcdTierKey, number> = { starter: 1, standard: 2, pro: 3 };
  const compatibleOnRequestedTier = requestedTier
    ? order[requestedTier] >= order[verifiedMinTier]
    : null;

  const summary = app.compose_template?.tier_verification?.summary;
  let reason =
    summary ||
    `Minimum supported tier is ${recommendedPlan.label} (${recommendedPlan.cpuCores} vCPU / ${recommendedPlan.ramMb} MB RAM / ${recommendedPlan.diskGb} GB Disk).`;

  if (requestedTier && compatibleOnRequestedTier === false) {
    const reqSpec = OCD_TIER_DEFINITIONS[requestedTier];
    const customWarning = app.compose_template?.tier_verification?.warnings?.[requestedTier];
    reason =
      customWarning ||
      `${app.name} requires ${minCpuCores} vCPU / ${minRamMb} MB RAM / ${minDiskGb} GB Disk, exceeding ${reqSpec.label}. Upgrade to ${recommendedPlan.label} or higher.`;
  }

  return {
    slug: app.slug,
    name: app.name,
    verifiedMinTier,
    recommendedPlan,
    minCpuCores,
    minRamMb,
    minDiskGb,
    allowManagedCommercial: Boolean(app.allow_managed_commercial),
    allowByoVps: Boolean(app.allow_byo_vps),
    spdxLicense: app.spdx_license,
    compatibleOnRequestedTier,
    reason,
  };
}
