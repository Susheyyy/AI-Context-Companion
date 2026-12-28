import { browser } from '#imports';
import { detectLimitWarning, detectModel, findInput, getInputText, scrapeMessages, setInputText, userMessageCount } from '@/lib/scrapers';
import { pendingItem } from '@/lib/storage';
import { extractCodeArtifacts, extractClaudeTurnStatus, isProviderStreaming } from '@/lib/coding/extractor';
import { CHECKPOINT_PROMPT } from '@/lib/coding/checkpoint';
import { attachMarkdownOrPaste } from '@/lib/coding/attach';
import type { LimitWarning, ProviderId } from '@/lib/types';
import { fetchChatGPTQuota, fetchClaudeUsage } from '@/lib/quota';
import { toast } from './ui';
import { getClaudeOrgIdFromDom } from './scrape';

async function checkQuotaViaBackgroundOrBanner(provider: ProviderId): Promise<LimitWarning | null> {
  // 1. Check targeted DOM banner first (fastest, observed signal)
  const banner = detectLimitWarning(provider);
  if (banner?.detected) return banner;

  // 2. ChatGPT same-origin quota endpoints + background fallback
  if (provider === 'chatgpt') {
    const quota = await fetchChatGPTQuota(location.origin);
    if (quota) return quota;
    try {
      const bgRes: any = await browser.runtime.sendMessage({ type: 'GET_REAL_QUOTA', provider: 'chatgpt' });
      if (bgRes?.quota?.detected) return bgRes.quota;
    } catch { /* ignore */ }
  }

  // 3. Claude engine summary
  if (provider === 'claude') {
    try {
      const bgRes: any = await browser.runtime.sendMessage({ type: 'GET_CLAUDE_STATUS' });
      if (bgRes?.summary) return bgRes.summary;
    } catch { /* ignore */ }
  }
  return null;
}

export function registerMessages(provider: ProviderId) {
  // ---- popup requests ----
  browser.runtime.onMessage.addListener((msg: any, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id) {
      sendResponse({ ok: false, error: 'Unauthorized sender' });
      return false;
    }
    if (msg?.type === 'SYNC_CLAUDE_SAME_ORIGIN' && provider === 'claude') {
      fetchClaudeUsage([msg.pinnedOrgId, getClaudeOrgIdFromDom(), msg.stickyOrgId])
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, error: 'Fetch failed' }));
      return true;
    }

    if (msg?.type === 'CHECK_LIMIT') {
      const userMessages = userMessageCount(provider);
      checkQuotaViaBackgroundOrBanner(provider).then((limitWarning) => {
        sendResponse({ limitWarning, userMessages });
      });
      return true;
    }

    if (msg?.type === 'GET_CODING_STATE') {
      if (isProviderStreaming(provider)) {
        sendResponse({ ok: false, streaming: true });
        return false;
      }
      const { messages, structured } = scrapeMessages(provider);
      const { artifacts, health } = extractCodeArtifacts(provider);
      const uiTasks = provider === 'claude' ? extractClaudeTurnStatus() : [];
      const chatId = `${provider}:${location.pathname}`;
      sendResponse({
        ok: true,
        chatId,
        provider,
        title: document.title.replace(/\s*[-|–].*$/, '') || 'Untitled',
        url: location.href,
        model: detectModel(provider),
        messages,
        structured,
        artifacts,
        uiTasks,
        health,
      });
      return false;
    }

    if (msg?.type === 'ATTACH_CODING_MD' && typeof msg?.text === 'string') {
      if (isProviderStreaming(provider)) {
        sendResponse({ ok: false, error: 'Reply is still streaming.' });
        return false;
      }
      attachMarkdownOrPaste(msg.text, 'handoff-context.md')
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ ok: false, mode: 'failed' }));
      return true;
    }

    if (msg?.type === 'OFFER_CHECKPOINT_TOAST') {
      if (!isProviderStreaming(provider)) {
        const { artifacts } = extractCodeArtifacts(provider);
        const hasZipCard = !!document.querySelector('[data-testid="file-card-block"]');
        if (artifacts.length > 0 || hasZipCard) {
          toast(
            'Usage near limit — insert Coding Checkpoint?',
            () => {
              const el = findInput();
              if (!el) return;
              const prev = getInputText(el);
              setInputText(el, CHECKPOINT_PROMPT);
              toast('Checkpoint inserted. Press Enter to send.', () => {
                const cur = findInput();
                if (cur) setInputText(cur, prev);
              });
            },
            'Insert',
          );
        }
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg?.type === 'INSERT_CHECKPOINT') {
      if (isProviderStreaming(provider)) {
        sendResponse({ ok: false, error: 'Reply is still streaming — wait for completion.' });
        return false;
      }
      const el = findInput();
      if (!el) {
        sendResponse({ ok: false, error: 'Chat input not found.' });
        return false;
      }
      const prev = getInputText(el);
      setInputText(el, CHECKPOINT_PROMPT);
      toast('Checkpoint prompt inserted. Press Enter to send.', () => {
        const currentEl = findInput();
        if (currentEl) setInputText(currentEl, prev);
      });
      sendResponse({ ok: true });
      return false;
    }

    if (msg?.type === 'GET_CONVERSATION') {
      const { messages, structured } = scrapeMessages(provider);
      checkQuotaViaBackgroundOrBanner(provider).then((limitWarning) => {
        sendResponse({
          provider,
          title: document.title.replace(/\s*[-|–].*$/, '') || 'Untitled',
          url: location.href,
          model: detectModel(provider),
          messages,
          structured,
          limitWarning,
        });
      });
      return true;
    }

    switch (msg?.type) {
      case 'GET_INPUT': {
        const el = findInput();
        sendResponse({ text: el ? getInputText(el) : '' });
        break;
      }
      case 'SET_INPUT': {
        if (typeof msg.text !== 'string' || msg.text.length > 200_000) {
          sendResponse({ ok: false });
          break;
        }
        const el = findInput();
        if (el) setInputText(el, msg.text);
        sendResponse({ ok: !!el });
        break;
      }
      case 'TOAST':
        if (typeof msg.text === 'string' && msg.text.length <= 500) {
          toast(msg.text);
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false });
        }
        break;
    }
  });

  // ---- cross-model continuity: insert a pending handoff into this site's input ----
  (async () => {
    const pending = await pendingItem.getValue();
    if (!pending || pending.provider !== provider || pending.expires < Date.now()) return;
    const started = Date.now();
    const iv = setInterval(async () => {
      const el = findInput();
      if (el) {
        clearInterval(iv);
        const result = await browser.runtime.sendMessage({ type: 'TAKE_HANDOFF', pending }).catch(() => null);
        if (!result?.ok) return;
        setInputText(el, pending.text);
        toast(`Context inserted into ${provider}. Review it, then press send.`);
      } else if (Date.now() - started > 20000) clearInterval(iv);
    }, 500);
  })();
}
