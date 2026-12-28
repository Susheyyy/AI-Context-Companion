import { afterEach, expect, it, vi } from 'vitest';
import { mountFloatingPill } from '@/lib/content/ui';
import { observeConversation } from '@/lib/content/scrape';
import { detectProvider, PROVIDERS, PROVIDER_IDS } from '@/lib/providers';
import { browser } from '#imports';

vi.mock('@/lib/scrapers', async (original) => ({
  ...await original<typeof import('@/lib/scrapers')>(),
  scrapeMessages: () => ({ messages: [{ role: 'user', text: 'Keep this context' }], structured: true }),
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

for (const id of PROVIDER_IDS) {
  for (const host of PROVIDERS[id].hosts) {
    it('renders the pill and queues a transfer on ' + host, async () => {
      expect(detectProvider(host)).toBe(id);
      const send = vi.spyOn(browser.runtime, 'sendMessage').mockResolvedValue({ ok: true });
      const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {} } });
      try {
        mountFloatingPill(id);
        const root = document.getElementById('ai-companion-pill-host')!.shadowRoot!;
        root.getElementById('pill-trigger')!.click();
        expect(root.getElementById('pill-menu')!.classList.contains('open')).toBe(true);
        const targets = root.querySelectorAll<HTMLButtonElement>('.target-btn');
        expect(targets).toHaveLength(PROVIDER_IDS.length - 1);
        targets[0].click();
        await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'TRANSFER' })));
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: 'QUEUE_HANDOFF',
          pending: expect.objectContaining({ provider: expect.not.stringMatching(new RegExp('^' + id + '$')) }),
        }));
      } finally {
        if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
        else Reflect.deleteProperty(navigator, 'clipboard');
      }
    });
  }
}

it('debounces Enter and send-button events for the same prompt', async () => {
  vi.useFakeTimers();
  const send = vi.spyOn(browser.runtime, 'sendMessage').mockResolvedValue({ ok: true });
  const input = document.createElement('textarea');
  input.value = 'Hello';
  const button = document.createElement('button');
  button.id = 'send-button';
  document.body.append(input, button);
  const listeners = vi.spyOn(window, 'addEventListener');
  const observer = vi.spyOn(MutationObserver.prototype, 'observe').mockImplementation(() => {});
  try {
    observeConversation('gemini');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    button.click();
    await vi.advanceTimersByTimeAsync(350);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'MSG_SENT', provider: 'gemini' }));
  } finally {
    observer.mockRestore();
    for (const [type, handler, options] of listeners.mock.calls) window.removeEventListener(type, handler, options);
    vi.clearAllTimers();
  }
});
