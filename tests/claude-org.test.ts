import { describe, expect, it } from 'vitest';
import { derivePlan, normalizeOrgs, pickClaudeOrg } from '@/lib/claude-org';

/**
 * The usage endpoint is scoped to one Claude organization, so picking the
 * wrong org shows a percentage that does not match claude.ai. These cases
 * pin the documented preference order with synthetic payloads only.
 */

const org = (uuid: string, extra: Record<string, unknown> = {}) => ({
  uuid,
  name: `Org ${uuid}`,
  ...extra,
});

describe('normalizeOrgs', () => {
  it('accepts a bare array and an organizations wrapper', () => {
    expect(normalizeOrgs([org('a')]).map((o) => o.id)).toEqual(['a']);
    expect(
      normalizeOrgs({ organizations: [org('a'), org('b')] }).map((o) => o.id),
    ).toEqual(['a', 'b']);
  });

  it('returns an empty list for unusable payloads', () => {
    expect(normalizeOrgs(null)).toEqual([]);
    expect(normalizeOrgs('nope')).toEqual([]);
    expect(normalizeOrgs({ organizations: 'nope' })).toEqual([]);
    expect(normalizeOrgs([null, 42, {}, { name: 'no id' }])).toEqual([]);
  });

  it('falls back to id, trims whitespace, and drops duplicates', () => {
    const orgs = normalizeOrgs([
      { id: '  a  ', name: '  Alpha  ' },
      org('a'),
      org('b'),
    ]);
    expect(orgs.map((o) => o.id)).toEqual(['a', 'b']);
    expect(orgs[0].label).toBe('Alpha');
  });

  it('labels unnamed orgs from their id and reports chat capability honestly', () => {
    const [named, chatty, quiet, unknown] = normalizeOrgs([
      { uuid: 'abcdef123456' },
      org('c', { capabilities: ['chat'] }),
      org('d', { capabilities: ['api'] }),
      org('e'),
    ]);
    expect(named.label).toBe('Organization abcdef');
    expect(chatty.chat).toBe(true);
    expect(quiet.chat).toBe(false);
    expect(unknown.chat).toBeNull();
  });

  it('attaches the plan to each normalized organization', () => {
    const orgs = normalizeOrgs([
      { uuid: 'a', name: 'Personal', rate_limit_tier: 'default_claude_ai', capabilities: ['chat'] },
      { uuid: 'b', name: 'Work', raven_type: 'team', capabilities: ['chat'] },
    ]);
    expect(orgs.find((o) => o.id === 'a')!.plan).toBe('Free');
    expect(orgs.find((o) => o.id === 'b')!.plan).toBe('Team');
  });
});

describe('derivePlan', () => {
  // These metadata fields are unverified, so only clear signals count.
  it('reads clear plan signals from plan-like fields', () => {
    expect(derivePlan({ plan: 'claude_pro' })).toBe('Pro');
    expect(derivePlan({ tier: 'claude_max' })).toBe('Max');
    expect(derivePlan({ billing_type: 'team' })).toBe('Team');
    expect(derivePlan({ subscription: 'enterprise' })).toBe('Enterprise');
    expect(derivePlan({ capabilities: ['default_claude_ai'] })).toBe('Free');
  });

  it('detects Free from the default tier and never from the organization name', () => {
    expect(derivePlan({ name: 'Pro Studio', rate_limit_tier: 'default_claude_ai', capabilities: ['chat'] })).toBe(
      'Free',
    );
    expect(derivePlan({ name: 'Free Spirit Inc', capabilities: ['chat'] })).toBeNull();
  });

  it('detects Pro and Max from capabilities', () => {
    expect(derivePlan({ capabilities: ['chat', 'claude_pro'] })).toBe('Pro');
    expect(derivePlan({ capabilities: ['chat', 'claude_max'] })).toBe('Max');
  });

  it('a paid signal wins over a default tier', () => {
    expect(derivePlan({ rate_limit_tier: 'default_claude_ai', capabilities: ['claude_pro'] })).toBe('Pro');
  });

  it('detects Team and Enterprise from the organization type', () => {
    expect(derivePlan({ raven_type: 'team' })).toBe('Team');
    expect(derivePlan({ raven_type: 'enterprise' })).toBe('Enterprise');
  });

  it('never guesses a plan from the organization name', () => {
    expect(derivePlan({ name: 'Pro Free Team Max' })).toBeNull();
    expect(derivePlan({ uuid: 'x', name: 'Org' })).toBeNull();
    expect(derivePlan({})).toBeNull();
    expect(derivePlan({ plan: 'something-else' })).toBeNull();
  });

  it('does not match plan words hiding inside other words', () => {
    expect(derivePlan({ plan: 'professional' })).toBeNull();
    expect(derivePlan({ plan: 'steam' })).toBeNull();
  });
});

