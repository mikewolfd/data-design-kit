import profile from '../../../deploy/spicygov/federation.json' with { type: 'json' };
import type { FederationEndpoint, FederationLink, FederationPin } from '../../src/domain/types';

export const registrations = profile.catalogs;
export const list = { title: profile.title, url: profile.id + 'current.json' };

export function pin(registration: string): FederationPin {
  const { id, lockSha256 } = registrations[registration as keyof typeof registrations];
  return { id, lockSha256, registration, audience: 'public' };
}

type Side = (typeof profile.relationships)[number]['source' | 'target'];

const endpoint = (side: Side): FederationEndpoint => ({
  pin: pin(side.catalog),
  dataset: side.dataset,
  paths: side.fields.map((field) => [{ field }]),
  ...('select' in side && { select: side.select }),
  ...('when' in side && { when: side.when as FederationEndpoint['when'] }),
});

/** The links written in the reviewed file, in the form a published list gives them to the viewer. */
export const writtenLinks: FederationLink[] = profile.relationships.map(
  ({ id, source, target }) => ({
    id,
    origin: 'federation',
    source: endpoint(source),
    target: endpoint(target),
  }),
);
