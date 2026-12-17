'use client';

import { useSyncExternalStore } from 'react';
import { isTauri } from '@tauri-apps/api/core';

const subscribe = () => () => {};
function lastSession() {
  if (!isTauri()) return null;
  try { return localStorage.getItem('bbpc-last-studio'); } catch { return null; }
}

export function ResumeSession() {
  const id = useSyncExternalStore(subscribe, lastSession, () => null);
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return null;
  return <a className="block pt-4 text-sm underline" href={'/sessions/' + id}>Reopen last studio session</a>;
}
