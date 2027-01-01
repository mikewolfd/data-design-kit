import { useEffect, useState } from 'react';
import { UseIt, type Way } from '../../../style-guide/src/components/UseIt';
import { trackAction } from '../../lib/telemetry';

function actionNameForWay(name: string): string {
  const key = name.trim().toLowerCase();
  if (key === 'sql') return 'copy_sql';
  if (key === 'citation') return 'copy_citation';
  if (key === 'ai assistant') return 'ask_ai_open';
  if (key === 'python') return 'copy_python';
  if (key === 'r') return 'copy_r';
  return 'copy_snippet';
}

/** Ways to start. The server can sit behind another address, so links use the one the reader sees. */
export function UseData({ ways, origin }: { ways: Way[]; origin: string }) {
  const [shown, setShown] = useState(ways);
  useEffect(
    () =>
      setShown(ways.map((way) => ({ ...way, text: way.text.replaceAll(origin, location.origin) }))),
    [ways, origin],
  );
  return (
    <UseIt
      ways={shown}
      onCopy={(way) =>
        trackAction({
          surface: 'dataset',
          routeTemplate: '/dataset',
          actionName: actionNameForWay(way.name),
        })
      }
    />
  );
}
