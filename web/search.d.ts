export interface SearchTerms {
  include: string[];
  exclude: string[];
}

export function escapeHtml(value: unknown): string;
export function parseSearchTerms(raw: unknown): SearchTerms;
export function hasTerms(terms: SearchTerms | null | undefined): boolean;
export function matchesTerms(text: unknown, terms: SearchTerms): boolean;
export function itemSearchText(item: unknown): string;
export function itemMatches(item: unknown, terms: SearchTerms): boolean;
export function filterItems<T extends { id?: string }>(
  items: T[],
  terms: SearchTerms,
  matchIds?: Set<string> | string[] | null,
): T[];
export function highlightHtml(value: unknown, includeTerms: string[]): string;
export function matchSnippet(item: unknown, terms: SearchTerms, maxChars?: number): string;
