'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export const DEFAULT_TABLE_PAGE_SIZE = 15;
export const STANDARD_TABLE_PAGE_SIZE_OPTIONS: readonly number[] = [
  10, 20, 50, 100,
];
export const DEFAULT_TABLE_PAGE_SIZE_OPTIONS: readonly number[] = [
  10, 15, 20, 50, 100,
];
export const COMPACT_PAGE_SIZE_OPTIONS: readonly number[] = [5, 10, 20, 50];

export interface UsePaginationOptions {
  /** Initial items per page (default: 15) */
  defaultPageSize?: number;
  /** Custom page-size choices shown in PaginationBar */
  pageSizeOptions?: readonly number[];
  /**
   * Any filter/search/tab dependencies. Whenever any element changes
   * (compared with Object.is), the current page automatically resets to 1.
   */
  resetDeps?: readonly unknown[];
}

export interface UsePaginationResult<T> {
  /** Current 1-based page number, always clamped within [1, totalPages] */
  page: number;
  /** Current items per page */
  pageSize: number;
  /** Total item count across all pages */
  totalItems: number;
  /** Total page count (always >= 1) */
  totalPages: number;
  /** 0-based start index of the current slice */
  startIndex: number;
  /** 0-based exclusive end index of the current slice */
  endIndex: number;
  /** Sliced items for the current page */
  paginatedItems: T[];
  /** Sorted, deduplicated page-size options including defaultPageSize */
  pageSizeOptions: readonly number[];
  /** Jump to a 1-based page (clamped within [1, totalPages]) */
  setPage: (nextPage: number) => void;
  /** Update page size and reset to page 1 */
  setPageSize: (nextSize: number) => void;
  /** Reset back to page 1 */
  resetPage: () => void;
}

export function usePagination<T>(
  items: readonly T[],
  options: UsePaginationOptions = {},
): UsePaginationResult<T> {
  const {
    defaultPageSize = DEFAULT_TABLE_PAGE_SIZE,
    pageSizeOptions: customOptions,
    resetDeps,
  } = options;

  const normalizedDefaultSize = Math.max(1, Math.floor(defaultPageSize));
  const [pageState, setPageState] = useState(1);
  const [pageSizeState, setPageSizeState] = useState(normalizedDefaultSize);

  const pageSizeOptions = useMemo<readonly number[]>(() => {
    const base =
      customOptions && customOptions.length > 0
        ? customOptions
        : normalizedDefaultSize < 10
          ? COMPACT_PAGE_SIZE_OPTIONS
          : normalizedDefaultSize === 15
            ? DEFAULT_TABLE_PAGE_SIZE_OPTIONS
            : STANDARD_TABLE_PAGE_SIZE_OPTIONS;
    const merged = new Set<number>(base.filter((n) => Number.isFinite(n) && n > 0));
    merged.add(normalizedDefaultSize);
    merged.add(pageSizeState);
    return Array.from(merged).sort((a, b) => a - b);
  }, [customOptions, normalizedDefaultSize, pageSizeState]);

  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSizeState));
  const page = Math.min(Math.max(1, pageState), totalPages);

  // Keep internal state clamped when totalItems shrinks
  useEffect(() => {
    if (pageState > totalPages) {
      setPageState(totalPages);
    } else if (pageState < 1) {
      setPageState(1);
    }
  }, [pageState, totalPages]);

  // Reset to page 1 whenever any resetDeps element changes
  const prevResetDepsRef = useRef<readonly unknown[] | undefined>(resetDeps);
  useEffect(() => {
    if (!resetDeps) {
      prevResetDepsRef.current = undefined;
      return;
    }
    const prev = prevResetDepsRef.current;
    const changed =
      !prev ||
      prev.length !== resetDeps.length ||
      resetDeps.some((dep, idx) => !Object.is(dep, prev[idx]));
    if (changed) {
      prevResetDepsRef.current = resetDeps;
      setPageState(1);
    }
  }, [resetDeps]);

  const startIndex = (page - 1) * pageSizeState;
  const endIndex = Math.min(totalItems, startIndex + pageSizeState);

  const paginatedItems = useMemo<T[]>(
    () => items.slice(startIndex, endIndex),
    [items, startIndex, endIndex],
  );

  const setPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.min(Math.max(1, Math.floor(nextPage)), totalPages);
      setPageState(clamped);
    },
    [totalPages],
  );

  const setPageSize = useCallback((nextSize: number) => {
    const normalized = Math.max(1, Math.floor(nextSize));
    setPageSizeState(normalized);
    setPageState(1);
  }, []);

  const resetPage = useCallback(() => {
    setPageState(1);
  }, []);

  return {
    page,
    pageSize: pageSizeState,
    totalItems,
    totalPages,
    startIndex,
    endIndex,
    paginatedItems,
    pageSizeOptions,
    setPage,
    setPageSize,
    resetPage,
  };
}
