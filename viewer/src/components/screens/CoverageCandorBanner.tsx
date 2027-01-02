/** Coverage candor banner, House Rule XXIII enclave indicator, and calm tableNotices note. */

import {
  formatTableNotice,
  mergeCoverageCandorNotices,
  resolveRule23Firewall,
  STATUTORY_CAMPAIGN_CITATION,
} from '../../lib/browser/candor-badges';
import type { CoverageCandorMeta, TableNotice } from '../../lib/browser/wire-contracts';

export type CoverageCandorBannerProps = {
  coverageCandor?: CoverageCandorMeta;
  tableNotices?: readonly TableNotice[];
  catalogId?: string;
  datasets?: readonly string[];
  campaignOptIn?: boolean;
  showRule23?: boolean;
};

export function CoverageCandorBanner({
  coverageCandor,
  tableNotices,
  catalogId,
  datasets,
  campaignOptIn = false,
  showRule23 = false,
}: CoverageCandorBannerProps) {
  const notices = mergeCoverageCandorNotices(coverageCandor, {
    ...(catalogId ? { catalogId } : {}),
    ...(datasets ? { datasets } : {}),
  });
  const hasExplicitFirewall = Boolean(coverageCandor?.rule23Firewall) || campaignOptIn;
  const shouldRenderFirewall = showRule23 || hasExplicitFirewall;
  const firewall = shouldRenderFirewall
    ? resolveRule23Firewall(coverageCandor, {
        campaignOptIn,
        ...(catalogId ? { catalogId } : {}),
        ...(datasets ? { datasets } : {}),
      })
    : undefined;
  const cleanTableNotices = (tableNotices ?? []).filter(
    (item) => item && typeof item.catalogId === 'string' && typeof item.reason === 'string',
  );

  if (!notices.length && !firewall && !cleanTableNotices.length) return null;

  return (
    <aside
      className="coverage-candor"
      aria-label="Coverage and disclosure notes"
      style={{
        display: 'grid',
        gap: 8,
        marginTop: 12,
        padding: '10px 14px',
        border: 'var(--line-divide, 1px solid #d4d4d4)',
        borderRadius: 'var(--radius, 4px)',
        fontSize: 'var(--size-small, 0.95rem)',
      }}
    >
      {firewall && (
        <div
          className="rule23-indicator"
          data-mode={firewall.mode}
          role="note"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 8,
            alignItems: 'baseline',
          }}
        >
          <b>
            {firewall.mode === 'campaign_opt_in'
              ? `Campaign finance opt-in active (${firewall.statutoryNotice || STATUTORY_CAMPAIGN_CITATION})`
              : 'House Rule XXIII Official-Only Enclave'}
          </b>
          <span className="quiet small">
            {firewall.mode === 'campaign_opt_in'
              ? `Contributor/campaign records may be restricted for commercial or solicitation use under ${firewall.statutoryNotice || STATUTORY_CAMPAIGN_CITATION}.`
              : `Campaign finance bundles${firewall.excludedBundles?.length ? ` (${firewall.excludedBundles.join(', ')})` : ''} are excluded by default.`}
          </span>
        </div>
      )}

      {notices.map((notice) => (
        <div key={notice.code} className="candor-notice" data-code={notice.code} role="note">
          <b>{notice.label}:</b> <span className="quiet">{notice.detail}</span>
          {notice.statutoryCitation && (
            <span className="quiet small"> ({notice.statutoryCitation})</span>
          )}
        </div>
      ))}

      {cleanTableNotices.length > 0 && (
        <div className="table-notices" data-kind="informational" role="note">
          <span className="quiet small">
            <b>Search routing note:</b> {cleanTableNotices.map(formatTableNotice).join(' ')}
          </span>
        </div>
      )}
    </aside>
  );
}
