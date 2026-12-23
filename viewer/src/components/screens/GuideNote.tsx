import type { Guide } from '../../lib/screens/guides';

/** How the publisher would go about a question: short, then the steps as links. */
export function GuideNote({
  guide,
  open,
  level = 2,
}: {
  guide: Guide;
  /** The question already on screen, so its own steps never link back to it. */
  open?: string | undefined;
  level?: 2 | 3 | 4;
}) {
  const Heading = `h${level}` as const;
  const own = open !== undefined && guide.asks.includes(open);
  return (
    <article id={guide.id} className="guide-note">
      <Heading className="lesser">
        {guide.answer && !own ? <a href={guide.answer}>{guide.question}</a> : guide.question}
      </Heading>
      <p className="read">{guide.summary}</p>
      {guide.steps.length > 0 && (
        <ol className="rules begin">
          {guide.steps.map((step) => (
            <li key={step.label}>
              <b>{step.href ? <a href={step.href}>{step.label}</a> : step.label}</b>
              <br />
              <span className="quiet">
                {step.says}
                {step.elsewhere && ` Opens ${step.elsewhere}.`}
              </span>
            </li>
          ))}
        </ol>
      )}
      <p className="quiet">
        Written by {guide.by.url ? <a href={guide.by.url}>{guide.by.name}</a> : guide.by.name}. Last
        reviewed {guide.reviewed}.
      </p>
      {(guide.covers.length > 0 || guide.basis.length > 0 || guide.again) && (
        <details className="more">
          <summary>What this covers and what it’s based on</summary>
          {guide.covers.map((line) => (
            <p key={line} className="read">
              {line}
            </p>
          ))}
          {guide.basis.length > 0 && (
            <p className="read">
              Based on:{' '}
              {guide.basis.map((item, at) => (
                <span key={item.label}>
                  {at > 0 && '; '}
                  {item.url ? <a href={item.url}>{item.label}</a> : item.label}
                </span>
              ))}
              .
            </p>
          )}
          {guide.again && <p className="quiet read">{guide.again}</p>}
        </details>
      )}
    </article>
  );
}
