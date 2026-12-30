import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ApiError, getWhenReady } from './api.js';

/** Load data for a screen. While a new path loads, the previous data stays visible. A null path loads nothing. */
export function useLoad(path) {
  const [state, setState] = useState({ data: null, error: null, loading: true, starting: false });
  const latest = useRef(0);

  const reload = useCallback(async () => {
    if (path === null) return;
    latest.current += 1;
    const request = latest.current;
    setState((previous) => ({ ...previous, loading: true }));
    try {
      const data = await getWhenReady(path, () => {
        if (request === latest.current) setState((previous) => ({ ...previous, starting: true }));
      });
      if (request === latest.current) setState({ data, error: null, loading: false, starting: false });
    } catch (error) {
      if (request === latest.current) setState({ data: null, error, loading: false, starting: false });
    }
  }, [path]);

  useEffect(() => {
    reload();
  }, [reload]);

  return { ...state, reload };
}

/** Run a save or delete. Tracks whether it is busy and keeps the error for the form to show. */
export function useAction(action) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const run = async (...args) => {
    setBusy(true);
    setError(null);
    try {
      return await action(...args);
    } catch (failure) {
      setError(failure);
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  /** Drop the messages of fields the user has just changed. The others stay until they are fixed too. */
  const clearErrors = (names) =>
    setError((previous) => {
      if (!previous || !names.some((name) => name in previous.fields)) return previous;
      const fields = Object.fromEntries(Object.entries(previous.fields).filter(([name]) => !names.includes(name)));
      const messages = Object.values(fields);
      if (messages.length === 0) return null;
      const message = messages.length === 1 ? messages[0] : `${messages.length} fields need attention.`;
      return new ApiError(previous.status, message, fields);
    });

  return { run, busy, error, clearErrors, reset: () => setError(null) };
}

const LOCK_SECONDS = 600;
const LOCKS_KEY = 'gst-login-locks';

function readLocks() {
  try {
    return JSON.parse(sessionStorage.getItem(LOCKS_KEY)) ?? {};
  } catch {
    return {};
  }
}

function writeLocks(locks) {
  try {
    sessionStorage.setItem(LOCKS_KEY, JSON.stringify(locks));
  } catch {
    // Without storage the countdown is lost on reload, but the server still keeps the lock.
  }
}

/**
 * Follows the lock that the server sets after too many wrong passwords. It belongs to one
 * login: typing another username hides it. The server decides; this only shows its answer.
 * Passwords and recovery codes (`kind`) have separate locks. Wrap the request in `watch`. `ended` is true from the end of a lock until the next try.
 */
export function useLock(kind, login) {
  const key = `${kind}:${login.trim().toLowerCase()}`;
  const [locks, setLocks] = useState(readLocks);
  const [now, setNow] = useState(Date.now);
  const lock = locks[key];
  const secondsLeft = lock ? Math.max(0, Math.ceil((lock.until - now) / 1000)) : 0;
  const isLocked = secondsLeft > 0;

  useEffect(() => {
    if (!isLocked) return undefined;
    // The time is read from the clock at each step, so it stays right after the computer sleeps.
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [isLocked]);

  const store = (next) => {
    writeLocks(next);
    setLocks(next);
    setNow(Date.now());
  };

  const watch = async (request) => {
    const { [key]: _old, ...others } = locks;
    if (lock) store(others);
    try {
      return await request();
    } catch (error) {
      if (error.retryAfterSeconds > 0) {
        store({ ...others, [key]: { until: Date.now() + error.retryAfterSeconds * 1000, length: Math.max(LOCK_SECONDS, error.retryAfterSeconds) } });
      }
      throw error;
    }
  };

  return { secondsLeft, length: lock?.length ?? LOCK_SECONDS, ended: Boolean(lock) && !isLocked, watch };
}

/** Filters kept in the page address, so Back and bookmarks work. Changing a filter returns to page 1. */
export function useFilters(names) {
  const [params, setParams] = useSearchParams();
  const filters = Object.fromEntries([...names, 'page'].map((name) => [name, params.get(name) ?? '']));

  const setFilter = (name, value) => {
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value) next.set(name, value);
        else next.delete(name);
        if (name !== 'page') next.delete('page');
        return next;
      },
      { replace: name === 'q' },
    );
  };
  const clear = () => setParams({});
  const active = names.some((name) => filters[name]);
  return { filters, setFilter, clear, active };
}

/** Names the page, for the browser tab and for screen readers. */
export function useTitle(title) {
  useEffect(() => {
    document.title = `${title} | GST Invoicing`;
  }, [title]);
}
