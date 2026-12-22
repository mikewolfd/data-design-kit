import { catalogRouteMetadata } from '../../../server/catalog-routes';
import type { APIRoute } from 'astro';
import { resolveRequestContainer } from '../../../server/container';
import { json, withApi } from '../../../server/http';

const ASSEMBLY_EXT = 'urn:ddk:catalog:assembly';

export const GET: APIRoute = ({ params, url, request, locals }) =>
  withApi(async () => {
    const { catalogService } = await resolveRequestContainer(locals);
    const loaded = await catalogService.snapshot(params.id ?? '');
    const { definitions: _derivedDefinitions, ...snapshot } = loaded;
    const metadata = { ...snapshot, ...catalogRouteMetadata(loaded) };
    const isAi =
      url?.searchParams?.get('mode') === 'ai' ||
      url?.searchParams?.get('compact') === '1';
    const isHeaderCompact = request?.headers?.get('x-ddk-compact') === '1';
    if (!isAi && !isHeaderCompact) {
      return json(metadata);
    }

    const include = new Set(
      (url?.searchParams?.get('include') ?? '')
        .split(',')
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    );
    const has = (name: string) => include.has('all') || include.has(name);

    const baseReport = snapshot.report;
    const hasReportMetadata = baseReport.metadata !== undefined;
    const omitReportMetadata = isAi && !has('metadata') && hasReportMetadata;
    const { metadata: _reportMetadata, ...reportWithoutMetadata } = baseReport as Record<string, unknown>;
    const reportBase = omitReportMetadata ? reportWithoutMetadata : baseReport;
    const omitChecks = !has('checks');
    const report = omitChecks
      ? {
          ...reportBase,
          checks: [],
          checksDeferred: true,
          checkCount: baseReport.checks.length,
        }
      : reportBase;

    if (!isAi) {
      // X-DDK-Compact: 1 keeps assembly and lock intact for the browser Workspace UI.
      return json({ ...metadata, report });
    }

    const { lock, catalog, ...rest } = metadata;
    const extensions = catalog.extensions;
    const omitAssembly = !has('assembly') && Boolean(extensions && ASSEMBLY_EXT in extensions);
    const slimCatalog = omitAssembly
      ? (() => {
          const { [ASSEMBLY_EXT]: _assembly, ...otherExtensions } = extensions!;
          return {
            ...catalog,
            extensions: otherExtensions,
          };
        })()
      : catalog;
    const omitLock = !has('lock');

    const omitted: string[] = [];
    if (omitAssembly) omitted.push(`catalog.extensions.${ASSEMBLY_EXT}`);
    if (omitLock) omitted.push('lock');
    if (omitChecks) omitted.push('report.checks');
    if (omitReportMetadata) omitted.push('report.metadata');

    return json({
      ...rest,
      ...(omitLock ? {} : { lock }),
      catalog: slimCatalog,
      report,
      responseMode: 'ai',
      ...(omitted.length > 0
        ? { omitted, fullCatalogUrl: `/api/catalogs/${encodeURIComponent(snapshot.id)}` }
        : {}),
    });
  });
