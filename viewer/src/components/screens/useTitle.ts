import { useEffect } from 'react';
import { tabTitle } from '../../lib/screens/titles';

/** Keeps the browser tab's title true while buttons change what the page shows. */
export function useTitle(title: string | undefined): void {
  useEffect(() => {
    const site = document.querySelector<HTMLMetaElement>('meta[name="application-name"]')?.content;
    if (title && site) document.title = tabTitle(title, site);
  }, [title]);
}
