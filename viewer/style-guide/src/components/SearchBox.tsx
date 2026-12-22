
type Props = { start?: string; label?: string; example?: string; onSearch?: (query: string) => void };

export function SearchBox({ start = '', label = 'Find data', example, onSearch }: Props) {
  return (
    <form role="search" action="search.html" style={{ display: 'flex', gap: 16, alignItems: 'stretch', flexWrap: 'wrap' }} onSubmit={(event) => {
      event.preventDefault();
      const query = String(new FormData(event.currentTarget).get('q') ?? '').trim();
      if (onSearch) onSearch(query);
      else {
        try { sessionStorage.setItem('ddk-query', query); } catch { /* the address carries it too */ }
        location.assign(`search.html?q=${encodeURIComponent(query)}`);
      }
    }}>
      <label className="field" style={{ flex: '1 1 16rem' }}>
        <span className="sr">{label}</span>
        <input id="find" name="q" type="search" defaultValue={start} placeholder={example} autoComplete="off" style={{ fontSize: 'var(--size-lead)' }} />
      </label>
      <button type="submit" className="main">{label}</button>
    </form>
  );
}
