/** Pure helpers for coverage candor banners, table notices, 4-tier provenance badges, and #page=N anchors. */

import type {
  CoverageCandorMeta,
  CoverageNotice,
  DisplayProvenance,
  ProvenanceTierOrSuppressed,
  Rule23FirewallState,
  TableNotice,
} from './wire-contracts';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const PAGE_FRAGMENT_RE = /#page=\d+$/i;
const MAX_SAFE_URL_LENGTH = 2048;

export const STATUTORY_CAMPAIGN_CITATION = '52 U.S.C. § 30111(a)(4)';

export function safeHttpUrl(raw?: string | null): string | undefined {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SAFE_URL_LENGTH) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function buildSafePageAnchorUrl(
  sourceUrl?: string | null,
  pageNumber?: number | null,
): string | undefined {
  const safe = safeHttpUrl(sourceUrl);
  if (!safe) return undefined;
  const base = safe.replace(PAGE_FRAGMENT_RE, '');
  if (typeof pageNumber !== 'number' || !Number.isSafeInteger(pageNumber) || pageNumber < 1) {
    return base;
  }
  const hashIdx = base.indexOf('#');
  const withoutFrag = hashIdx >= 0 ? base.slice(0, hashIdx) : base;
  return `${withoutFrag}#page=${pageNumber}`;
}

export type ResolvedProvenanceBadge = {
  tier: ProvenanceTierOrSuppressed;
  badgeLabel: string;
  tone: 'asserted' | 'derived' | 'hypothesis' | 'suppressed';
  publishableAsFact: boolean;
  hiddenByDefaultInCitizenMode: boolean;
  caveat: string;
};

export function resolveProvenanceBadge(
  input: DisplayProvenance | ProvenanceTierOrSuppressed | undefined,
  opts: { citizenMode?: boolean; suppressedCount?: number } = {},
): ResolvedProvenanceBadge {
  const citizen = Boolean(opts.citizenMode);
  if (input && typeof input === 'object') {
    if (input.tier === 'ASSERTED') {
      return {
        tier: 'ASSERTED',
        badgeLabel: input.badgeLabel || 'Official Record',
        tone: 'asserted',
        publishableAsFact: true,
        hiddenByDefaultInCitizenMode: false,
        caveat: input.caveat || '',
      };
    }
    if (input.tier === 'DERIVED') {
      return {
        tier: 'DERIVED',
        badgeLabel: input.badgeLabel || 'Linked from records',
        tone: 'derived',
        publishableAsFact: false,
        hiddenByDefaultInCitizenMode: false,
        caveat:
          input.caveat ||
          'Derived by linking published records; verify primary sources before citing.',
      };
    }
    return {
      tier: 'HYPOTHESIS_SIGNAL',
      badgeLabel: citizen
        ? 'Unusual pattern — check before citing'
        : input.badgeLabel || 'Unverified lead',
      tone: 'hypothesis',
      publishableAsFact: false,
      hiddenByDefaultInCitizenMode: !input.showInDefaultCitizenUi,
      caveat:
        input.caveat ||
        'Exploratory statistical signal only; do not publish or cite as verified fact.',
    };
  }

  switch (input) {
    case 'DERIVED':
      return {
        tier: 'DERIVED',
        badgeLabel: 'Linked from records',
        tone: 'derived',
        publishableAsFact: false,
        hiddenByDefaultInCitizenMode: false,
        caveat: 'Derived by linking published records; verify primary sources before citing.',
      };
    case 'HYPOTHESIS_SIGNAL':
      return {
        tier: 'HYPOTHESIS_SIGNAL',
        badgeLabel: citizen ? 'Unusual pattern — check before citing' : 'Unverified lead',
        tone: 'hypothesis',
        publishableAsFact: false,
        hiddenByDefaultInCitizenMode: true,
        caveat: 'Exploratory statistical signal only; do not publish or cite as verified fact.',
      };
    case 'REVOKED':
    case 'WITHHELD': {
      const n =
        typeof opts.suppressedCount === 'number' &&
        Number.isSafeInteger(opts.suppressedCount) &&
        opts.suppressedCount > 0
          ? opts.suppressedCount
          : 0;
      const word = input === 'REVOKED' ? 'revoked' : 'withheld';
      return {
        tier: input,
        badgeLabel:
          n > 0
            ? `${n.toLocaleString('en-US')} ${word}`
            : `${word[0]!.toUpperCase()}${word.slice(1)}`,
        tone: 'suppressed',
        publishableAsFact: false,
        hiddenByDefaultInCitizenMode: false,
        caveat: `Excluded under fail-closed disclosure policy (${word} identifiers are never shown).`,
      };
    }
    case 'ASSERTED':
    default:
      return {
        tier: 'ASSERTED',
        badgeLabel: 'Official Record',
        tone: 'asserted',
        publishableAsFact: true,
        hiddenByDefaultInCitizenMode: false,
        caveat: '',
      };
  }
}

export function shouldShowProvenanceBadge(
  badge: ResolvedProvenanceBadge,
  opts: { citizenMode?: boolean; showUnverifiedLeads?: boolean } = {},
): boolean {
  if (
    opts.citizenMode &&
    badge.tier === 'HYPOTHESIS_SIGNAL' &&
    badge.hiddenByDefaultInCitizenMode &&
    !opts.showUnverifiedLeads
  ) {
    return false;
  }
  return true;
}

