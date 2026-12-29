import type { CatalogSnapshot, ReadRequest, ReadResult, Website } from '../domain/types';
import { matchesCatalogPin } from '../lib/catalog-pin';
import {
  atlasOf,
  compactCatalog,
  type Atlas,
  type CompactCatalog,
  type Silent,
} from '../lib/screens/compact';
import { readFront, type Table } from '../lib/screens/read';
import { noPicks, type Picks } from '../lib/screens/picks';
import { trailHref } from '../lib/screens/follow';
import { placeOf } from '../lib/screens/links';
import type { Front } from '../lib/screens/rows';
import { resolveRequestContainer } from './container';
import type { CatalogServicePort, ViewerPlatformContainer } from './ports';
import { isHttpErrorLike, LIMITS, ViewerError } from './shared';

type Kept = { at: number; view: CompactCatalog | Promise<CompactCatalog> };
/* A node server pins its catalogs for life. An edge server can move to a newer release, so it looks again. */
const kept = new WeakMap<object, Map<string, Kept>>();
const edgeLifeMs = 60_000;

function compact(snapshot: CatalogSnapshot): CompactCatalog {
  const links = (snapshot.federation?.links ?? []).filter((link) =>
    matchesCatalogPin(link.source.pin, snapshot),
  );
  return compactCatalog(snapshot, links);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The store opens only two catalogs at a time and refuses a third, so a refusal means "ask again shortly". */
export async function snapshotWhenFree(
  service: Pick<CatalogServicePort, 'snapshot'>,
  id: string,
  signal?: AbortSignal,
): Promise<CatalogSnapshot> {
  for (let turn = 0; ; turn += 1)
    try {
      return await service.snapshot(id, signal);
    } catch (error) {
      if (!isHttpErrorLike(error) || error.code !== 'server_busy' || turn >= 20) throw error;
      await wait(100);
    }
}

export async function compactById(
  container: ViewerPlatformContainer,
  id: string,
): Promise<CompactCatalog> {
  const { catalogService: service } = container;
  const views = kept.get(service) ?? new Map<string, Kept>();
  kept.set(service, views);
  const known = views.get(id);
  if (known && (container.provider === 'node-local' || Date.now() - known.at < edgeLifeMs))
    return known.view;
  const view = snapshotWhenFree(service, id).then(compact);
  /* On the edge a visitor who leaves takes their unfinished reads with them, so only a finished view is shared. */
  if (container.provider !== 'node-local') {
    const done = await view;
    views.set(id, { at: Date.now(), view: done });
    return done;
  }
  views.set(id, { at: Date.now(), view });
  /* A failure is never remembered, so asking again really asks. */
  view.catch(() => {
    if (views.get(id)?.view === view) views.delete(id);
  });
  return view;
}

export type Listed = { id: string; title: string; website?: Website };
export type Listing = { catalogs: Listed[]; silent: Silent[]; picks: Picks };

export async function listing(container: ViewerPlatformContainer): Promise<Listing> {
  const { catalogs, unavailable } = await container.catalogService.list();
  const named = new Set(catalogs.map((entry) => entry.id));
  return {
    catalogs: catalogs
      .slice(0, LIMITS.catalogs)
      .map(({ id, title, website }) => ({ id, title, ...(website ? { website } : {}) })),
    /* A catalog that failed before is still listed and gets asked again. One that is only in the failures is not. */
    silent: unavailable
      .filter((entry) => !named.has(entry.id))
      .map(({ id }) => ({ id, title: id })),
    picks: container.catalogService.picks?.() ?? noPicks,
  };
}

/** The catalogs a prompt names, or nothing when the list doesn't open soon. The page is worth more than the prompt. */
export async function shelvesOf(locals: unknown, budgetMs = 1500): Promise<Listed[] | undefined> {
  const listed = resolveRequestContainer(locals)
    .then(listing)
    .then(({ catalogs }) => catalogs)
    .catch(() => undefined);
  return Promise.race([listed, wait(budgetMs).then(() => undefined)]);
}

/** The federation's own front-page lead, or nothing when the list doesn't open soon. */
export async function leadOf(locals: unknown, budgetMs = 1000): Promise<string | undefined> {
  const lead = resolveRequestContainer(locals)
    .then(listing)
    .then(({ picks }) => picks.lead)
    .catch(() => undefined);
  return Promise.race([lead, wait(budgetMs).then(() => undefined)]);
}

/** An invitation to follow one row from table to table, or nothing when the list has none or doesn't open soon. */
export async function followOf(
  locals: unknown,
  budgetMs = 1000,
): Promise<{ href: string; says: string } | undefined> {
  const first = resolveRequestContainer(locals)
    .then(listing)
    .then(({ picks, catalogs }) =>
      picks.follows.find((item) => catalogs.some(({ id }) => id === placeOf(item.id).catalog)),
    )
    .catch(() => undefined);
  const pick = await Promise.race([first, wait(budgetMs).then(() => undefined)]);
  return (
    pick && { href: trailHref([{ place: placeOf(pick.id), where: pick.row }]), says: pick.says }
  );
}

/** Opens catalogs one after another, within one shared time limit, and says which stayed silent. */
export async function loadAtlas(locals: unknown, budgetMs = 9000): Promise<Atlas> {
  let container: ViewerPlatformContainer;
  let listed: Listing;
  try {
    container = await resolveRequestContainer(locals);
    listed = await listing(container);
  } catch (error) {
    /* The page above is already on screen, so it is told, not broken off. */
    console.error('screen: catalogs could not be listed', error);
    return { ...atlasOf([]), unlisted: true };
  }
  const { catalogs, silent, picks } = listed;
  const ends = Date.now() + budgetMs;
  const answered: CompactCatalog[] = [];
  const missing: Silent[] = [...silent];
  for (const { id, title } of catalogs) {
    const late = wait(Math.max(0, ends - Date.now())).then(() => undefined);
    const view = await Promise.race([compactById(container, id).catch(() => undefined), late]);
    if (view) answered.push(view);
    else missing.push({ id, title });
  }
  return atlasOf(answered, missing, picks);
}

export type Opened = { snapshot: CatalogSnapshot; container: ViewerPlatformContainer };
export type Trouble = { status: number; title: string; says: string; again: boolean };

/** Opens one catalog for a page, or explains in plain words why it could not. */
export async function openCatalog(locals: unknown, id: string): Promise<Opened | Trouble> {
  try {
    const container = await resolveRequestContainer(locals);
    return { container, snapshot: await snapshotWhenFree(container.catalogService, id) };
  } catch (error) {
    if (isHttpErrorLike(error) && error.status === 404)
      return {
        status: 404,
        title: 'This site has no publisher by that name',
        says: 'The link may be old, or the publisher’s data may have moved.',
        again: false,
      };
    if (!(error instanceof ViewerError))
      console.error('screen: catalog could not be opened', error);
    return {
      status: 503,
      title: 'We couldn’t open this catalog',
      says: 'It may be a short problem. This tells you nothing about the data itself, so try again before you draw a conclusion.',
      again: true,
    };
  }
}

/** Opens every catalog in full, one after another within a time limit, and names the ones that stayed silent. */
export async function openAll(
  locals: unknown,
  budgetMs = 9000,
): Promise<{ opened: Opened[]; silent: string[]; unlisted?: true }> {
  let container: ViewerPlatformContainer;
  let listed: Listing;
  try {
    container = await resolveRequestContainer(locals);
    listed = await listing(container);
  } catch (error) {
    console.error('screen: catalogs could not be listed', error);
    return { opened: [], silent: [], unlisted: true };
  }
  const ends = Date.now() + budgetMs;
  const opened: Opened[] = [];
  const silent = listed.silent.map(({ title }) => title);
  for (const { id, title } of listed.catalogs) {
    const late = wait(Math.max(0, ends - Date.now())).then(() => undefined);
    const snapshot = await Promise.race([
      snapshotWhenFree(container.catalogService, id).catch(() => undefined),
      late,
    ]);
    if (snapshot) opened.push({ container, snapshot });
    else silent.push(title);
  }
  return { opened, silent };
}

/** Rows for the first paint. A slow answer is left behind and the page asks again from the browser. */
export async function frontInTime(
  container: ViewerPlatformContainer,
  request: ReadRequest,
  table: Table,
  budgetMs = 1200,
): Promise<Front | undefined> {
  const ends = Date.now() + budgetMs;
  /* Once the page has answered, the browser asks for itself, so nothing more is read for it here. */
  const ask = async (wanted: ReadRequest) => {
    if (Date.now() >= ends) throw new RangeError('The page has already answered.');
    return (await container.catalogService.read(wanted)) as ReadResult;
  };
  return Promise.race([
    readFront(ask, request, table).then(
      /* Late, some of its questions were turned away, and it may hold other rows than the browser will find. */
      (front) => (Date.now() < ends ? front : undefined),
      () => undefined,
    ),
    wait(budgetMs).then(() => undefined),
  ]);
}
