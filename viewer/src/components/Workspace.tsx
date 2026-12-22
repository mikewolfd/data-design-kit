import { useEffect, useMemo, useRef, useState } from 'react';
import type { CatalogSnapshot, CatalogSummary } from '../domain/types';
import { request } from '../lib/client';
import { downloadJson, selectedVersion, titleOf, versionsOf, releaseFor } from '../lib/display';
import { datasetIntroduction, enumLabel, excerpt } from '../lib/content';
import { versionChoices } from '../lib/choice-labels';
import { Badge, Notice, Raw } from './Primitives';
import { Overview, Evidence, Activity, Compare } from './MetadataPanels';
import { DataPanel } from './DataPanel';
import { Connections } from './Connections';
import { Guides } from './Guides';
import { CatalogStart } from './CatalogStart';
import { publisherMetadata } from '../features/publisher-metadata';
import { PublisherMetadataNotice } from '../features/dataset-context';
import { parseViewerTheme, type ViewerTheme } from '../lib/theme';
import { ViewerBrand } from './ViewerBrand';
import { QueryLab } from './QueryLab';
import { SearchPanel } from './SearchPanel';
import { RetainedTaskPanels } from './RetainedTaskPanels';
import { DataMapExplorer, LayerPill } from './DataMapExplorer';
import { OntologyExplorer } from './OntologyExplorer';
import {
  buildDataMapGraph,
  datasetLayer,
  isLayerId,
  type LayerId,
} from '../lib/layers';
import { resolveCatalogSeries } from '../lib/dataset-series';
import {
  buildBrowseGroups,
  compareDiscoveryItems,
  discoveryItems,
  facetLabels,
  facetOptions,
  matchesFacets,
  type Facet,
  type FacetSelection,
} from '../lib/discovery';

const tabs = [
  'Overview',
  'Data',
  'Search',
  'Connections',
  'Query',
  'Evidence',
  'Activity',
  'Compare',
  'Guides',
] as const;
type Tab = (typeof tabs)[number];
type WorkspaceView = 'datasets' | 'datamap' | 'ontology';
const tabLabels: Record<Tab, string> = {
  Overview: 'Overview',
  Data: 'View data',
  Search: 'Text search',
  Connections: 'Related data',
  Query: 'Query lab',
  Evidence: 'Checks & sources',
  Activity: 'History',
  Compare: 'Compare versions',
  Guides: 'Guides',
};
type Route = {
  catalog: string;
  dataset: string;
  version: string;
  tab: Tab;
  digest: string;
  search: string;
  release: string;
  resource: string;
  recipe: string;
  guide: string;
  layer: LayerId | '';
  view: WorkspaceView;
};
function routeFromUrl(defaultView: WorkspaceView = 'datasets'): Route {
  const q = new URLSearchParams(window.location.search),
    tab = q.get('tab'),
    layerParam = q.get('layer'),
    viewParam = q.get('view');
  const cleanPath = window.location.pathname.replace(/\/+$/, '');
  const view: WorkspaceView =
    viewParam === 'datamap' || viewParam === 'ontology' || viewParam === 'datasets'
      ? viewParam
      : cleanPath === '/datamap'
        ? 'datamap'
        : cleanPath === '/ontology'
          ? 'ontology'
          : defaultView;
  return {
    catalog: q.get('catalog') || '',
    dataset: q.get('dataset') || '',
    version: q.get('version') || '',
    tab: tabs.includes(tab as Tab) ? (tab as Tab) : 'Overview',
    digest: q.get('snapshot') || '',
    search: q.get('q') || '',
    release: q.get('release') || '',
    resource: q.get('resource') || '',
    recipe: q.get('recipe') || '',
    guide: q.get('guide') || '',
    layer: isLayerId(layerParam) ? layerParam : '',
    view,
  };
}

function catalogPath(id: string) {
  return `/api/catalogs/${encodeURIComponent(id)}`;
}

export function UseInAI({ catalogId }: { catalogId: string }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'manual'>('idle');
  const link = new URL(`${catalogPath(catalogId)}?mode=ai`, window.location.origin).href;

  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('idle'), 2500);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copyCatalogLink() {
    try {
      await navigator.clipboard.writeText(link);
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  }

  return (
    <div className="catalog-ai">
      <button
        type="button"
        className="button primary"
        title="Copy the current catalog link (JSON) for an AI assistant"
        aria-live="polite"
        onClick={copyCatalogLink}
      >
        <svg
          aria-hidden="true"
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <rect x="5.5" y="5.5" width="9" height="9" rx="1.5" />
          <path d="M3 10.5A1.5 1.5 0 0 1 1.5 9V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3" />
        </svg>
        {status === 'copied' ? 'Link copied' : 'Use in AI'}
      </button>
      {status === 'manual' && (
        <label className="ai-link-fallback">
          Copy catalog link{' '}
          <input
            readOnly
            autoFocus
            value={link}
            onFocus={(event) => event.currentTarget.select()}
            onBlur={() => setStatus('idle')}
          />
        </label>
      )}
    </div>
  );
}

