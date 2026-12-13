import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { apiClient } from '../api/client';
import JourneyPage from './JourneyPage';

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'author' } }),
}));
vi.mock('../api/client', () => ({ apiClient: { get: vi.fn(), put: vi.fn() } }));
vi.mock('../components/AdminHeader', () => ({ default: () => null }));
const article = {
  id: 'a',
  title: '振り返りの原点',
  publishedAt: '2020-01-01T09:00:00Z',
  excerpt: '当時の仮説',
};
const entry = {
  postId: article.id,
  title: article.title,
  publishedAt: article.publishedAt,
  recordedAt: '2020-03-01T09:00:00Z',
  days: 30,
  stance: 'open',
  note: '前回のメモ',
};
function mount() {
  render(
    <MemoryRouter>
      <JourneyPage />
    </MemoryRouter>
  );
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
it('keeps a failed save editable, then adds the server response to the map and private timeline', async () => {
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('CanvasRenderingContext2D', class {});
  const fill = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: fill,
  } as unknown as CanvasRenderingContext2D);
  vi.mocked(apiClient.get)
    .mockResolvedValueOnce({ data: { items: [article] } })
    .mockResolvedValueOnce({ data: { entries: [entry] } });
  vi.mocked(apiClient.put)
    .mockRejectedValueOnce({ isAxiosError: true, response: { status: 409 } })
    .mockResolvedValueOnce({
      data: {
        ...entry,
        recordedAt: '2022-01-01T00:00:00Z',
        days: 365,
        stance: 'same',
        note: '今も続けたい',
      },
    });
  mount();
  const box = await screen.findByRole('textbox');
  expect(fill).toHaveBeenCalled();
  expect(screen.getByText('前回の自分', { exact: false })).toBeVisible();
  const submit = screen.getByRole('button', { name: '記録して灯りをともす' });
  expect(submit).toBeDisabled();
  fireEvent.change(box, { target: { value: ' 今も続けたい ' } });
  fireEvent.click(screen.getByLabelText('今も同じ'));
  fireEvent.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('別の画面');
  expect(box).toHaveValue(' 今も続けたい ');
  expect(screen.getByText(/灯り 2 \/ 6/)).toBeVisible();
  fireEvent.click(submit);
  expect(await screen.findByRole('status')).toHaveTextContent('保存しました');
  expect(apiClient.put).toHaveBeenCalledWith('/admin/posts/_journey', {
    postId: 'a',
    days: 365,
    stance: 'same',
    note: '今も続けたい',
  });
  const timeline = screen.getByRole('region', { name: '思考の年表' });
  expect(within(timeline).getAllByRole('listitem')).toHaveLength(3);
  expect(within(timeline).getByText('今も続けたい')).toBeVisible();
  expect(screen.queryByRole('textbox')).toBeNull();
});
it('keeps a failed request distinct from an empty journal and retries', async () => {
  vi.mocked(apiClient.get)
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ data: { entries: [] } })
    .mockResolvedValueOnce({ data: { items: [] } })
    .mockResolvedValueOnce({ data: { entries: [] } });
  mount();
  expect(await screen.findByRole('alert')).toHaveTextContent(
    '取得できませんでした'
  );
  fireEvent.click(screen.getByText('再試行'));
  expect(await screen.findByText(/まずは記事を公開/)).toBeVisible();
});
it('shows more than one chapter and filters the timeline without discarding history', async () => {
  const items = Array.from({ length: 14 }, (_, i) => ({
    ...article,
    id: String(i),
  }));
  vi.mocked(apiClient.get)
    .mockResolvedValueOnce({ data: { items } })
    .mockResolvedValueOnce({ data: { entries: [] } });
  const scroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    value: scroll,
    configurable: true,
  });
  try {
    mount();
    fireEvent.click(await screen.findByText('← 前の章'));
    expect(screen.getByText(/灯り 6 \/ 6/)).toBeVisible();
    fireEvent.click(screen.getByText('次の章 →'));
    fireEvent.click(screen.getByText('もっと前の記録を読む'));
    expect(screen.getAllByRole('listitem')).toHaveLength(14);
    fireEvent.click(screen.getByRole('button', { name: /灯り1の年表/ }));
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('記事で絞り込む'), {
      target: { value: '' },
    });
    expect(screen.getAllByRole('listitem')).toHaveLength(14);
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  }
});
