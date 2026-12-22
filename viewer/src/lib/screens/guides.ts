/** What a publisher wrote about how to answer a question. On these screens it is simply more of the answer. */
import type { CatalogDataset, CatalogSnapshot } from '../../domain/types';
import { publisherMetadata, type PublisherGuide } from '../../features/publisher-metadata';
import { safeLink } from '../display';
import { findDataset } from './dataset-view';
import { screenHref, type Place } from './links';
import { dayWords } from './names';

type Step = { label: string; says: string; href?: string; elsewhere?: string };
export type Guide = {
  id: string;
  title: string;
  question: string;
  summary: string;
  steps: Step[];
  by: { name: string; url?: string };
  reviewed: string;
  again?: string;
  covers: string[];
  basis: { label: string; url?: string }[];
  /** The publisher's own questions this one leads to. */
  asks: string[];
  /** Opens the answer, when one of those questions can be asked here. */
  answer?: string;
};

function recipeSets(snapshot: CatalogSnapshot, id: string): CatalogDataset[] {
  const recipe = snapshot.catalog.recipes.find((item) => item.id === id);
  return [recipe?.resultDataset, ...Object.values(recipe?.inputs ?? {})].flatMap((name) => {
    const dataset = typeof name === 'string' ? findDataset(snapshot, name) : undefined;
    return dataset ? [dataset] : [];
  });
}

type Target = PublisherGuide['links'][number]['target'];
function setsOf(snapshot: CatalogSnapshot, target: Target): CatalogDataset[] {
  if (target.kind === 'external') return [];
  if (target.kind === 'recipe') return recipeSets(snapshot, target.recipeId);
  const dataset = findDataset(snapshot, target.datasetId);
  return dataset ? [dataset] : [];
}

function hrefOf(snapshot: CatalogSnapshot, target: Target): string | undefined {
  if (target.kind === 'external') return safeLink(target.url);
  const dataset = setsOf(snapshot, target)[0];
  if (!dataset) return undefined;
  const place: Place = {
    catalog: snapshot.id,
    dataset: dataset.alias,
    ...('versionId' in target ? { version: target.versionId } : {}),
    ...(target.kind === 'representation' ? { resource: target.representationId } : {}),
  };
  if (target.kind === 'recipe') return screenHref('ask', place, { q: target.recipeId });
  return screenHref(target.kind === 'representation' ? 'table' : 'dataset', place);
}

function coverWords({ coverage }: PublisherGuide): string[] {
  if (!coverage) return [];
  const { period, geography, population, inclusion, exclusions } = coverage;
  const dates =
    period &&
    [period.start && `From ${dayWords(period.start)}`, period.end && `to ${dayWords(period.end)}`]
      .filter(Boolean)
      .join(' ');
  return [
    dates && `${dates.charAt(0).toUpperCase()}${dates.slice(1)}.`,
    geography,
    population,
    inclusion,
    exclusions && `Leaves out: ${exclusions}`,
  ].filter((line): line is string => Boolean(line));
}

/** Every one the publisher wrote, or only those that lead to one dataset. */
export function guidesOf(snapshot: CatalogSnapshot, alias?: string): Guide[] {
  return publisherMetadata(snapshot)
    .guides.filter(
      ({ links }) =>
        !alias ||
        links.some(({ target }) => setsOf(snapshot, target).some((item) => item.alias === alias)),
    )
    .map((guide) => {
      const asks = guide.links.flatMap(({ target }) =>
        target.kind === 'recipe' ? [target.recipeId] : [],
      );
      const first = guide.links.find(({ target }) => target.kind === 'recipe');
      const answer = first && hrefOf(snapshot, first.target);
      const url = guide.author.url && safeLink(guide.author.url);
      return {
        id: guide.id,
        title: guide.title,
        question: guide.question,
        summary: guide.summary,
        steps: guide.links.map(({ label, purpose, target }): Step => {
          const href = hrefOf(snapshot, target);
          return {
            label,
            says: purpose,
            ...(href ? { href } : {}),
            ...(href && target.kind === 'external' ? { elsewhere: new URL(href).hostname } : {}),
          };
        }),
        by: { name: guide.author.name, ...(url ? { url } : {}) },
        reviewed: dayWords(guide.reviewedOn),
        ...(guide.reviewTrigger ? { again: guide.reviewTrigger } : {}),
        covers: coverWords(guide),
        basis: guide.evidence.map(({ label, sourceVersion, url: at }) => {
          const link = at && safeLink(at);
          return {
            label: `${label}${sourceVersion ? `, version ${sourceVersion}` : ''}`,
            ...(link ? { url: link } : {}),
          };
        }),
        asks,
        ...(answer ? { answer } : {}),
      };
    });
}

/** The ones that fit the question on screen. One written for another question here waits until that one is open. */
export const guidesFor = (guides: Guide[], open: string, here: string[]): Guide[] =>
  guides.filter(({ asks }) => {
    const among = asks.filter((id) => here.includes(id));
    return !among.length || among.includes(open);
  });
