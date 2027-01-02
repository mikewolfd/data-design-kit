/** 4-tier provenance badge and fail-closed suppression indicator (zero leaked withheld IDs). */

import { resolveProvenanceBadge, shouldShowProvenanceBadge } from '../../lib/browser/candor-badges';
import type {
  DisplayProvenance,
  ProvenanceTierOrSuppressed,
} from '../../lib/browser/wire-contracts';

export type ProvenanceBadgeProps = {
  provenance?: DisplayProvenance | ProvenanceTierOrSuppressed;
  citizenMode?: boolean;
  showUnverifiedLeads?: boolean;
  suppressedCount?: number;
  showCaveat?: boolean;
};

const TONE_STYLE: Readonly<Record<string, { borderColor: string; color: string }>> = {
  asserted: { borderColor: 'var(--ink)', color: 'var(--ink)' },
  derived: { borderColor: 'var(--quiet)', color: 'var(--quiet)' },
  hypothesis: { borderColor: 'var(--caution, var(--ink))', color: 'var(--caution, var(--ink))' },
  suppressed: { borderColor: 'var(--divide)', color: 'var(--quiet)' },
};

export function ProvenanceBadge({
  provenance,
  citizenMode = false,
  showUnverifiedLeads = false,
  suppressedCount,
  showCaveat = false,
}: ProvenanceBadgeProps) {
  const resolved = resolveProvenanceBadge(provenance, {
    citizenMode,
    ...(suppressedCount !== undefined ? { suppressedCount } : {}),
  });
  if (!shouldShowProvenanceBadge(resolved, { citizenMode, showUnverifiedLeads })) {
    return null;
  }
  const style = TONE_STYLE[resolved.tone] ?? TONE_STYLE.derived!;
  const isCaution = resolved.tone === 'hypothesis';
  return (
    <span
      className="provenance-badge"
      data-tier={resolved.tier}
      data-tone={resolved.tone}
      data-publishable={resolved.publishableAsFact ? 'true' : 'false'}
      title={resolved.caveat || undefined}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '2px 8px',
        borderRadius: 'var(--pill, 999px)',
        border: `1px solid ${style.borderColor}`,
        color: style.color,
        fontSize: 'var(--size-tick, 0.875rem)',
        lineHeight: 1.3,
        fontWeight: isCaution || resolved.tone === 'asserted' ? 600 : 400,
      }}
    >
      {resolved.badgeLabel}
      {showCaveat && resolved.caveat && (
        <span className="quiet small" style={{ fontWeight: 400 }}>
          — {resolved.caveat}
        </span>
      )}
    </span>
  );
}

export function SuppressedCountPill({
  kind,
  count,
}: {
  kind: 'REVOKED' | 'WITHHELD';
  count: number;
}) {
  if (!Number.isSafeInteger(count) || count <= 0) return null;
  return <ProvenanceBadge provenance={kind} suppressedCount={count} />;
}