describe('pickClaudeOrg', () => {
  const two = [org('a'), org('b')];
  const orgs = [
    { uuid: 'org-a', name: 'Team', capabilities: ['api'] },
    { uuid: 'org-b', name: 'Personal', capabilities: ['chat'] },
  ];

  it('reports none when there is nothing to pick', () => {
    expect(pickClaudeOrg([])).toEqual({
      id: null,
      reason: 'none',
      ambiguous: false,
      orgs: [],
    });
    expect(pickClaudeOrg('nope', []).id).toBeNull();
  });

  it('prefers an explicitly preferred id that exists, in order', () => {
    const pick = pickClaudeOrg(two, [null, 'missing', 'b', 'a']);
    expect(pick).toMatchObject({ id: 'b', reason: 'preferred', ambiguous: false });
  });

  it('prefers an explicit id over a chat-capable organization', () => {
    const pick = pickClaudeOrg(orgs, ['org-a']);
    expect(pick.id).toBe('org-a');
    expect(pick.reason).toBe('preferred');
    expect(pick.ambiguous).toBe(false);
  });

  it('ignores the placeholder default id as a preference', () => {
    const pick = pickClaudeOrg([org('default'), org('b')], ['default']);
    expect(pick).toMatchObject({ id: 'default', reason: 'first_fallback', ambiguous: true });
  });

  it('picks the only organization without ambiguity', () => {
    expect(pickClaudeOrg([org('a')])).toMatchObject({
      id: 'a',
      reason: 'only',
      ambiguous: false,
    });
    expect(pickClaudeOrg([{ id: 'only' }], []).reason).toBe('only');
  });

  it('skips placeholder and unknown preferences and picks the single chat-capable org', () => {
    const pick = pickClaudeOrg(orgs, ['default', 'not-in-list', null]);
    expect(pick.id).toBe('org-b');
    expect(pick.reason).toBe('chat_capable');
    expect(pick.ambiguous).toBe(false);
  });

  it('picks the single chat-capable org over non-chat ones', () => {
    const pick = pickClaudeOrg([
      org('a', { capabilities: ['api'] }),
      org('b', { capabilities: ['chat'] }),
    ]);
    expect(pick).toMatchObject({ id: 'b', reason: 'chat_capable', ambiguous: false });
  });

  it('flags ambiguity when several orgs are chat-capable', () => {
    const pick = pickClaudeOrg([
      org('a', { capabilities: ['chat'] }),
      org('b', { capabilities: ['chat'] }),
    ]);
    expect(pick).toMatchObject({ id: 'a', reason: 'chat_capable', ambiguous: true });

    const unnamed = pickClaudeOrg(
      [
        { uuid: 'x', capabilities: ['chat'] },
        { uuid: 'y', capabilities: ['chat'] },
      ],
      [],
    );
    expect(unnamed.id).toBe('x');
    expect(unnamed.ambiguous).toBe(true);
  });

  it('falls back to the first org, flagged ambiguous, with no chat signal', () => {
    const pick = pickClaudeOrg(two);
    expect(pick).toMatchObject({ id: 'a', reason: 'first_fallback', ambiguous: true });
    expect(pick.orgs).toHaveLength(2);
  });
});
