import type { APIRoute } from 'astro';
import { votes } from '../data/votes';

export const GET: APIRoute = () =>
  new Response(
    JSON.stringify(
      votes.map((vote) => ({
        text: vote.what,
        says: `${vote.kind}, ${vote.date}. ${vote.yes} to ${vote.no}, ${vote.result.toLowerCase()}`,
        href: `follow.html?vote=${vote.n}`,
      })),
    ),
  );
