import { expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { buildJourney, loadJourney, type Reflection } from './journey';

vi.mock('../api/client', () => ({ apiClient: { get: vi.fn() } }));
const now = Date.parse('2026-12-13T00:00:00Z');
const article = (age: number) => ({
  id: 'a',
  title: '最初の考え',
  publishedAt: new Date(now - age * 86400000).toISOString(),
  createdAt: '2020-01-01T00:00:00Z',
});
const reply: Reflection = {
  postId: 'a',
  title: '当時の題名',
  publishedAt: article(90).publishedAt,
  recordedAt: new Date(now).toISOString(),
  note: '考え直した',
  stance: 'changed',
  days: 90,
};
it.each([
  [29, 0],
  [30, 30],
  [89, 30],
  [90, 90],
  [364, 90],
  [365, 365],
])('selects the latest unlocked stage at day %i', (age, days) => {
  const { quests } = buildJourney([article(age)], [], now);
  expect(quests[0]?.days ?? 0).toBe(days);
});
it('counts one light per published article and milestone, keeps private history after withdrawal', () => {
  const post = article(90);
  const result = buildJourney(
    [post, post, { ...article(-1), id: 'future' }],
    [reply, reply],
    now
  );
  expect(result.events).toHaveLength(2);
  expect(result.quests).toEqual([]);
  expect(buildJourney([], [reply], now).events).toHaveLength(1);
  expect(
    buildJourney([post], [{ ...reply, days: 30 }], now).quests[0].days
  ).toBe(90);
});
it('loads both page chains, including empty filtered pages', async () => {
  vi.mocked(apiClient.get).mockImplementation(async (url, config) => {
    const params = config?.params as { before?: number; nextToken?: string };
    if (url.endsWith('_journey'))
      return {
        data: params.before
          ? { entries: [reply] }
          : { entries: [], before: 64 },
      };
    return {
      data: params.nextToken
        ? { items: [article(90)] }
        : { items: [], nextToken: 'second' },
    };
  });
  expect(await loadJourney(new AbortController().signal)).toEqual({
    articles: [article(90)],
    entries: [reply],
  });
});

it('never infers publication from the date a draft was created', () => {
  const legacy = { ...article(400), publishedAt: undefined };
  const { events, quests, undated } = buildJourney([legacy], [], now);
  expect(undated).toBe(1);
  expect(events).toEqual([]);
  expect(quests).toEqual([]);
});
