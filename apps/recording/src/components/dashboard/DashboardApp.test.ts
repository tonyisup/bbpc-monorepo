import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { createInitialState, sessionStateToManifest } from '@/lib/session-state';
import type { SessionRole, SessionStatus } from '@/lib/sessions/types';
import { DashboardApp } from './DashboardApp';

let participantRole: SessionRole;
let sessionStatus: SessionStatus;
vi.mock('../SessionProvider', () => ({
  SessionProvider: ({ children }: { children: ReactNode }) => children,
  useSession: () => ({
    participantRole, sessionStatus,
    toManifest: () => sessionStateToManifest(createInitialState('Test', 'today', 'Host'), 'session'),
  }),
}));
vi.mock('../PresenceProvider', () => ({ PresenceProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('../DashboardHeader', () => ({ DashboardHeader: () => null }));
vi.mock('../SounderBoard', () => ({ SounderBoard: () => null }));
vi.mock('../FavoritesSidebar', () => ({ FavoritesSidebar: () => null }));

it.each(['active', 'ended'] as const)('offers the %s session bundle only to the host', status => {
  sessionStatus = status;
  function render(role: SessionRole) {
    participantRole = role;
    return renderToStaticMarkup(createElement(DashboardApp, {
      sessionId: 'session', participantAccessToken: 'test', participantClientId: 'test',
      participantRole, initialStatus: status, initialEndedAt: null, inviteUrl: null,
      episode: 'Test', date: 'today', hostName: 'Host',
    }));
  }
  expect(render('owner')).toContain('Download Merge Bundle');
  expect(render('participant')).not.toMatch(/Download Merge Bundle|Export remains available/);
});
