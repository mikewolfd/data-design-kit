export type Look = { publisher: string; state: 'looking' | 'done' | 'failed'; datasets?: number; /** Tables that only join others, which every count of datasets leaves out. */ linking?: number };

/** Who was asked and who answered. A solid line finished; a dotted line did not. */
export function Looked({ looks, brief = false }: { looks: Look[]; /** One line at every width, for a page that already names who was asked. */ brief?: boolean }) {
  const failed = looks.some((look) => look.state === 'failed');
  const looking = looks.some((look) => look.state === 'looking');
  const total = looks.reduce((sum, look) => sum + (look.datasets ?? 0), 0);
  const linking = looks.reduce((sum, look) => sum + (look.linking ?? 0), 0);
  const also = (n = 0) => (n ? ` and ${n} linking ${n === 1 ? 'table' : 'tables'}` : '');
  return (
    <>
    {!failed && <p className={`looked-all${brief ? '' : ' phone'}${looking ? ' stop' : ''}`}>{looking ? 'Checking' : 'Checked'} the titles, descriptions and columns of {looking && !total ? 'every dataset' : `${total} ${total === 1 ? 'dataset' : 'datasets'}${also(linking)}`}</p>}
    {(failed || !brief) && <ul className={failed ? 'looked' : 'looked wide'} aria-label="Where we looked">
      {looks.map((look) => (
        <li key={look.publisher} className={look.state === 'done' ? undefined : 'stop'}>
          <b>{look.publisher}</b>
          <span className="quiet small">
            {look.state === 'done' ? `Checked all ${look.datasets} descriptions${look.linking ? `${also(look.linking)}` : ''}` : look.state === 'looking' ? 'Still looking' : 'Did not answer'}
          </span>
        </li>
      ))}
    </ul>}
    </>
  );
}
