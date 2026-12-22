import { useState } from 'react';
import { exactStringify } from '../../domain/exact';
import type { EvidenceResult, RecordRef } from '../../domain/types';
import { request } from '../../lib/client';

const most = 60_000;

/** The publisher's own record of one check, opened only when someone asks for it. */
export function FullRecord({
  catalog,
  sha256,
  record,
}: {
  catalog: string;
  sha256: string;
  record: RecordRef;
}) {
  const [state, setState] = useState<'closed' | 'busy' | 'failed' | { text: string; cut: boolean }>(
    'closed',
  );
  const open = async () => {
    setState('busy');
    try {
      const result = await request<EvidenceResult>('/api/evidence', AbortSignal.timeout(20_000), {
        catalogId: catalog,
        catalogSha256: sha256,
        record,
      });
      const text =
        typeof result.document === 'string' ? result.document : exactStringify(result.document, 2);
      setState({ text: text.slice(0, most), cut: text.length > most });
    } catch {
      setState('failed');
    }
  };
  if (typeof state === 'object')
    return (
      <>
        <pre
          className="code"
          style={{ maxHeight: 420 }}
          tabIndex={0}
          role="region"
          aria-label="Full check record"
        >
          <code>{state.text}</code>
        </pre>
        {state.cut && <p className="quiet">The record is longer than this. Its start is shown.</p>}
        <button type="button" className="link strong" onClick={() => setState('closed')}>
          Close the record
        </button>
      </>
    );
  return (
    <p role="status">
      {state === 'failed' && 'The record didn’t open. '}
      <button
        type="button"
        className="link strong"
        disabled={state === 'busy'}
        onClick={() => void open()}
      >
        {state === 'busy'
          ? 'Opening the record'
          : state === 'failed'
            ? 'Try again'
            : 'Open the full record'}
      </button>
    </p>
  );
}