export default function Workspace({
  theme = parseViewerTheme(),
  defaultView = 'datasets',
}: {
  theme?: ViewerTheme;
  defaultView?: WorkspaceView;
}) {
  const [route, setRoute] = useState<Route>(() => routeFromUrl(defaultView));
  const [catalogs, setCatalogs] = useState<CatalogSummary[]>([]);
  const [loadedSnapshot, setSnapshot] = useState<CatalogSnapshot>();
  const currentSnapshot = loadedSnapshot?.id === route.catalog ? loadedSnapshot : undefined;
  const exactLinkMismatch = Boolean(currentSnapshot && route.digest && route.digest !== currentSnapshot.identity.catalogSha256);
  const snapshot = exactLinkMismatch ? undefined : currentSnapshot;
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [sourceFilter, setSourceFilter] = useState('');
  const [facets, setFacets] = useState<FacetSelection>({});
  const [announcement, setAnnouncement] = useState('');
  const [availability, setAvailability] = useState('all');
  const [limit, setLimit] = useState(40);
  const [unavailable, setUnavailable] = useState<{ id: string; reason: string }[]>([]);
  const [exportOpen, setExportOpen] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const titleRef = useRef<HTMLHeadingElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const shareRef = useRef<HTMLDivElement>(null);
  const shareButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!exportOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setExportOpen(false);
        shareButtonRef.current?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (shareRef.current && !shareRef.current.contains(event.target as Node)) {
        setExportOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [exportOpen]);
  function navigate(change: Partial<Route>, replace = false) {
    setRoute((old) => {
      const next = { ...old, ...change };
      const q = new URLSearchParams();
      const cleanPath = window.location.pathname.replace(/\/+$/, '');
      const viewParam =
        next.view === 'datamap'
          ? cleanPath === '/datamap'
            ? ''
            : 'datamap'
          : next.view === 'ontology'
            ? cleanPath === '/ontology'
              ? ''
              : 'ontology'
            : cleanPath === '/datamap' || cleanPath === '/ontology'
              ? 'datasets'
              : '';
      for (const [k, v] of Object.entries({
        catalog: next.catalog,
        dataset: next.dataset,
        version: next.version,
        tab: next.tab,
        snapshot: next.digest,
        q: next.search,
        release: next.release,
        resource: next.resource,
        recipe: next.recipe,
        guide: next.guide,
        layer: next.layer,
        view: viewParam,
      })) {
        if (v) q.set(k, v);
      }
      window.history[replace ? 'replaceState' : 'pushState']({}, '', `?${q}`);
      return next;
    });
  }
  useEffect(() => {
    const listener = () => {
      setRoute(routeFromUrl(defaultView));
      setExportOpen(false);
    };
    window.addEventListener('popstate', listener);
    return () => window.removeEventListener('popstate', listener);
  }, [defaultView]);
  useEffect(() => {
    const abort = new AbortController();
    request<{ catalogs: CatalogSummary[]; unavailable?: { id: string; reason: string }[] }>(
      '/api/catalogs',
      abort.signal,
    )
      .then((r) => {
        setCatalogs(r.catalogs);
        setUnavailable(r.unavailable ?? []);
        setCatalogError('');
        if (!route.catalog && r.catalogs[0]) navigate({ catalog: r.catalogs[0].id }, true);
      })
      .catch((e) => {
        if (!abort.signal.aborted) {
          setCatalogError(e.message);
          setLoading(false);
        }
      });
    return () => abort.abort();
  }, [retry]);
  useEffect(() => {
    if (!route.catalog) return;
    const abort = new AbortController();
    setLoading(true);
    setError('');
    setSnapshot(undefined);
    setExportOpen(false);
    setAvailability('all');
    setSourceFilter('');
    setFacets({});
    setLimit(40);
    request<CatalogSnapshot>(
      catalogPath(route.catalog),
      abort.signal,
      undefined,
      { 'X-DDK-Compact': '1' },
    )
      .then((s) => {
        if (abort.signal.aborted) return;
        if (route.digest && route.digest !== s.identity.catalogSha256)
          throw new Error(
            'This link refers to a different catalog copy. Opening the available copy may show different data.',
          );
        s.definitions =
          (
            s.catalog.extensions?.['urn:ddk:catalog:assembly'] as
              { datasetDefinitions?: CatalogSnapshot['definitions'] } | undefined
          )?.datasetDefinitions ?? {};
        setSnapshot(s);
        setCatalogs((previous) =>
          previous.map((entry) =>
            entry.id === s.id
              ? {
                  ...entry,
                  ...(entry.catalogId !== s.catalog.id ? { catalogId: s.catalog.id } : {}),
                  capabilities: { ...entry.capabilities, ...s.capabilities },
                }
              : entry,
          ),
        );
        if (!route.digest) navigate({ digest: s.identity.catalogSha256 }, true);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [route.catalog, route.digest, retry]);
  const discovery = useMemo(() => (snapshot ? discoveryItems(snapshot) : []), [snapshot]);
  const seriesIndex = useMemo(
    () => (snapshot ? resolveCatalogSeries(snapshot) : undefined),
    [snapshot],
  );
  const dataMapSummary = useMemo(
    () => (snapshot ? buildDataMapGraph(snapshot) : undefined),
    [snapshot],
  );
  const layerByDatasetId = useMemo(() => {
    const map = new Map<string, LayerId>();
    if (!snapshot) return map;
    for (const ds of snapshot.catalog.datasets) {
      map.set(ds.id, datasetLayer(snapshot, ds));
    }
    return map;
  }, [snapshot]);
  const defaultBrowseGroups = useMemo(
    () => (snapshot ? buildBrowseGroups(snapshot, discovery) : []),
    [snapshot, discovery],
  );
  const defaultDataset =
    defaultBrowseGroups[0]?.entries[0]?.head.dataset ?? snapshot?.catalog.datasets[0];
  const explicitDataset = route.dataset
    ? snapshot?.catalog.datasets.find((d) => d.id === route.dataset || d.alias === route.dataset)
    : undefined;
  const dataset = explicitDataset ?? (!route.dataset ? defaultDataset : undefined);
  const versions = snapshot && dataset ? versionsOf(snapshot, dataset) : [];
  const version =
    versions.find((v) => v.id === route.version) ||
    (!route.version && snapshot && dataset ? selectedVersion(snapshot, dataset) : undefined);
  const previewFallbackVersion =
    !route.version && !version && versions.length > 0 ? versions[0] : undefined;
  const effectiveVersion = version ?? previewFallbackVersion;
  const versionResources =
    snapshot?.catalog.representations.filter((item) => item.version === effectiveVersion?.id) ?? [];
  const queryResource = route.resource
    ? versionResources.find((item) => item.id === route.resource)?.id
    : versionResources.length === 1
      ? versionResources[0].id
      : undefined;
  const versionOptions = snapshot && dataset ? versionChoices(snapshot, dataset, versions) : [];
  const publisherVersion = snapshot && dataset ? selectedVersion(snapshot, dataset)?.id : undefined;
  const versionChoiceLabel = (id: string) =>
    `${versionOptions.find((item) => item.id === id)?.label ?? ''}${publisherVersion === id ? ' · Publisher selected' : ''}`;
  const boundRelease =
    route.release || (snapshot ? releaseFor(snapshot, effectiveVersion?.id)?.id : undefined);
  const invalidVersion = !!route.version && !version;
  const searchTabEnabled = Boolean(snapshot?.capabilities?.search) || route.tab === 'Search';
  const searchableCatalogs = useMemo(
    () =>
      catalogs
        .filter(
          (entry) =>
            entry.capabilities?.search === true ||
            (snapshot && entry.id === snapshot.id && snapshot.capabilities?.search === true),
        )
        .map((entry) => ({ id: entry.id, title: entry.title })),
    [catalogs, snapshot],
  );
  const visibleTabs = tabs.filter((t) => {
    if (t === 'Search' && !searchTabEnabled) return false;
    if (versions.length === 0 && ['Data', 'Query', 'Activity', 'Compare'].includes(t)) return false;
    return true;
  });
  const activeTab: Tab = visibleTabs.includes(route.tab) ? route.tab : 'Overview';
  const baseMatchingItems = useMemo(
    () =>
      discovery.filter((item) => {
        const recordState = item.access.state;
        return (
          item.searchRank(route.search) >= 0 &&
          (!sourceFilter || item.sourceIds.includes(sourceFilter)) &&
          (availability === 'all' ||
            (availability === 'available'
              ? recordState === 'available'
              : availability === 'unknown'
                ? recordState === 'unknown'
                : recordState !== 'available' && recordState !== 'unknown'))
        );
      }),
    [discovery, route.search, sourceFilter, availability],
  );
  const filteredItems = useMemo(
    () =>
      baseMatchingItems.filter(
        (item) => !route.layer || layerByDatasetId.get(item.dataset.id) === route.layer,
      ),
    [baseMatchingItems, route.layer, layerByDatasetId],
  );
  const datasets = useMemo(
    () =>
      filteredItems
        .filter((item) => matchesFacets(item, facets))
        .sort((a, b) => compareDiscoveryItems(a, b, route.search)),
    [filteredItems, facets, route.search],
  );
  const browseGroups = useMemo(
    () =>
      snapshot
        ? buildBrowseGroups(snapshot, datasets, {
            query: route.search,
            activeDatasetId: route.dataset ? explicitDataset?.id : undefined,
          })
        : [],
    [snapshot, datasets, route.search, route.dataset, explicitDataset?.id],
  );
  const totalBrowseEntries = useMemo(
    () => browseGroups.reduce((sum, group) => sum + group.entries.length, 0),
    [browseGroups],
  );
  const visibleBrowseGroups = useMemo(() => {
    let remaining = limit;
    return browseGroups
      .map((group) => {
        if (remaining <= 0) {
          return { ...group, entries: [], visibleDatasetCount: 0, isTruncated: false };
        }
        const entries = group.entries.slice(0, remaining);
        remaining -= entries.length;
        const visibleDatasetCount = entries.reduce(
          (sum, entry) => sum + (entry.series ? entry.series.editions.length : 1),
          0,
        );
        return {
          ...group,
          entries,
          visibleDatasetCount,
          isTruncated: entries.length < group.entries.length,
        };
      })
      .filter((group) => group.entries.length > 0);
  }, [browseGroups, limit]);
  const activeDatasetSeries = useMemo(() => {
    if (!seriesIndex || !dataset) return undefined;
    const resolved = seriesIndex.seriesFor(dataset);
    return resolved && resolved.members.length >= 2 ? resolved : undefined;
  }, [seriesIndex, dataset]);
  const metadata = snapshot ? publisherMetadata(snapshot) : undefined;
  const hasStart = !!metadata?.workflows.length;
  const isDataMapView = route.view === 'datamap';
  const isOntologyView = route.view === 'ontology';
  const showStart =
    !isDataMapView && !isOntologyView && hasStart && !route.dataset && route.tab === 'Overview';
  const hasSourceLinks = useMemo(() => discovery.some((item) => item.sourceIds.length > 0), [discovery]);
  const openStart = () =>
    navigate({
      dataset: '',
      version: '',
      resource: '',
      release: '',
      recipe: '',
      guide: '',
      layer: '',
      tab: 'Overview',
      view: 'datasets',
    });
  function openGuideLink(href: string) {
    window.history.pushState({}, '', href);
    setRoute(routeFromUrl(defaultView));
    setExportOpen(false);
  }
  const titleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of snapshot?.catalog.datasets ?? []) {
      const title = titleOf(item);
      counts.set(title, (counts.get(title) ?? 0) + 1);
    }
    return counts;
  }, [snapshot]);
  const { description, technicalDescription, coverageNote, summary } =
    snapshot && dataset ? datasetIntroduction(snapshot, dataset) : {};
  const exampleDataset =
    !!snapshot?.exampleData ||
    snapshot?.mode === 'fixture' ||
    (['Future reader fixture', 'Future reader example (fixture)'].includes(dataset?.title ?? '') &&
      dataset?.rowMeaning === 'One future fixture row');
  useEffect(() => {
    document.title =
      isOntologyView
        ? `Ontology · ${theme.brand.name}`
        : isDataMapView && snapshot
          ? `Data map · ${snapshot.title} · ${theme.brand.name}`
          : dataset && snapshot && !showStart
            ? `${titleOf(dataset)} · ${snapshot.title} · ${theme.brand.name}`
            : snapshot
              ? `${snapshot.title} · ${theme.brand.name}`
              : `${theme.brand.name} · ${theme.brand.tagline}`;
  }, [dataset, isDataMapView, isOntologyView, snapshot, showStart, theme.brand.name, theme.brand.tagline]);
  function chooseDataset(
    id: string,
    versionId?: string,
    releaseId?: string,
    targetTab: Tab = 'Overview',
  ) {
    navigate({
      dataset: id,
      version: versionId || '',
      release: releaseId || '',
      resource: '',
      recipe: '',
      layer: '',
      tab: targetTab,
      view: 'datasets',
    });
    setExportOpen(false);
    setTimeout(() => titleRef.current?.focus(), 0);
  }
  function choosePeerDataset(
    peerCatalogId: string,
    targetDataset: string,
    targetTab: Tab = 'Overview',
    digest = '',
  ) {
    navigate({
      catalog: peerCatalogId,
      dataset: targetDataset,
      version: '',
      digest,
      release: '',
      resource: '',
      recipe: '',
      guide: '',
      search: '',
      layer: '',
      tab: targetTab,
      view: 'datasets',
    });
    setExportOpen(false);
    setTimeout(() => titleRef.current?.focus(), 0);
  }
  function switchTab(tab: Tab) {
    navigate({ tab, view: 'datasets' });
    setExportOpen(false);
  }
  function clearDiscoveryFilters() {
    navigate({ search: '', layer: '' }, true);
    setAvailability('all');
    setSourceFilter('');
    setFacets({});
  }
  function datasetLink() {
    const link = new URL(window.location.href);
    if (snapshot) {
      link.searchParams.set('catalog', snapshot.id);
      link.searchParams.set('snapshot', snapshot.identity.catalogSha256);
    }
    if (dataset) link.searchParams.set('dataset', dataset.id);
    if (effectiveVersion) link.searchParams.set('version', effectiveVersion.id);
    else link.searchParams.delete('version');
    if (boundRelease) link.searchParams.set('release', boundRelease);
    else link.searchParams.delete('release');
    return link.href;
  }
  function exactReference() {
    if (!snapshot || !dataset) return;
    downloadJson('ddk-exact-reference.json', {
      format: 'ddk-viewer-reference/1',
      catalogId: snapshot.catalog.id,
      catalogIdentity: snapshot.identity,
      audience: snapshot.audience,
      datasetId: dataset.id,
      definition: dataset.definition,
      version: effectiveVersion ?? null,
      release: boundRelease ?? null,
      selection: snapshot.catalog.selections,
      qualification: {
        catalogDecision: snapshot.report.decision,
        versionChecks: snapshot.catalog.checks.filter((c) => c.subject === effectiveVersion?.id),
        nativeAcceptance: 'not established',
      },
      link: datasetLink(),
    });
    setAnnouncement('Dataset reference downloaded.');
  }
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(datasetLink());
      setAnnouncement(
        effectiveVersion ? 'Dataset and version link copied.' : 'Dataset link copied.',
      );
    } catch {
      setAnnouncement('Clipboard access is unavailable. Copy the address from your browser.');
    }
  }
  const activeFilterCount =
    (availability !== 'all' ? 1 : 0) +
    (sourceFilter ? 1 : 0) +
    (route.layer ? 1 : 0) +
    Object.values(facets).filter(Boolean).length;
  const hasAnyFilter = activeFilterCount > 0 || Boolean(route.search);
  const catalogOptions = catalogs.map((c) => (
    <option key={c.id} value={c.id}>
      {c.title}
    </option>
  ));
  const aiButton = snapshot && <UseInAI key={snapshot.id} catalogId={snapshot.id} />;
  const onCatalogChange = (catalogId: string) =>
    navigate({
      catalog: catalogId,
      dataset: '',
      version: '',
      digest: '',
      release: '',
      resource: '',
      recipe: '',
      guide: '',
      search: '',
      layer: '',
      tab: 'Overview',
    });
  return (
    <>
      <a className="skip-link" href="#workspace">
        {isOntologyView ? 'Skip to ontology' : isDataMapView ? 'Skip to data map' : 'Skip to dataset'}
      </a>
      <nav className="workbench-back" aria-label="Catalog">
        <a href="/">Back to the catalog</a>
      </nav>
      <div className={isDataMapView || isOntologyView ? 'app-layout is-datamap-view' : 'app-layout'}>
        {!isDataMapView && !isOntologyView && (
          <aside className="sidebar" aria-label="Dataset discovery">
            <div className="sidebar-heading">
              <ViewerBrand theme={theme} onHome={hasStart ? openStart : undefined} />
              {aiButton}
            </div>
            <div className="sidebar-top">
              <label className="eyebrow" htmlFor="catalog-choice">
                Catalog
              </label>
              <select
                id="catalog-choice"
                value={route.catalog}
                onChange={(e) => onCatalogChange(e.target.value)}
              >
                {catalogOptions}
              </select>
              <p className="catalog-description">
                {excerpt(snapshot?.description, 110) ||
                  'Explore datasets, inspect live records, and verify primary sources.'}
              </p>
              {snapshot && (
                <details className="sidebar-about">
                  <summary>About this catalog</summary>
                  <p>{snapshot.description}</p>
                  {snapshot.capabilities.description && <p>{snapshot.capabilities.description}</p>}
                </details>
              )}
              {snapshot &&
                (snapshot.mode === 'fixture' || snapshot.exampleData === 'authored') && (
                  <Badge status="unknown">
                    {snapshot.mode === 'fixture'
                      ? 'Example catalog · synthetic records'
                      : 'Example catalog'}
                  </Badge>
                )}
            </div>
            <div className="discovery-tools">
              <label className="sr-only" htmlFor="dataset-search">
                Search this catalog
              </label>
              <div className="search-wrap">
                <span aria-hidden="true">⌕</span>
                <input
                  id="dataset-search"
                  ref={searchRef}
                  type="search"
                  placeholder="Search datasets…"
                  aria-describedby="dataset-search-help"
                  value={route.search}
                  onChange={(e) => {
                    navigate({ search: e.target.value }, true);
                    setLimit(40);
                  }}
                />
              </div>
              <div className="sidebar-filters-row">
                <details className="sidebar-filters">
                  <summary>
                    Filters{activeFilterCount > 0 ? ` · ${activeFilterCount} active` : ''}
                  </summary>
                  <div className="sidebar-filters-body">
                    <label className="filter-label">
                      Can I view records here?
                      <select
                        value={availability}
                        onChange={(e) => {
                          setAvailability(e.target.value);
                          setLimit(40);
                        }}
                      >
                        <option value="all">All datasets</option>
                        <option value="available">Records connected here</option>
                        <option value="unavailable">Records not available here</option>
                        <option value="unknown">Record availability unknown</option>
                      </select>
                    </label>
                    {!!snapshot?.catalog.sources.length && hasSourceLinks && (
                      <label className="filter-label source-filter">
                        Source capture
                        <select
                          value={sourceFilter}
                          aria-describedby="source-capture-help"
                          onChange={(e) => {
                            setSourceFilter(e.target.value);
                            setLimit(40);
                          }}
                        >
                          <option value="">All source captures</option>
                          {snapshot.catalog.sources.map((s) => (
                            <option value={s.id} key={s.id}>
                              {s.scope || s.id} · {enumLabel(s.outcome)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {!!snapshot && (
                      <details className="discovery-facets">
                        <summary>More filters</summary>
                        <p className="muted">
                          Counts are datasets matching the other filters. Period, place and format
                          may describe any listed version or resource; they do not select one.
                        </p>
                        {(Object.keys(facetLabels) as Facet[]).map((facet) => (
                          <label key={facet} className="filter-label">
                            {facetLabels[facet]}
                            <select
                              value={facets[facet] || ''}
                              onChange={(event) => {
                                setFacets((old) => ({ ...old, [facet]: event.target.value }));
                                setLimit(40);
                              }}
                            >
                              <option value="">All</option>
                              {facetOptions(filteredItems, facets, facet).map((option) => (
                                <option key={option.value} value={option.value}>
                                  {option.label} ({option.count})
                                </option>
                              ))}
                            </select>
                          </label>
                        ))}
                        <button type="button" onClick={() => setFacets({})}>
                          Clear additional filters
                        </button>
                      </details>
                    )}
                    <details className="search-help">
                      <summary>Search scope</summary>
                      <p id="dataset-search-help" className="muted">
                        Search dataset titles, descriptions, supplied alternate names and
                        identifiers. Exact identifiers appear first.
                      </p>
                    </details>
                    {!!snapshot?.catalog.sources.length && (
                      <details className="source-capture-help">
                        <summary>About source captures</summary>
                        <p id="source-capture-help" className="muted">
                          A source capture is a recorded retrieval or observation of a source.
                          {!hasSourceLinks &&
                            ' This catalog does not supply dataset-to-capture mappings, so capture filtering is unavailable.'}
                        </p>
                      </details>
                    )}
                  </div>
                </details>
                {hasAnyFilter && (
                  <button
                    type="button"
                    className="sidebar-filters-reset"
                    onClick={clearDiscoveryFilters}
                  >
                    Reset
                  </button>
                )}
              </div>
              {!!metadata?.guides.length && (
                <div className="discovery-guides">
                  <p className="eyebrow">Guides</p>
                  {metadata.guides.map((guide) => (
                    <button
                      key={guide.id}
                      onClick={() => navigate({ tab: 'Guides', guide: guide.id, view: 'datasets' })}
                    >
                      {guide.question}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {unavailable.length > 0 && (
              <div className="source-errors">
                <details>
                  <summary>
                    {unavailable.length} catalog {unavailable.length === 1 ? 'source' : 'sources'}{' '}
                    unavailable
                  </summary>
                  {unavailable.map((c) => (
                    <p key={c.id}>
                      {c.id}: {c.reason}
                    </p>
                  ))}
                  <button onClick={() => setRetry((v) => v + 1)}>Retry sources</button>
                </details>
              </div>
            )}
            <div className="nav-label">
              <span>Datasets</span>
              <span aria-live="polite">{datasets.length}</span>
            </div>
            <nav className="dataset-nav" aria-label="Datasets">
              {(error || catalogError) && (
                <div className="nav-empty">
                  <p>Dataset list could not be loaded.</p>
                </div>
              )}
              {visibleBrowseGroups.map((group) => (
                <div
                  key={group.id}
                  className={
                    group.kind === 'flagship'
                      ? 'dataset-nav-group is-flagship'
                      : 'dataset-nav-group'
                  }
                  role="group"
                  aria-label={group.label}
                >
                  {group.kind !== 'search' && (
                    <div className="dataset-nav-group-header">
                      <span className="dataset-nav-group-title">{group.label}</span>
                      <span className="dataset-nav-group-count">
                        {group.isTruncated
                          ? `Showing ${group.visibleDatasetCount} of ${group.datasetCount}`
                          : group.datasetCount}
                      </span>
                    </div>
                  )}
                  {group.entries.map((entry) => {
                    const item = entry.head;
                    const d = item.dataset;
                    const intro = item.introduction;
                    const access = item.access.state;
                    const itemLayer = entry.layer;
                    const isActive = !showStart && d.id === dataset?.id;
                    const seriesEditions = entry.series?.editions ?? [];
                    const hasMultipleEditions = seriesEditions.length > 1;
                    const accessText =
                      access === 'available'
                        ? 'Live records'
                        : access === 'no_versions'
                          ? 'Schema only'
                          : access === 'unknown'
                            ? 'Availability unknown'
                            : 'Records unavailable';
                    const buttonEl = (
                      <button
                        key={d.id}
                        className={isActive ? 'dataset-nav-item active' : 'dataset-nav-item'}
                        aria-current={isActive ? 'page' : undefined}
                        onClick={() => chooseDataset(d.id)}
                      >
                        <span className="dataset-symbol" aria-hidden="true">
                          ▤
                        </span>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <span className="dataset-nav-title-row">
                            <strong>{titleOf(d)}</strong>
                            <LayerPill layer={itemLayer} compact />
                          </span>
                          <span className="dataset-result-summary">
                            {excerpt(intro?.purpose || intro?.rowMeaning, 95) ||
                              'Schema & field definitions'}
                          </span>
                          <span className="dataset-nav-meta">
                            <span
                              className={
                                access === 'available' ? 'access-dot is-live' : 'access-dot'
                              }
                              aria-hidden="true"
                            />
                            {accessText} ·{' '}
                            {(titleCounts.get(titleOf(d)) ?? 0) > 1
                              ? d.alias
                              : enumLabel(d.role || 'Dataset')}
                            {entry.series && (
                              <span className="dataset-series-badge">
                                Edition {String(entry.series.edition)}
                              </span>
                            )}
                          </span>
                        </span>
                        <span className="dataset-arrow" aria-hidden="true">
                          ›
                        </span>
                      </button>
                    );
                    if (!hasMultipleEditions) return buttonEl;
                    return (
                      <div key={entry.key} className="dataset-nav-series-card">
                        {buttonEl}
                        <div className="dataset-series-switcher">
                          <label className="dataset-series-label">
                            <span>
                              {entry.series?.title ? `${entry.series.title} · ` : ''}Editions (
                              {seriesEditions.length})
                            </span>
                            <select
                              className="dataset-series-select"
                              value={d.id}
                              onChange={(e) => chooseDataset(e.target.value)}
                            >
                              {seriesEditions.map((ed) => (
                                <option key={ed.item.dataset.id} value={ed.item.dataset.id}>
                                  {String(ed.edition)}
                                  {ed.isLatest ? ' (latest)' : ''}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
              {!datasets.length && !loading && !error && !catalogError && !!snapshot && (
                <div className="nav-empty">
                  <p>No datasets match these filters.</p>
                  <button onClick={clearDiscoveryFilters}>Clear filters</button>
                  {hasStart && <button onClick={openStart}>Try record lookups</button>}
                </div>
              )}
              {totalBrowseEntries > limit && (
                <button className="load-more" onClick={() => setLimit((n) => n + 40)}>
                  Show {Math.min(40, totalBrowseEntries - limit)} more{' '}
                  {totalBrowseEntries - limit === 1 ? 'dataset' : 'datasets'}
                </button>
              )}
            </nav>
            <footer className="sidebar-footer">
              <span className="mini-mark" aria-hidden="true">
                ◇
              </span>
              <div>
                <strong>{theme.brand.tagline}</strong>
                <span>References stay with each dataset and result.</span>
              </div>
            </footer>
          </aside>
        )}
        <main id="workspace" tabIndex={-1} className="workspace">
          <header className="workspace-topbar">
            {isOntologyView ? (
              <div className="topbar-datamap-left">
                <ViewerBrand theme={theme} onHome={hasStart ? openStart : undefined} compact />
                <div className="breadcrumb">
                  <span>Cross-stack semantic ontology</span>
                </div>
              </div>
            ) : isDataMapView ? (
              <div className="topbar-datamap-left">
                <ViewerBrand theme={theme} onHome={hasStart ? openStart : undefined} compact />
                <label className="sr-only" htmlFor="catalog-choice-datamap">
                  Catalog
                </label>
                <select
                  id="catalog-choice-datamap"
                  className="topbar-catalog-select"
                  value={route.catalog}
                  onChange={(e) => onCatalogChange(e.target.value)}
                >
                  {catalogOptions}
                </select>
                <div className="breadcrumb">
                  <span>Data map &amp; lineage</span>
                </div>
              </div>
            ) : (
              <div className="breadcrumb">
                <span>{snapshot?.title || theme.brand.name}</span>
                <span aria-hidden="true">/</span>
                <span>{showStart ? 'Ask a question' : 'Datasets'}</span>
              </div>
            )}
            <div className="topbar-actions">
              {snapshot && (
                <div className="workspace-mode-switch" role="group" aria-label="Workspace view">
                  {hasStart && (
                    <button aria-pressed={showStart} onClick={openStart}>
                      <span>Ask a question</span>
                    </button>
                  )}
                  <button
                    aria-pressed={!isDataMapView && !isOntologyView && !showStart}
                    onClick={() =>
                      navigate({
                        view: 'datasets',
                        layer: '',
                        ...(showStart && !route.dataset && defaultDataset
                          ? { dataset: defaultDataset.id }
                          : {}),
                      })
                    }
                  >
                    <span>Datasets</span>
                    <span className="workspace-mode-count">
                      {snapshot.catalog.datasets.length}
                    </span>
                  </button>
                  <button
                    aria-pressed={isDataMapView}
                    onClick={() => navigate({ view: 'datamap' })}
                  >
                    <span>Data map</span>
                    {dataMapSummary && dataMapSummary.edges.length > 0 && (
                      <span className="workspace-mode-count">
                        {dataMapSummary.edges.length} links
                      </span>
                    )}
                  </button>
                  <button
                    aria-pressed={isOntologyView}
                    onClick={() => navigate({ view: 'ontology' })}
                  >
                    <span>Ontology</span>
                  </button>
                </div>
              )}
              <span className="header-context">
                {snapshot?.audience === 'public' ? 'Public catalog' : 'Local preview'}
              </span>
              {aiButton}
            </div>
          </header>
          {snapshot && hasStart && !error && !exactLinkMismatch && (
            <div hidden={!showStart} inert={!showStart}>
              <CatalogStart
                key={JSON.stringify([snapshot.id, snapshot.identity])}
                snapshot={snapshot}
                active={showStart}
                search={route.search}
                onGuide={(guide) =>
                  navigate({
                    dataset: defaultDataset?.id ?? '',
                    version: '',
                    resource: '',
                    release: '',
                    tab: 'Guides',
                    guide,
                  })
                }
              />
            </div>
          )}
          {catalogError && (
            <Notice
              title="Catalog list unavailable"
              kind="error"
              action={<button onClick={() => setRetry((v) => v + 1)}>Retry</button>}
            >
              {catalogError}
            </Notice>
          )}
          {isOntologyView ? (
            <OntologyExplorer
              catalogs={catalogs}
              initialConcept={route.search}
              onNavigateCatalog={choosePeerDataset}
            />
          ) : loading ? (
            <div className="loading-state" role="status">
              <span className="loading-line" />
              Opening the catalog…
            </div>
          ) : error || exactLinkMismatch ? (
            <Notice
              title="Catalog could not be opened"
              kind="error"
              action={<button onClick={() => setRetry((v) => v + 1)}>Retry catalog</button>}
            >
              {error ||
                'This link refers to a different catalog copy. Opening the available copy may show different data.'}
              {route.digest && (
                <div>
                  <button
                    onClick={() => {
                      navigate({ digest: '', dataset: '', version: '' });
                      setRetry((v) => v + 1);
                    }}
                  >
                    Open the catalog available here
                  </button>
                </div>
              )}
            </Notice>
          ) : snapshot && isDataMapView ? (
            <DataMapExplorer
              key={snapshot.id}
              snapshot={snapshot}
              initialDatasetId={route.dataset ? dataset?.id : undefined}
              activeLayerFilter={route.layer}
              onSelectLayerFilter={(layer) => navigate({ layer }, true)}
              onFocusDataset={(id) =>
                id === route.dataset
                  ? undefined
                  : navigate({ dataset: id, version: '', release: '', resource: '' }, true)
              }
              onOpenDataset={(id, targetTab = 'Overview') =>
                id === dataset?.id
                  ? navigate({ tab: targetTab, layer: '', view: 'datasets' })
                  : chooseDataset(id, undefined, undefined, targetTab)
              }
            />
          ) : snapshot && dataset ? (
            <div hidden={showStart} inert={showStart}>
              {!datasets.some((item) => item.dataset.id === dataset.id) && (
                <Notice
                  title="The open dataset is outside these results"
                  action={<button onClick={clearDiscoveryFilters}>Clear search and filters</button>}
                >
                  Search and filters change the dataset list. The open dataset stays selected until
                  you choose another result.
                </Notice>
              )}
              <div className="dataset-heading">
                <div>
                  <div className="dataset-heading-eyebrow-row">
                    <LayerPill layer={layerByDatasetId.get(dataset.id) ?? 'source'} />
                    <p className="eyebrow" title={dataset.role}>
                      {enumLabel(dataset.role || 'Dataset')}
                    </p>
                  </div>
                  <h1 ref={titleRef} tabIndex={-1}>
                    {titleOf(dataset)}
                  </h1>
                  {summary && summary.trim() !== titleOf(dataset).trim() && (
                    <p className="dataset-subtitle">{summary}</p>
                  )}
                  {!!metadata?.datasets.get(dataset.id)?.alternateNames?.length && (
                    <p className="dataset-subtitle">
                      {metadata.datasets.get(dataset.id)!.alternateNames!.map((name, index) => (
                        <span key={index}>
                          {index > 0 ? ' · ' : ''}
                          {name.kind === 'former' ? 'Former name' : 'Also listed as'}: {name.name}
                        </span>
                      ))}
                    </p>
                  )}
                  {exampleDataset && (
                    <Badge status="unknown">
                      {snapshot.mode === 'fixture'
                        ? 'Example dataset · synthetic records'
                        : snapshot.exampleData === 'authored'
                          ? 'Example dataset · saved example records'
                          : 'Example dataset · not live archive data'}
                    </Badge>
                  )}
                  {coverageNote && (
                    <p className="dataset-subtitle coverage-note">
                      <strong>Coverage and important limits: </strong>
                      {coverageNote}
                    </p>
                  )}
                  {technicalDescription && (
                    <details>
                      <summary>Technical definition notes</summary>
                      <p className="dataset-subtitle">{description}</p>
                    </details>
                  )}
                  <details>
                    <summary>Dataset identifiers</summary>
                    <p>
                      Definition alias: <code>{dataset.alias}</code>
                    </p>
                    {dataset.title && dataset.title !== titleOf(dataset) && (
                      <p>
                        Supplied title: <code>{dataset.title}</code>
                      </p>
                    )}
                    <p>
                      Dataset identifier: <code>{dataset.id}</code>
                    </p>
                    <p>
                      Role: <code>{dataset.role ?? 'Not recorded'}</code>
                    </p>
                  </details>
                </div>
                <div className="dataset-heading-actions">
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => navigate({ view: 'datamap', dataset: dataset.id })}
                  >
                    View in Data map <span aria-hidden="true">↗</span>
                  </button>
                  <div className="share-control" ref={shareRef}>
                    <button
                      ref={shareButtonRef}
                      className="button secondary"
                      onClick={() => setExportOpen((v) => !v)}
                      aria-expanded={exportOpen}
                    >
                      Share & export <span aria-hidden="true">↗</span>
                    </button>
                    {exportOpen && (
                      <div className="share-panel">
                        <button onClick={copyLink}>
                          {effectiveVersion
                            ? 'Copy link to this dataset and version'
                            : 'Copy dataset link'}
                        </button>
                        <button onClick={exactReference}>Download dataset reference (JSON)</button>
                        <p>
                          Includes identifiers for the catalog
                          {effectiveVersion ? ' and selected version' : ' and dataset'}. It does not
                          contain data records. JSON is a structured data-file format.
                        </p>
                        <p>
                          The link identifies this dataset{effectiveVersion ? ' and version' : ''}.
                          To share row filters and returned records, download the page or query
                          result from its view.
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
              <PublisherMetadataNotice snapshot={snapshot} />
              <div className="context-bar">
                {activeDatasetSeries && (
                  <div className="version-context">
                    <label htmlFor="series-edition-choice">
                      {activeDatasetSeries.title
                        ? `${activeDatasetSeries.title} edition`
                        : 'Series edition'}
                      <select
                        id="series-edition-choice"
                        value={dataset.id}
                        onChange={(e) => chooseDataset(e.target.value, undefined, undefined, activeTab)}
                      >
                        {activeDatasetSeries.members.map((member) => (
                          <option key={member.dataset.id} value={member.dataset.id}>
                            {String(member.edition)}
                            {member.isLatest ? ' (latest)' : ''}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
                <div className="version-context">
                  {versions.length === 0 ? (
                    <div className="version-summary-row">
                      <Badge status="unknown">Schema &amp; lineage only</Badge>
                      <span className="muted">No data snapshots in this catalog</span>
                    </div>
                  ) : versions.length === 1 && effectiveVersion ? (
                    <div className="stack-label">
                      <span>Data version</span>
                      <span>{versionChoiceLabel(effectiveVersion.id)}</span>
                    </div>
                  ) : (
                    <label htmlFor="version-choice">
                      Data version
                      <select
                        id="version-choice"
                        value={effectiveVersion?.id || ''}
                        onChange={(e) =>
                          navigate({
                            version: e.target.value,
                            release: '',
                            resource: '',
                            recipe: '',
                          })
                        }
                      >
                        {!effectiveVersion && <option value="">Choose a data version</option>}
                        {versionOptions.map((choice) => (
                          <option value={choice.id} key={choice.id}>
                            {versionChoiceLabel(choice.id)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {previewFallbackVersion && (
                    <p className="version-preview-note">
                      Previewing snapshot (no publisher selection claimed)
                    </p>
                  )}
                  {!!versions.length && (
                    <details>
                      <summary>Data version identifiers</summary>
                      {versionOptions.some((choice) => / · Choice \d+$/.test(choice.label)) && (
                        <p>
                          Choice numbers distinguish entries in this list; they do not indicate age
                          or priority.
                        </p>
                      )}
                      {versionOptions.map((choice) => (
                        <p key={choice.id}>
                          {choice.label}
                          <br />
                          <code>{choice.id}</code>{' '}
                          <button
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(choice.id);
                                setAnnouncement('Version identifier copied.');
                              } catch {
                                setAnnouncement(
                                  'Clipboard access is unavailable. Select and copy the identifier shown here.',
                                );
                              }
                            }}
                          >
                            Copy version identifier
                          </button>
                        </p>
                      ))}
                      <Raw
                        label="Version and release references"
                        value={{
                          versions,
                          releases: snapshot.catalog.releases.filter((release) =>
                            release.members.some((id) => versions.some((item) => item.id === id)),
                          ),
                        }}
                      />
                    </details>
                  )}
                </div>
                <div className="snapshot-context">
                  <span>Catalog copy</span>
                  <code title={snapshot.identity.catalogSha256}>
                    {snapshot.identity.catalogSha256.slice(0, 12)}
                  </code>
                  <span className="audience">{snapshot.audience}</span>
                </div>
              </div>
              {invalidVersion && (
                <Notice title="The linked version is unavailable" kind="error">
                  This version is not listed in this catalog.{' '}
                  {versions.length
                    ? 'Choose a listed version.'
                    : 'No data versions are listed here.'}
                </Notice>
              )}
              <div className="tablist" role="tablist" aria-label="Dataset views">
                {visibleTabs.map((tab, i) => (
                  <button
                    id={`tab-${tab}`}
                    role="tab"
                    aria-selected={activeTab === tab}
                    aria-controls={`panel-${tab}`}
                    tabIndex={activeTab === tab ? 0 : -1}
                    key={tab}
                    onClick={() => switchTab(tab)}
                    onKeyDown={(e) => {
                      let n = i;
                      if (e.key === 'ArrowRight') n = (i + 1) % visibleTabs.length;
                      else if (e.key === 'ArrowLeft')
                        n = (i + visibleTabs.length - 1) % visibleTabs.length;
                      else if (e.key === 'Home') n = 0;
                      else if (e.key === 'End') n = visibleTabs.length - 1;
                      else return;
                      e.preventDefault();
                      document.getElementById(`tab-${visibleTabs[n]}`)?.focus();
                    }}
                  >
                    {tabLabels[tab]}
                    {tab === 'Data' && effectiveVersion && (
                      <span className="tab-indicator" aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
              <RetainedTaskPanels
                active={!showStart}
                key={JSON.stringify([snapshot.id, snapshot.identity])}
                taskKey={JSON.stringify([
                  dataset.id,
                  effectiveVersion?.id,
                  boundRelease,
                  route.resource,
                  route.recipe,
                  activeTab,
                ])}
                tab={activeTab}
                availableTabs={visibleTabs}
              >
                {activeTab === 'Overview' && (
                  <Overview
                    snapshot={snapshot}
                    dataset={dataset}
                    version={effectiveVersion}
                    onViewData={versions.length > 0 ? () => switchTab('Data') : undefined}
                  />
                )}
                {activeTab === 'Data' && (
                  <DataPanel
                    snapshot={snapshot}
                    dataset={dataset}
                    version={effectiveVersion}
                    releaseId={boundRelease}
                    initialRepresentationId={route.resource}
                    onShowMetadata={switchTab}
                  />
                )}
                {activeTab === 'Search' && (
                  <SearchPanel
                    snapshot={snapshot}
                    dataset={dataset}
                    searchableCatalogs={searchableCatalogs}
                    onSelectDataset={(targetId) => chooseDataset(targetId)}
                    onSelectCatalogDataset={(targetCatalogId, targetDatasetId) =>
                      choosePeerDataset(targetCatalogId, targetDatasetId)
                    }
                    onOpenData={versions.length > 0 ? () => switchTab('Data') : undefined}
                  />
                )}
                {activeTab === 'Connections' && (
                  <Connections
                    snapshot={snapshot}
                    dataset={dataset}
                    version={effectiveVersion}
                    releaseId={boundRelease}
                    onNavigate={chooseDataset}
                    catalogs={catalogs}
                    onNavigateCatalog={choosePeerDataset}
                    focusedRecipeId={route.recipe}
                  />
                )}
                {activeTab === 'Query' && (
                  <QueryLab
                    snapshot={snapshot}
                    initialBinding={
                      effectiveVersion
                        ? {
                            datasetId: dataset.id,
                            versionId: effectiveVersion.id,
                            representationId: queryResource ?? '',
                          }
                        : undefined
                    }
                  />
                )}
                {activeTab === 'Evidence' && (
                  <Evidence snapshot={snapshot} dataset={dataset} version={effectiveVersion} />
                )}
                {activeTab === 'Activity' && (
                  <Activity snapshot={snapshot} dataset={dataset} version={effectiveVersion} />
                )}
                {activeTab === 'Compare' && (
                  <Compare snapshot={snapshot} dataset={dataset} version={effectiveVersion} />
                )}
                {activeTab === 'Guides' && (
                  <Guides snapshot={snapshot} guideId={route.guide} onNavigate={openGuideLink} />
                )}
              </RetainedTaskPanels>
              <footer className="workspace-footer">
                <span>
                  {snapshot.mode === 'fixture'
                    ? 'Synthetic examples · no production data'
                    : 'Field definitions and recorded source evidence'}
                </span>
                <details>
                  <summary>Catalog copy identifiers</summary>
                  <Raw
                    value={{
                      identity: snapshot.identity,
                      project: snapshot.catalog.project,
                      tools: snapshot.lock.tools,
                    }}
                    label="Exact catalog and tool identities"
                  />
                </details>
              </footer>
            </div>
          ) : snapshot ? (
            <div className="empty-workspace-state">
              <h1>{route.dataset ? 'Dataset unavailable' : 'No datasets in this catalog'}</h1>
              <Notice title="Dataset unavailable">
                {route.dataset
                  ? 'The dataset in this link is not disclosed by this catalog. Choose a dataset from the list.'
                  : 'This catalog contains no datasets.'}
              </Notice>
            </div>
          ) : null}
        </main>
      </div>
      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>
    </>
  );
}
