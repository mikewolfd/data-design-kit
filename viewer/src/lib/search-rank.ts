export type CalibratedRank = {
  scoreScale: 'calibrated_v1';
  tier: number;
  score: number;
  effectiveScore: number;
  plane: 'exact' | 'sparse' | 'dense' | 'hybrid' | 'passage';
  rawScore: number;
  authorityWeight: number;
};

export type RowRanking = {
  rank?: CalibratedRank;
  groupId?: string | number;
  groupSize?: number;
  collapsedCount?: number;
  duplicateCount?: number;
  collapsedCountIsLowerBound?: boolean;
};

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isCalibratedRank(value: unknown): value is CalibratedRank {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rank = value as Record<string, unknown>;
  return (
    rank.scoreScale === 'calibrated_v1' &&
    count(rank.tier) &&
    rank.tier <= 3 &&
    typeof rank.plane === 'string' &&
    ['exact', 'sparse', 'dense', 'hybrid', 'passage'].includes(rank.plane) &&
    typeof rank.score === 'number' &&
    rank.score >= 0 &&
    rank.score <= 1 &&
    typeof rank.authorityWeight === 'number' &&
    rank.authorityWeight > 0 &&
    rank.authorityWeight <= 2 &&
    Number.isFinite(rank.rawScore) &&
    typeof rank.effectiveScore === 'number' &&
    rank.effectiveScore >= 0 &&
    rank.effectiveScore <= 2
  );
}

export function validRanking(row: Record<string, unknown>): boolean {
  return (
    (row.rank === undefined || isCalibratedRank(row.rank)) &&
    (row.groupId === undefined ||
      count(row.groupId) ||
      (typeof row.groupId === 'string' && !!row.groupId)) &&
    (row.groupSize === undefined || (count(row.groupSize) && row.groupSize > 0)) &&
    (row.collapsedCount === undefined || count(row.collapsedCount)) &&
    (row.duplicateCount === undefined || count(row.duplicateCount)) &&
    (row.collapsedCountIsLowerBound === undefined ||
      typeof row.collapsedCountIsLowerBound === 'boolean')
  );
}

// Copy only the public fields. A group may contain more members than matched this query.
export function publicRanking(row: RowRanking): RowRanking {
  const { rank, groupId, groupSize, collapsedCount, collapsedCountIsLowerBound } = row;
  const duplicateCount = row.duplicateCount ?? collapsedCount;
  return {
    ...(rank && {
      rank: {
        scoreScale: rank.scoreScale,
        tier: rank.tier,
        score: rank.score,
        effectiveScore: rank.effectiveScore,
        plane: rank.plane,
        rawScore: rank.rawScore,
        authorityWeight: rank.authorityWeight,
      },
    }),
    ...(groupId !== undefined && { groupId }),
    ...(groupSize !== undefined && { groupSize }),
    ...(collapsedCount !== undefined && { collapsedCount }),
    ...(duplicateCount !== undefined && { duplicateCount }),
    ...(collapsedCountIsLowerBound !== undefined && { collapsedCountIsLowerBound }),
  };
}
