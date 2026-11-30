import { stripBase } from '@cloudflare/nimbus-docs/runtime';
import type { SidebarItem } from '@cloudflare/nimbus-docs/types';
import { commandProducts } from './command-reference/products.ts';
import {
  type CommandProductRoute,
  commandHref,
  commandTitle,
  TOOLING_DIRECTORY_HREF,
} from './command-reference/routing.ts';
import type { CommandMetadata } from './command-reference/schema.ts';
import { getToolingCatalog } from './command-reference/tooling.ts';

type Item = { label: string; link: string } | { label: string; items: Item[]; collapsed: boolean };

interface Node {
  name: string;
  command?: CommandMetadata;
  children: Map<string, Node>;
}

function tree(commands: readonly CommandMetadata[]): Map<string, Node> {
  const roots = new Map<string, Node>();
  for (const command of commands) {
    let siblings = roots;
    command.fullPath.forEach((name, index) => {
      let node = siblings.get(name);
      if (!node) {
        node = { name, children: new Map() };
        siblings.set(name, node);
      }
      if (index === command.fullPath.length - 1) node.command = command;
      siblings = node.children;
    });
  }
  return roots;
}

function render(node: Node): Item {
  const children = [...node.children.values()].map(render);
  if (node.command && children.length === 0) {
    return { label: commandTitle(node.command), link: commandHref(node.command) };
  }
  return {
    label: commandTitle(node),
    collapsed: true,
    items: [...(node.command ? [{ label: 'Overview', link: commandHref(node.command) }] : []), ...children],
  };
}

interface CommandGroups {
  global: Item[];
  products: Map<CommandProductRoute & { title: string }, Item[]>;
}

function commandGroups(commands: readonly CommandMetadata[]): CommandGroups {
  const byId = new Map(commandProducts.map((product) => [product.id, product]));
  const global: Item[] = [{ label: 'Overview', link: TOOLING_DIRECTORY_HREF }];
  const products = new Map<CommandProductRoute & { title: string }, Item[]>();
  for (const root of tree(commands).values()) {
    const product = byId.get(root.name);
    if (!product) {
      global.push(render(root));
      continue;
    }
    const item = render(root);
    products.set(product, 'items' in item ? item.items : [item]);
  }
  return { global, products };
}

function toSidebarItem(item: Item, current: string, order: number): SidebarItem {
  if ('link' in item) {
    return { type: 'link', label: item.label, href: item.link, isCurrent: item.link === current, order };
  }
  return {
    type: 'group',
    label: item.label,
    collapsed: item.collapsed,
    children: item.items.map((child, index) => toSidebarItem(child, current, index)),
    order,
  };
}

export interface ToolingSidebar {
  global: SidebarItem[];
  products: Map<string, SidebarItem[]>;
}

let groups: CommandGroups | undefined;

export async function getToolingSidebar(url: URL): Promise<ToolingSidebar> {
  groups ??= commandGroups((await getToolingCatalog()).commands);
  const { global, products } = groups;
  const path = stripBase(url.pathname, import.meta.env.BASE_URL);
  const current = path.endsWith('/') ? path : `${path}/`;
  const toItems = (items: Item[]) => items.map((item, order) => toSidebarItem(item, current, order));
  return {
    global: toItems(global),
    products: new Map([...products].map(([product, items]) => [`/${product.slug}/`, toItems(items)])),
  };
}