const TABLE_NOTICE_REASON_LABELS: Readonly<Record<string, string>> = {
  long_rows: 'searched separately for long-row matching',
  separate_index: 'indexed separately for faster lookup',
  subset_index: 'searched via its dedicated subset index',
};

export function formatTableNotice(notice: TableNotice): string {
  const raw = (notice.reason ?? '').trim();
  const sep = raw.lastIndexOf(':');
  const table = sep > 0 ? raw.slice(0, sep).replaceAll('_', ' ').replaceAll('-', ' ') : '';
  const code = sep >= 0 ? raw.slice(sep + 1) : raw;
  const explained = TABLE_NOTICE_REASON_LABELS[code] ?? code.replaceAll('_', ' ');
  if (table) return `${notice.catalogId} (${table}): ${explained}.`;
  return `${notice.catalogId}: ${explained}.`;
}

const COURTS_PATTERNS =
  /(?:court[-_]opinion[-_]clusters|court[-_]opinion[-_]texts|courts[-_]legal|courtlistener)/i;
const OIRA_PATTERNS = /(?:oira[-_]reviews|oira[-_]meetings|rulemaking)/i;
const HCRIS_PATTERNS = /(?:hospital[-_]cost[-_]reports|cms[-_])/i;
const CAMPAIGN_PATTERNS = /(?:campaign[-_]finance|fec[-_]|contributions)/i;

export function inferStaticCoverageNotices(
  catalogId?: string,
  datasets: readonly string[] = [],
): CoverageNotice[] {
  const tokens = [catalogId ?? '', ...datasets].filter(Boolean);
  if (!tokens.length) return [];
  const joined = tokens.join(' ');
  const out: CoverageNotice[] = [];

  if (COURTS_PATTERNS.test(joined)) {
    out.push({
      code: 'blocked_courts',
      label: 'Blocked court records excluded',
      detail:
        'Public coverage excludes 826,000 blocked opinions and 34.6M bankruptcy dockets that are not open for bulk indexing.',
      excludedCount: 826_000,
    });
  }
  if (OIRA_PATTERNS.test(joined)) {
    out.push({
      code: 'oira_exempt',
      label: 'OIRA-exempt independent agencies',
      detail:
        'Independent regulatory agencies exempt from EO 12866 review do not appear in OIRA review or meeting logs.',
    });
  }
  if (HCRIS_PATTERNS.test(joined)) {
    out.push(
      {
        code: 'sampled_hcris',
        label: 'Sampled HCRIS extract',
        detail:
          'Hospital cost-report coverage reflects a sampled 2,325-row extract rather than the full universe of filings.',
      },
      {
        code: 'subreg_cms_oig_gap',
        label: 'Sub-regulatory guidance gap',
        detail:
          'Sub-regulatory CMS and OIG guidance documents (manual updates, FAQs, advisory letters) are not completely indexed here.',
      },
    );
  }
  return out;
}

export function resolveRule23Firewall(
  coverageCandor?: CoverageCandorMeta,
  opts: { campaignOptIn?: boolean; catalogId?: string; datasets?: readonly string[] } = {},
): Rule23FirewallState {
  if (coverageCandor?.rule23Firewall) {
    const fw = coverageCandor.rule23Firewall;
    if (fw.mode === 'campaign_opt_in') {
      return {
        mode: 'campaign_opt_in',
        ...(fw.excludedBundles ? { excludedBundles: fw.excludedBundles } : {}),
        statutoryNotice: fw.statutoryNotice || STATUTORY_CAMPAIGN_CITATION,
      };
    }
    return fw;
  }
  const hasCampaignToken = CAMPAIGN_PATTERNS.test(
    [opts.catalogId ?? '', ...(opts.datasets ?? [])].join(' '),
  );
  if (opts.campaignOptIn || hasCampaignToken) {
    return {
      mode: 'campaign_opt_in',
      statutoryNotice: STATUTORY_CAMPAIGN_CITATION,
    };
  }
  return {
    mode: 'official_only',
    excludedBundles: ['campaign_finance'],
  };
}

export function mergeCoverageCandorNotices(
  coverageCandor?: CoverageCandorMeta,
  opts: { catalogId?: string; datasets?: readonly string[] } = {},
): CoverageNotice[] {
  const byCode = new Map<string, CoverageNotice>();
  for (const notice of inferStaticCoverageNotices(opts.catalogId, opts.datasets)) {
    byCode.set(notice.code, notice);
  }
  for (const notice of coverageCandor?.notices ?? []) {
    byCode.set(notice.code, notice);
  }
  if (
    typeof coverageCandor?.blocked_excluded_count === 'number' &&
    coverageCandor.blocked_excluded_count > 0 &&
    !byCode.has('blocked_courts')
  ) {
    byCode.set('blocked_courts', {
      code: 'blocked_courts',
      label: 'Blocked records excluded',
      detail: `${coverageCandor.blocked_excluded_count.toLocaleString('en-US')} blocked records are excluded from this result.`,
      excludedCount: coverageCandor.blocked_excluded_count,
    });
  }
  return [...byCode.values()];
}
