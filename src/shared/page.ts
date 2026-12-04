/** Paged result used by list endpoints. `page` is 1-based; `total` counts all matches, not just this page. */
export type Page<T> = {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
};

export type PageParams = {
  q: string | null;
  page: number;
  pageSize: number;
};
