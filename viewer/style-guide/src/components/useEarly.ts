import { useEffect, useRef } from 'react';

/** On a slow phone people type before the script arrives. Fields stay uncontrolled, and whatever is already in them counts. */
export function useEarly<T extends HTMLInputElement | HTMLSelectElement>(start: string, take: (value: string) => void) {
  const field = useRef<T>(null);
  useEffect(() => {
    if (field.current && field.current.value !== start) take(field.current.value);
    // Only what was there on arrival matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return field;
}
