import { countParts, type Counted } from '../../lib/screens/counts';
import { firstSentence } from '../../lib/screens/names';

/** What one count counts, beside its label. */
export function CountNote({ name, says }: { name: string; says: string }) {
  const note = countParts({ name, says });
  return (
    <>
      {note.says}
      {note.more && (
        <details className="more">
          <summary>More about this count</summary>
          {note.more}
        </details>
      )}
    </>
  );
}

/** What the numbers on screen count, right beside them. */
export function CountNotes({ tables, most = 4 }: { tables: Counted[]; most?: number }) {
  const several = tables.length > 1;
  const lines = tables.flatMap(({ title, row, counts }) => [
    ...(row
      ? [{ key: `${title}|`, label: `One row of ${title}`, says: firstSentence(row) || row }]
      : []),
    ...counts.map(({ name, label, says }) => ({
      key: `${title}|${name}`,
      name,
      label: several ? `${label} in ${title}` : label,
      says,
    })),
  ]);
  if (!lines.length) return null;
  const list = (part: typeof lines) =>
    part.map((line) => (
      <div key={line.key}>
        <dt>{line.label}</dt>
        <dd>{'name' in line ? <CountNote name={line.name} says={line.says} /> : line.says}</dd>
      </div>
    ));
  return (
    <div className="counted small">
      <dl aria-label="What the numbers count">{list(lines.slice(0, most))}</dl>
      {lines.length > most && (
        <details className="more">
          <summary>What {lines.length - most} more of these numbers count</summary>
          <dl>{list(lines.slice(most))}</dl>
        </details>
      )}
    </div>
  );
}
