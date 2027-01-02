/** A publisher's public website: its logo, what it says about itself and the way there. */
import type { Website } from '../../domain/types';
import { displayCatalogLabel, displayPublicDataUrl } from '../../lib/screens/brand-labels';
import type { ViewerDisplayOverrides } from '../../lib/theme';
import { describedBy, siteName } from '../../lib/websites';

/* The logo is only decoration beside the name. As a background, one that doesn't load leaves no broken picture. */
export function SiteLogo({ site }: { site: Website | undefined }) {
  return (
    <span
      className="site-logo"
      aria-hidden="true"
      style={site?.logo ? { backgroundImage: `url("${new URL(site.logo).href}")` } : undefined}
    />
  );
}

export function SiteSays({
  site,
  display,
}: {
  site: Website;
  display?: ViewerDisplayOverrides;
}) {
  const shown = { ...site, url: displayPublicDataUrl(site.url, display) };
  return (
    <>
      {site.description && (
        <p className="read">
          {describedBy(site.description).map(({ text, href }, at) =>
            href ? (
              <a key={at} href={href}>
                {text}
              </a>
            ) : (
              text
            ),
          )}
        </p>
      )}
      <p>
        <a href={shown.url}>Visit {siteName(shown)}</a>
      </p>
    </>
  );
}

export function Site({
  site,
  display,
}: {
  site: Website;
  display?: ViewerDisplayOverrides;
}) {
  return (
    <div className="site">
      <SiteLogo site={site} />
      <div>
        <p>
          <b>{displayCatalogLabel(site.title, display)}</b>
        </p>
        <SiteSays site={site} display={display} />
      </div>
    </div>
  );
}
