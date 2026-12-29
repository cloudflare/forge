import type { Pagination } from './transport.js';

/**
 * Returns the value at `path`, a list of property names, in `value`. It is
 * undefined when a property on the way is missing, or isn't an object.
 */
function at(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    current = (current as { readonly [key: string]: unknown })[key];
  }
  return current;
}

/**
 * Returns the array at `path` in `value`, or undefined when it isn't one.
 */
function list(value: unknown, path: readonly string[]): readonly unknown[] | undefined {
  const items = at(value, path);
  return Array.isArray(items) ? items : undefined;
}

/**
 * Pages with a cursor. The request field `param` takes the value at `next`
 * in each response, until that value is absent, null, or empty.
 */
export function cursor(param: string, items: readonly string[], next: readonly string[]): Pagination {
  return {
    param,
    items: (response) => list(response, items),
    next: (response) => at(response, next),
    more: (response) => {
      const value = at(response, next);
      return value !== undefined && value !== null && value !== '';
    },
  };
}

/**
 * How an offset pages.
 */
export interface OffsetOptions {
  /**
   * Whether the offset counts items, so that it moves by the number of
   * items on a page and starts at 0. Otherwise it numbers pages, moves by
   * one and starts at 1.
   */
  counts?: boolean;
  /**
   * The path of a boolean in each response that says whether there is a
   * next page. Without it, paging stops at the first page with no items.
   */
  more?: readonly string[];
}

/**
 * Pages with an offset in the request field `param`. A request that leaves
 * the offset out gets the first page.
 */
export function offset(param: string, items: readonly string[], options: OffsetOptions = {}): Pagination {
  const first = options.counts ? 0 : 1;
  return {
    param,
    items: (response) => list(response, items),
    next: (response, current) => {
      const from = typeof current === 'number' ? current : first;
      return from + (options.counts ? (list(response, items)?.length ?? 0) : 1);
    },
    more: (response) => (options.more ? at(response, options.more) === true : (list(response, items)?.length ?? 0) > 0),
  };
}
