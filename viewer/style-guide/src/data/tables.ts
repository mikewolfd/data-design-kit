import { heard, parties, positionIn, senators, voteOf } from './senate';

/** One table the SQL can use, and what ties it to a table that is already there. */
export type SqlTable = {
  name: string;
  title: string;
  href: string;
  columns: string[];
  /** The stated link that brought it in. Without one, people write the join themselves. */
  by?: { here: string; with: string; there: string };
};

/** The lines of SQL that bring a table in. */
export const joinLine = (table: SqlTable) =>
  table.by &&
  `JOIN ${table.name} ON ${table.name}.${table.by.here} = ${table.by.with}.${table.by.there}`;

/** Puts a join after the joins that are already there. SQL without a FROM comes back unchanged. */
export function withJoin(sql: string, line: string): string {
  const lines = sql.split('\n');
  const at = lines.findLastIndex((item) => /^\s*(FROM|JOIN)\s/i.test(item));
  if (at < 0) return sql;
  return [...lines.slice(0, at + 1), line, ...lines.slice(at + 1)].join('\n');
}

/** The columns of one table that the SQL names. A bare name that two tables share says nothing about either, and quoted text is a value. */
export function columnsUsed(sql: string, table: SqlTable, tables: SqlTable[]): Set<string> {
  const code = sql.replace(/'[^']*'/g, '');
  const full = new Set([...code.matchAll(/(\w+)\.(\w+)/g)].map(([name]) => name));
  const bare = new Set([...code.matchAll(/(?<![\w.])\w+(?![\w.])/g)].map(([name]) => name));
  const alone = (name: string) => tables.filter((item) => item.columns.includes(name)).length === 1;
  return new Set(
    table.columns.filter(
      (name) => full.has(`${table.name}.${name}`) || (bare.has(name) && alone(name)),
    ),
  );
}

export const partyQuestion = 'How did each party vote?';
export const partySql = `SELECT roll_call_votes.vote_day,
       roll_call_votes.result,
       member_votes.party,
       count(*) FILTER (WHERE position_normalized = 'yea') AS yes,
       count(*) FILTER (WHERE position_normalized = 'nay') AS no
FROM member_votes
JOIN roll_call_votes ON roll_call_votes.vote_id = member_votes.vote_id
GROUP BY ALL
ORDER BY vote_day DESC, party`;

export type PartyRow = {
  n: number;
  day: string;
  result: string;
  party: string;
  yes: number;
  no: number;
};
/** The same rows the SQL returns. A test runs it to prove they agree. */
export const partyRows: PartyRow[] = heard.flatMap((n) => {
  const vote = voteOf(n);
  return Object.keys(parties)
    .sort()
    .map((party) => {
      const own = senators
        .filter((senator) => senator.party === party)
        .map((senator) => positionIn(senator, n));
      return {
        n,
        day: vote?.long ?? '',
        result: vote?.result ?? '',
        party,
        yes: own.filter((item) => item === 'yes').length,
        no: own.filter((item) => item === 'no').length,
      };
    });
});
