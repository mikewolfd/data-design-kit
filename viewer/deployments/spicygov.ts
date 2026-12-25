import profile from '../../deploy/spicygov/federation.json' with { type: 'json' };

// These reads follow the selected public release. Check the published location
// against the reviewed file for each table before allowing cross-origin access.
export const spicyRegsReference = {
  origin: 'https://spicygov.ai',
  registration: 'spicyregs',
  catalogId: profile.catalogs.spicyregs.id,
  files: new Map([
    [
      'urn:ddk:dataset:agency-monthly-volume',
      'https://data.spicy-regs.dev/agency_monthly_volume.parquet',
    ],
    ['urn:ddk:dataset:agency-stats', 'https://data.spicy-regs.dev/agency_stats.parquet'],
    ['urn:ddk:dataset:discovery-signals', 'https://data.spicy-regs.dev/discovery_signals.parquet'],
  ]),
};
