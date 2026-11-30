import type { APIRoute } from 'astro';
import { commandHref } from '../../command-reference/routing.ts';
import { getToolingCatalog } from '../../command-reference/tooling.ts';

export const prerender = true;

export const GET: APIRoute = async () => {
  const { commands } = await getToolingCatalog();
  const rows = commands.map((command) => ({ title: command.command, url: commandHref(command) }));
  return new Response(JSON.stringify(rows), { headers: { 'Content-Type': 'application/json' } });
};
