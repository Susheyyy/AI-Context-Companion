import { expect, it, vi } from 'vitest';
import { sessionsItem, usageEngineItem, syncItem } from '@/lib/storage';
import { acquireSync, releaseSync, mutate } from '@/lib/mutate';

type Listener = (message: unknown, sender: { id: string }, respond: (value: unknown) => void) => boolean;
const hooks = vi.hoisted(() => ({ listen: vi.fn<(listener: Listener) => void>() }));

vi.mock('#imports', async (original) => ({
  ...await original<typeof import('./mocks/wxt-imports')>(),
  defineBackground: (start: () => void) => start(),
  browser: {
    runtime: {
      id: 'test', onMessage: { addListener: hooks.listen },
      onStartup: { addListener: vi.fn() }, onInstalled: { addListener: vi.fn() },
    },
    tabs: { query: async () => [] },
    action: { setTitle: vi.fn(), setBadgeText: vi.fn() },
  },
}));

it('keeps every concurrent MSG_SENT and increments the same session', async () => {
  await import('@/entrypoints/background');
  const listener = hooks.listen.mock.calls[0][0];
  const replies = await Promise.all(Array.from({ length: 40 }, () => new Promise((resolve) => {
    listener({ type: 'MSG_SENT', provider: 'gemini', sessionId: 'chat' }, { id: 'test' }, resolve);
  })));
  expect(replies.every((reply) => (reply as { ok: boolean }).ok)).toBe(true);
  expect((await usageEngineItem.getValue()).events).toHaveLength(40);
  expect((await sessionsItem.getValue()).chat.messages).toBe(40);
});

it('does not let forced sync steal a live lock or an expired owner release a newer lock', async () => {
  const first = await acquireSync(syncItem, 100, false);
  expect(first).toBeTruthy();
  expect(await acquireSync(syncItem, 101, true)).toBeNull();
  expect((await syncItem.getValue()).owner).toBe(first);
  const next = await acquireSync(syncItem, 130000, true);
  expect(next).toBeTruthy();
  await releaseSync(syncItem, first!);
  expect((await syncItem.getValue()).owner).toBe(next);
  await releaseSync(syncItem, next!);
  expect(await acquireSync(syncItem, 130001, false)).toBeNull();
});

it('recovers the queue after a rejected write', async () => {
  const item = { getValue: async () => 1, setValue: vi.fn().mockRejectedValueOnce(new Error('failed')) };
  await expect(mutate(item, () => 2)).rejects.toThrow('failed');
  await expect(mutate(item, () => 3)).resolves.toBe(3);
});
