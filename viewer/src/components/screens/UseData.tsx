import { useEffect, useState } from 'react';
import { UseIt, type Way } from '../../../style-guide/src/components/UseIt';

/** Ways to start. The server can sit behind another address, so links use the one the reader sees. */
export function UseData({ ways, origin }: { ways: Way[]; origin: string }) {
  const [shown, setShown] = useState(ways);
  useEffect(
    () =>
      setShown(ways.map((way) => ({ ...way, text: way.text.replaceAll(origin, location.origin) }))),
    [ways, origin],
  );
  return <UseIt ways={shown} />;
}
