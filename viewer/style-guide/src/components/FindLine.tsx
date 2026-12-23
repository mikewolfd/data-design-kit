import { useState } from 'react';

/** One sentence that asks for one exact value. It opens on a value that is really there. */
export function FindLine({
  fields,
  field,
  text,
  wrong,
  busy = false,
  onChange,
  onFind,
}: {
  fields: { key: string; label: string }[];
  field: string;
  text: string;
  wrong?: string | undefined;
  busy?: boolean;
  onChange: (field: string, text: string) => void;
  onFind: () => void;
}) {
  const [id] = useState(() => `find-line-${fields.length}`);
  return (
    <form
      className="find-line"
      aria-label="Look up one value"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onFind();
      }}
    >
      <p>
        <span>Find rows where </span>
        <select
          aria-label="Column"
          value={field}
          onChange={(event) => onChange(event.target.value, '')}
        >
          {fields.map((item) => (
            <option key={item.key} value={item.key}>
              {item.label}
            </option>
          ))}
        </select>
        <span> is exactly </span>
        <input
          aria-label="Value"
          value={text}
          size={Math.min(24, Math.max(8, text.length))}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-invalid={wrong ? true : undefined}
          aria-describedby={wrong ? id : undefined}
          onChange={(event) => onChange(field, event.target.value)}
        />
      </p>
      <button type="submit" className="link strong" disabled={busy}>
        {busy ? 'Looking' : 'Find them'}
      </button>
      {wrong && (
        <p id={id} role="alert" className="find-wrong">
          {wrong}
        </p>
      )}
    </form>
  );
}
