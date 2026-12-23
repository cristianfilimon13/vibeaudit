"use client";

import { useCallback, useEffect, useState, useRef } from "react";

interface UseApiListOptions {
  params?: Record<string, string>;
  debounceMs?: number;
}

interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

function requestKeyOf(endpoint: string, params?: Record<string, string>): string {
  return JSON.stringify([endpoint, params ?? null]);
}

export function useApiList<T>(
  endpoint: string,
  options?: UseApiListOptions
) {
  const [data, setData] = useState<T[]>([]);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 0,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The data and the error belong to the params of the last settled request.
  // Until a request for the current params settles, the list is loading: also
  // in the debounce window, before that request starts.
  const [settledKey, setSettledKey] = useState<string | null>(null);
  // Only the newest request may write state. A new request (new params or
  // refresh) aborts the one in flight, and the id check drops a response that
  // lands after a newer request started.
  const requestIdRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const params = options?.params;
  const debounceMs = options?.debounceMs;

  // The request. It writes state only in promise callbacks: the effect calls
  // it, and the react-hooks lint counts a setState after an `await` in a
  // function an effect calls as synchronous. On a new key the effect does not
  // reset `loading` and `error`: `pending` covers them until the reply settles.
  const load = useCallback(() => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const requestId = ++requestIdRef.current;
    const requestKey = requestKeyOf(endpoint, params);
    const isCurrent = () =>
      requestId === requestIdRef.current && !controller.signal.aborted;

    const url = new URL(endpoint, window.location.origin);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value) url.searchParams.set(key, value);
      }
    }

    return fetch(url.toString(), { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Failed to fetch: ${res.status}`);
        }
        return (await res.json()) as PaginatedResponse<T>;
      })
      .then(
        (json) => {
          if (!isCurrent()) return;
          setData(json.data);
          setPagination(json.pagination);
          setError(null);
          setSettledKey(requestKey);
          setLoading(false);
        },
        (err: unknown) => {
          // A cancelled request (superseded or unmounted) is not a failure: the
          // newer request owns the state, or nobody reads it any more.
          if (controller.signal.aborted) return;
          if (requestId !== requestIdRef.current) return;
          setError(err instanceof Error ? err.message : "Unknown error");
          setSettledKey(requestKey);
          setLoading(false);
        },
      );
  }, [endpoint, params]);

  // A refresh keeps the params, so `pending` stays false: it sets its own
  // loading state and clears the old error.
  const refresh = useCallback(() => {
    setLoading(true);
    setError(null);
    return load();
  }, [load]);

  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    if (debounceMs) {
      timeout = setTimeout(load, debounceMs);
    } else {
      void load();
    }
    return () => {
      if (timeout) clearTimeout(timeout);
      controllerRef.current?.abort();
    };
  }, [load, debounceMs]);

  const pending = settledKey !== requestKeyOf(endpoint, params);

  return {
    data,
    pagination,
    loading: loading || pending,
    // The error of the last settled request, hidden while a newer key waits.
    error: pending ? null : error,
    refresh,
  };
}
