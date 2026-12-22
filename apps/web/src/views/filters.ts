// Saved filters in the sidebar and on their pages: their order (favourites first), the input
// that saves a change to one, how many open tasks each matches, and the clock `runFilter` needs.

import {
  type Filter,
  type FilterData,
  type FilterInput,
  type FilterOptions,
  parseFilter,
  runFilter,
  type SavedFilter,
  type ViewOptions,
} from "@taskies/wasm";
import { localTime, utcOffset } from "@web/views/dates";

/** Favourites first, then the rest, each in their own order. */
export function orderedFilters(filters: SavedFilter[]): SavedFilter[] {
  return [...filters].sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.order - b.order);
}

/** The input that saves `filter` with `patch` applied (every field replaces the old one). */
export function filterInput(filter: SavedFilter, patch: Partial<FilterInput> = {}): FilterInput {
  return {
    name: filter.name,
    query: filter.query,
    color: filter.color,
    favorite: filter.favorite,
    order: filter.order,
    options: filter.options,
    ...patch,
  };
}

/** The clock and display options `runFilter` takes, for the local date `today`. */
export function runOptions(
  today: string,
  options?: Pick<ViewOptions, "sort" | "group">,
  clock: Date = new Date()
): FilterOptions {
  return {
    today,
    now: localTime(clock),
    offsetMinutes: utcOffset(clock),
    sort: options?.sort ?? [],
    group: options?.group ?? "none",
    instant: clock.getTime(),
  };
}

/** The filters of a query, or `null` when it does not parse. */
export function tryParse(query: string): Filter[] | null {
  try {
    return parseFilter(query);
  } catch {
    return null;
  }
}

/** How many different tasks the query's lists hold together; 0 for a query that does not parse. */
export function filterCount(query: string, data: FilterData, options: FilterOptions): number {
  const filters = tryParse(query);
  if (!filters) return 0;
  const ids = new Set(
    runFilter(filters, data, { ...options, sort: [], group: "none" }).flatMap((groups) =>
      groups.flatMap((group) => group.ids)
    )
  );
  return ids.size;
}

/** `filterCount` of several saved filters, by id. */
export function filterCounts(
  filters: SavedFilter[],
  data: FilterData,
  today: string
): Map<string, number> {
  const options = runOptions(today);
  return new Map(filters.map((filter) => [filter.id, filterCount(filter.query, data, options)]));
}
