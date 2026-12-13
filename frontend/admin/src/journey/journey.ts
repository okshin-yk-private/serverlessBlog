import { apiClient } from '../api/client';

export const stances = {
  changed: '変わった',
  deeper: '深まった',
  same: '今も同じ',
  open: 'まだ迷う',
};
export interface Article {
  id: string;
  title: string;
  publishedAt?: string;
  excerpt?: string;
  slug?: string;
}
export interface Reflection {
  postId: string;
  title: string;
  publishedAt: string;
  recordedAt: string;
  days: number;
  stance: keyof typeof stances;
  note: string;
}
export interface Journey {
  articles: Article[];
  entries: Reflection[];
}
export interface JourneyEvent {
  postId: string;
  title: string;
  at: string;
  reflection?: Reflection;
}
const resource = '/admin/posts/_journey';

async function articles(signal: AbortSignal) {
  const all: Article[] = [];
  let nextToken: string | undefined;
  const seen = new Set<string>();
  do {
    const { data } = await apiClient.get<{
      items: Article[];
      nextToken?: string;
    }>('/admin/posts', { params: { view: 'journey', nextToken }, signal });
    all.push(...data.items);
    nextToken = data.nextToken;
    if (nextToken && seen.has(nextToken))
      throw new Error('Invalid article cursor');
    if (nextToken) seen.add(nextToken);
  } while (nextToken);
  return all;
}
async function journal(signal: AbortSignal) {
  const all: Reflection[] = [];
  let before: number | undefined;
  do {
    const { data } = await apiClient.get<{
      entries: Reflection[];
      before?: number;
    }>(resource, { params: { before }, signal });
    all.push(...data.entries);
    if (data.before && before && data.before >= before)
      throw new Error('Invalid journal cursor');
    before = data.before;
  } while (before);
  return all;
}
export async function loadJourney(signal: AbortSignal): Promise<Journey> {
  const [posts, entries] = await Promise.all([
    articles(signal),
    journal(signal),
  ]);
  return { articles: posts, entries };
}
export async function saveReflection(
  answer: Pick<Reflection, 'postId' | 'stance' | 'note' | 'days'>
) {
  const { data } = await apiClient.put<Reflection>(resource, answer);
  return data;
}

export const day = 86400000;
export const milestones = [30, 90, 365];
export function buildJourney(
  posts: Article[],
  entries: Reflection[],
  now: number
) {
  const events: JourneyEvent[] = [];
  const quests: {
    article: Article;
    days: number;
    date: string;
    due: number;
  }[] = [];
  let next = Infinity;
  let undated = 0;
  const completed = new Set<string>();
  for (const reflection of entries) {
    const key = reflection.postId + ':' + reflection.days;
    if (completed.has(key)) continue;
    completed.add(key);
    events.push({
      postId: reflection.postId,
      title: reflection.title,
      at: reflection.recordedAt,
      reflection,
    });
  }
  const seen = new Set<string>();
  for (const article of posts) {
    if (seen.has(article.id)) continue;
    seen.add(article.id);
    const date = article.publishedAt;
    const published = Date.parse(date ?? '');
    if (!date || !Number.isFinite(published) || published > now) {
      undated++;
      continue;
    }
    events.push({ postId: article.id, title: article.title, at: date });
    let days = 0;
    for (const threshold of milestones) {
      const due = published + threshold * day;
      if (due <= now) days = threshold;
      else next = Math.min(next, due);
    }
    if (days && !completed.has(article.id + ':' + days))
      quests.push({ article, days, date, due: published + days * day });
  }
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  quests.sort((a, b) => b.due - a.due);
  return { events, quests, next, posts: seen.size, undated };
}
