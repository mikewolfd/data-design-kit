import { useState } from 'react';
import type { CSSProperties } from 'react';
import type { Vote } from '../data/types';
import { product } from '../data/brand';
import { contrast, planeTheme, themeStyle } from '../data/theme';
import { useEarly } from './useEarly';
import { VoteChart } from './VoteChart';

const tries = ['#6b2f96', '#1d4ed8', '#c2410c', '#0f5c4a', '#ffc21a', '#8a8a86', '#fdf6e3'];

export function ThemeTry({ votes }: { votes: Vote[] }) {
  const [at, setAt] = useState(23);
  const [name, setName] = useState('Example County Records');
  const [color, setColor] = useState('#1d4ed8');
  const [last, setLast] = useState(() => planeTheme('#1d4ed8'));
  const answer = planeTheme(color);
  const theme = answer.ok ? answer.theme : last.ok ? last.theme : undefined;
  const show = (next: string) => { setColor(next); const checked = planeTheme(next); if (checked.ok) setLast(checked); };
  const field = useEarly<HTMLInputElement>('#1d4ed8', show);
  const choose = (next: string) => { show(next); if (field.current) field.current.value = next; };
  return (
    <div className="hero">
      <div style={{ paddingRight: 'clamp(0px,4vw,56px)', paddingBottom: 32, display: 'grid', gap: 24, alignContent: 'start' }}>
        <label><b style={{ display: 'block' }}>Name</b><span className="field"><input id="theme-name" value={name} maxLength={64} onChange={(event) => setName(event.target.value)} /></span></label>
        <div>
          <label htmlFor="theme-color"><b>Color of the charts and the dataset’s block</b></label>
          <span className="field"><input type="color" aria-label="Pick a color" value={/^#[0-9a-f]{6}$/i.test(color) ? color : '#1d4ed8'} onChange={(event) => choose(event.target.value)} style={{ flex: '0 0 44px', padding: 0, minHeight: 44 }} /><input id="theme-color" ref={field} defaultValue="#1d4ed8" onChange={(event) => show(event.target.value)} spellCheck={false} /></span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
            {tries.map((item) => <button key={item} type="button" aria-label={`Try ${item}`} aria-pressed={item === color} onClick={() => choose(item)} style={{ width: 44, height: 44, background: item, border: item === color ? '4px solid var(--ink)' : '1px solid var(--edge)', borderRadius: 4 }} />)}
          </div>
        </div>
        <p role="status" className="read"><b>{answer.ok ? 'This color works.' : 'This color is refused.'}</b> {answer.ok ? `Text on it is ${contrast(answer.theme.plane, answer.theme.ink).toFixed(1)} to 1 in contrast, and quiet text ${contrast(answer.theme.plane, answer.theme.quiet).toFixed(1)} to 1.` : `${answer.reason} The last color that worked stays.`}</p>
      </div>
      <div style={{ ...(theme ? themeStyle(theme) : {}) } as CSSProperties}>
        <p className="brand" style={{ overflow: 'hidden', textOverflow: 'ellipsis', display: 'block', color: 'var(--mark)' }}>{name || product.name}</p>
        <VoteChart votes={votes} at={at} onPick={setAt} tall="200px">Shown in {theme?.plane}</VoteChart>
        <p style={{ background: 'var(--plane)', color: 'var(--on-plane)', padding: 18, marginTop: 16 }}><b>Roll-call votes</b><span className="small" style={{ display: 'block', color: 'var(--on-plane-quiet)' }}>published by {name || product.name}</span></p>
      </div>
    </div>
  );
}
