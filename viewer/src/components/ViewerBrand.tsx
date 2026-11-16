import type { ViewerTheme } from '../lib/theme';

export function ViewerBrand({
  theme,
  onHome,
  compact = false,
}: {
  theme: ViewerTheme;
  onHome?: () => void;
  compact?: boolean;
}) {
  return (
    <a
      className={compact ? 'brand brand-compact' : 'brand'}
      href="/"
      aria-label={`${theme.brand.mark} ${theme.brand.name} home`}
      onClick={(event) => {
        if (
          onHome &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          event.button === 0
        ) {
          event.preventDefault();
          onHome();
        }
      }}
    >
      <span className="brand-mark" aria-hidden="true">
        {theme.brand.mark}
      </span>{' '}
      <span className="brand-name">{theme.brand.name}</span>
    </a>
  );
}
