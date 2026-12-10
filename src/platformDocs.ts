export type PlatformTopic =
  | 'overview'
  | 'ocd'
  | 'pricing'
  | 'domains'
  | 'mcp'
  | 'compliance';

const PLATFORM_DOCS: Record<PlatformTopic, Record<string, unknown>> = {
  overview: {
    brand: 'VaultScope',
    website: 'https://vaultscope.de',
    api: 'https://api.vaultscope.de',
    mcp: 'https://mcp.vaultscope.dev/mcp',
    ocd_panel: 'https://ocd.vaultscope.de',
    sftp_web: 'https://sftp.vaultscope.de',
    locations: ['Falkenstein, DE (DE-FSN1)', 'Amsterdam, NL (Dedicated Bare Metal)', 'Helsinki, FI (SFTP Storage)'],
    offerings: [
      'One-Click Deploy (OCD) Managed Containers & BYO VPS Compose Export',
      'Enterprise HDD SFTP Storage (SFTP, SCP, FTPS, WebDAV)',
      'Dedicated Bare-Metal Servers',
      'Cloud VPS (KVM / Proxmox VE)',
    ],
  },
  ocd: {
    platform: 'VaultScope One-Click Deploy (OCD)',
    control_plane_url: 'https://ocd.vaultscope.de',
    node: 'FSN1-Node-01 (Falkenstein, DE-FSN1)',
    verified_pelican_eggs: 32,
    highlights: [
      '102+ open-source app blueprints + 32 verified Pelican runtime & database eggs',
      '1 free *.vaultscope.dev subdomain + automated Let\'s Encrypt TLS included per active OCD service',
      'Account-wide custom domain add-on (€1.99/mo per account): unlimited custom domains + 5 additional *.vaultscope.dev subdomains',
      'Zero vendor lock-in: 1-click portable docker-compose.yml & encrypted volume migration to BYO Linux VPS',
    ],
  },
  pricing: {
    currency: 'EUR',
    setup_fee_eur: 0,
    trials: 'No trials on OCD compute tiers; billed predictably per month.',
    ocd_tiers: [
      {
        name: 'OCD Container Starter',
        target: 'ocd-starter',
        price_eur_monthly: 2.49,
        cpu: '1 vCPU (Shared)',
        ram: '1 GB RAM (Shared)',
        disk: '15 GB Enterprise HDD Persistent Volume',
        traffic: 'Unmetered / Fair Use',
        trial_days: 0,
      },
      {
        name: 'OCD Container Standard',
        target: 'ocd-standard',
        price_eur_monthly: 5.99,
        cpu: '2 vCPU (Shared)',
        ram: '4 GB RAM (Shared)',
        disk: '40 GB Enterprise HDD Persistent Volume',
        traffic: 'Unmetered / Fair Use',
        trial_days: 0,
      },
      {
        name: 'OCD Container Pro Stack',
        target: 'ocd-pro',
        price_eur_monthly: 9.99,
        cpu: '4 vCPU (Shared)',
        ram: '8 GB RAM (Shared)',
        disk: '100 GB Enterprise HDD Persistent Volume',
        traffic: 'Unmetered / Fair Use',
        trial_days: 0,
      },
    ],
    domain_addon_eur_monthly: 1.99,
  },
  domains: {
    subdomain_base: 'vaultscope.dev',
    node_cname_target: 'fsn1.vaultscope.dev',
    dns_provider: 'Cloudflare Auto-DNS for *.vaultscope.dev; TXT challenge verification for customer domains',
    tls: 'Automated Let\'s Encrypt ACME certificates on edge Caddy ingress',
    free_quota: '1 *.vaultscope.dev subdomain per active OCD instance',
    account_addon: '€1.99/mo per account unlocks unlimited custom domains + 5 extra *.vaultscope.dev subdomains',
  },
  mcp: {
    endpoint: 'https://mcp.vaultscope.dev/mcp',
    discovery: 'https://mcp.vaultscope.dev/.well-known/mcp.json',
    transport: 'Streamable HTTP (JSON-RPC 2.0) & CLI stdio',
    auth: 'Public catalog/tier/docs tools require no auth. Account tools require a VaultScope API key (`Authorization: Bearer vs_live_...`) created under Dashboard > API keys. Each key carries permissions (e.g. orders:ocd, services:power, tickets:write) and channels (api, mcp); MCP-only keys work only through this hosted server.',
    permissions: ['account:read', 'services:read', 'services:power', 'services:manage', 'ocd:read', 'ocd:manage', 'orders:ocd', 'orders:create', 'billing:read', 'billing:pay', 'tickets:read', 'tickets:write'],
    paid_orders: 'Ordering tools never charge a card. Paid orders return a checkout_url the customer opens in a browser; provisioning starts after payment. Free and trial orders provision immediately.',
    docs: 'https://vaultscope.de/docs/mcp',
  },
  compliance: {
    licensing: 'SPDX-enforced catalog compliance: OSI-permissive/copyleft apps allowed on Managed Cloud with upstream source links; SSPL/BSL/Sustainable-Use restricted apps export cleanly to BYO VPS.',
    nodvard_deck: 'Nodvard Deck is licensed under PolyForm-Noncommercial-1.0.0; VaultScope hosts it with written permission from Nodvard, including for business customers.',
    jurisdiction: 'German engineering & European infrastructure (GDPR / EU VAT ready).',
  },
};

export function getPlatformDocumentation(topic: PlatformTopic = 'overview'): Record<string, unknown> {
  return PLATFORM_DOCS[topic] ?? PLATFORM_DOCS.overview;
}
