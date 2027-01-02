import type { ViewerDisplayOverrides } from '../theme';

/**
 * Config-driven display-layer label, citation, and origin rewrites.
 * Zero catalog names, table names, or deployment hosts live in source code;
 * operators supply mappings via `DDK_VIEWER_THEME_JSON` (`display`).
 */
export function displayCatalogLabel(
  label: string,
  display?: ViewerDisplayOverrides,
): string {
  const map = display?.legacyLabels;
  if (!map) return label;
  const key = label.trim().toLowerCase();
  return Object.hasOwn(map, key) ? map[key]! : label;
}

export function displayPublicDataUrl(
  url: string,
  display?: ViewerDisplayOverrides,
): string {
  const rewrites = display?.hostRewrites;
  if (!rewrites) return url;
  for (const [legacy, target] of Object.entries(rewrites)) {
    if (url.startsWith(legacy) && (url.length === legacy.length || url[legacy.length] === '/')) {
      return target + url.slice(legacy.length);
    }
  }
  return url;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function displayCitationText(
  text: string,
  display?: ViewerDisplayOverrides,
): string {
  if (!display) return text;
  let next = text;
  const citationName = display.citationName?.trim();
  if (citationName && display.legacyLabels) {
    for (const legacy of Object.keys(display.legacyLabels)) {
      if (!legacy.trim()) continue;
      const pattern = escapeRegExp(legacy.trim());
      next = next
        .replace(new RegExp(`\\bFrom\\s+${pattern}\\.`, 'gi'), `From ${citationName}.`)
        .replace(new RegExp(`^${pattern}\\.`, 'i'), `${citationName}.`);
    }
  }
  if (display.hostRewrites) {
    for (const [legacy, target] of Object.entries(display.hostRewrites)) {
      next = next.replaceAll(legacy, target);
    }
  }
  return next;
}
