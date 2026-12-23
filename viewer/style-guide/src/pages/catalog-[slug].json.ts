import type { APIRoute } from 'astro';
import { catalogFile, catalogs } from '../data/catalogs';
import { liveFiles } from '../data/live';

export const getStaticPaths = () => [...catalogs.map((catalog) => catalog.prefix), ...liveFiles.map((item) => item.slug)].map((slug) => ({ params: { slug } }));
export const GET: APIRoute = ({ params }) => new Response(JSON.stringify(catalogFile(params.slug ?? '')));
