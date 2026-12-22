import type { APIRoute } from 'astro';
import { catalogFile, catalogs } from '../data/catalogs';

export const getStaticPaths = () => catalogs.map((catalog) => ({ params: { slug: catalog.prefix } }));
export const GET: APIRoute = ({ params }) => new Response(JSON.stringify(catalogFile(params.slug ?? '')));
