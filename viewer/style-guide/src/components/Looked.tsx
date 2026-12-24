export type Look = { publisher: string; state: 'looking' | 'done' | 'failed'; datasets?: number };

/** Who was asked and who answered. A solid line finished; a dotted line did not. */
export function Looked({ looks, brief = false }: { looks: Look[]; /** One line at every width, for a page that already names who was asked. */ brief?: boolean }) {
  const failed = looks.some((look) => look.state === 'failed');
  const looking = looks.some((look) => look.state === 'looking');
  const total = looks.reduce((sum, look) => sum + (look.datasets ?? 0), 0);
  return (
    <>
    {!failed && <p className={`looked-all${brief ? '' : ' phone'}${looking ? ' stop' : ''}`}>{looking ? 'Checking' : 'Checked'} the titles, descriptions and columns of {looking && !total ? 'every dataset' : `${total} datasets`}</p>}
    {(failed || !brief) && <ul className={failed ? 'looked' : 'looked wide'} aria-label="Where we looked">
      {looks.map((look) => (
        <li key={look.publisher} className={look.state === 'done' ? undefined : 'stop'}>
          <b>{look.publisher}</b>
          <span className="quiet small">
            {look.state === 'done' ? `Checked all ${look.datasets} descriptions` : look.state === 'looking' ? 'Still looking' : 'Did not answer'}
          </span>
        </li>
      ))}
    </ul>}
    </>
  );
}
