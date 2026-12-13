import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import axios from 'axios';
import AdminLayout from '../components/AdminLayout';
import { useAuth } from '../hooks/useAuth';
import { Landscape } from '../journey/Landscape';
import {
  buildJourney,
  loadJourney,
  saveReflection,
  stances,
  type Journey,
  type JourneyEvent,
  type Reflection,
} from '../journey/journey';
import '../journey/journey.css';

const dateFormat = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  timeZone: 'Asia/Tokyo',
});
const date = (value: string | number) => dateFormat.format(new Date(value));
const places = ['再訪の灯台', '思索の湖', '夕映えの峠'];
const prompts: Record<number, string> = {
  30: '書いたあと、実際に試して分かったことは？',
  90: '当時の前提を今も大事にしている？ 変わったとしたら、きっかけは？',
  365: 'あの頃の自分に、今ならどんな言葉を贈りたい？',
};

function Atlas({
  events,
  onSelect,
}: {
  events: JourneyEvent[];
  onSelect: (id: string) => void;
}) {
  const [selected, setSelected] = useState<number>();
  const last = Math.max(1, Math.ceil(events.length / 6));
  const chapter = Math.min(last, selected ?? last);
  const lights = events.slice((chapter - 1) * 6, chapter * 6);
  return (
    <section aria-label="冒険地図">
      <div className="journey-cover">
        <Landscape lights={lights.length} chapter={chapter} />
        <span className="journey-kicker">
          Chapter {String(chapter).padStart(2, '0')} / 冒険地図
        </span>
        <h1>{places[(chapter - 1) % places.length]}</h1>
        <p>
          {lights.length === 6
            ? '海の向こうに道が開いた。次の一歩で新しい章へ。'
            : '記事の公開と振り返りで、灯台への道を照らそう。'}
        </p>
        <div className="journey-route">
          {Array.from({ length: 6 }, (_, i) => {
            const point = lights[i];
            return point ? (
              <button
                key={i}
                type="button"
                aria-label={'灯り' + (i + 1) + 'の年表を開く ' + point.title}
                title={point.title}
                onClick={() => onSelect(point.postId)}
              >
                {point.reflection ? '✦' : '◆'}
              </button>
            ) : (
              <span aria-hidden="true" key={i}>
                ◇
              </span>
            );
          })}
        </div>
        <span className="journey-kicker">
          灯り {lights.length} / 6 · ◆ 公開 ✦ 振り返り
        </span>
      </div>
      <div className="journey-between journey-controls">
        <button
          disabled={chapter <= 1}
          onClick={() => setSelected(chapter - 1)}
        >
          ← 前の章
        </button>
        <span>
          第 {chapter} 章 / 全 {last} 章
        </span>
        <button
          disabled={chapter >= last}
          onClick={() => setSelected(chapter + 1)}
        >
          次の章 →
        </button>
      </div>
    </section>
  );
}

function Timeline({
  events,
  filter,
  select,
}: {
  events: JourneyEvent[];
  filter: string;
  select: (id: string) => void;
}) {
  const titles = new Map(events.map((e) => [e.postId, e.title]));
  const [limit, setLimit] = useState(12);
  const visible = events
    .filter((e) => !filter || e.postId === filter)
    .reverse();
  return (
    <section className="journey-history" aria-labelledby="history">
      <div className="journey-between">
        <div>
          <span className="journey-kicker">Chronicle</span>
          <h2 id="history" tabIndex={-1}>
            思考の年表
          </h2>
        </div>
        <select
          aria-label="記事で絞り込む"
          value={filter}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">すべての記事</option>
          {[...titles].reverse().map(([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </select>
      </div>
      {!visible.length && (
        <p>最初の記事を公開すると、ここから物語が始まります。</p>
      )}
      <ol>
        {visible.slice(0, limit).map(({ title, at, reflection, postId }) => (
          <li key={postId + ':' + (reflection?.days ?? 0)}>
            <time dateTime={at}>{date(at)}</time>
            <span className="journey-label">
              {reflection ? stances[reflection.stance] : '記事を公開'}
            </span>
            <h3>{title}</h3>
            {reflection && (
              <>
                <small>
                  {date(reflection.publishedAt)} 公開 · {reflection.days}
                  日の節目
                </small>
                <p>{reflection.note}</p>
              </>
            )}
            {!filter && (
              <button type="button" onClick={() => select(postId)}>
                この考えの足あと →
              </button>
            )}
          </li>
        ))}
      </ol>
      {visible.length > limit && (
        <button onClick={() => setLimit(limit + 12)}>
          もっと前の記録を読む
        </button>
      )}
    </section>
  );
}

function Journal({ initial }: { initial: Journey }) {
  const [entries, setEntries] = useState(initial.entries);
  const [now, setNow] = useState(Date.now);
  const { events, quests, next, posts, undated } = useMemo(
    () => buildJourney(initial.articles, entries, now),
    [initial, entries, now]
  );
  const [filter, setFilter] = useState('');
  const [choice, setChoice] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [answers, setAnswers] = useState<Record<string, Reflection['stance']>>(
    {}
  );
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const quest = quests.find((q) => q.article.id === choice) ?? quests[0];
  const id = quest?.article.id;
  const note = notes[id] ?? '';
  const stance = answers[id];
  const previous =
    quest &&
    [...events].reverse().find((e) => e.postId === id && e.reflection)
      ?.reflection;
  function showHistory(postId: string) {
    setFilter(postId);
    const heading = document.getElementById('history');
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: 'start' });
  }
  async function record() {
    if (!quest || saving || !stance || !note.trim()) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const entry = await saveReflection({
        postId: id,
        days: quest.days,
        note: note.trim(),
        stance,
      });
      setEntries((old) => [entry, ...old]);
      window.scrollTo({ top: 0, behavior: 'instant' });
      setNow(Date.now());
      setChoice('');
      setFilter('');
      setMessage(
        '「' +
          entry.title +
          '」の振り返りを保存しました。新しい灯りがともりました。'
      );
    } catch (err) {
      setError(
        axios.isAxiosError(err) && err.response?.status === 409
          ? '別の画面で記録が更新されました。入力を控えてから再読み込みしてください。'
          : '保存できませんでした。入力はこの画面に残っています。記事の公開状態と節目を確認してください。'
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="journey">
      <Atlas key={entries.length} events={events} onSelect={showHistory} />
      {message && (
        <p className="journey-success" role="status">
          {message}
        </p>
      )}
      <div className="journey-grid">
        <section aria-labelledby="quest-heading">
          <span className="journey-kicker">Quest / 自分だけの記録</span>
          <h2 id="quest-heading">過去の自分に返事を書く</h2>

          {!quest ? (
            <p>
              {posts
                ? '今、振り返れる記事はありません。'
                : 'まずは記事を公開して、地図に最初の灯りをともしましょう。'}
              {Number.isFinite(next) && ' 次の節目は' + date(next) + 'です。'}
            </p>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void record();
              }}
            >
              <fieldset disabled={saving}>
                <label>
                  振り返る記事（{quests.length}件）
                  <select
                    value={id}
                    onChange={(e) => {
                      setChoice(e.target.value);
                      setError('');
                      setMessage('');
                    }}
                  >
                    {quests.map((q) => (
                      <option value={q.article.id} key={q.article.id}>
                        {q.days}日 · {q.article.title}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="journey-letter">
                  <small>
                    {date(quest.date)} 公開 / {quest.days}日の節目
                  </small>
                  <h3>{quest.article.title}</h3>
                  {quest.article.excerpt && <p>{quest.article.excerpt}</p>}
                  <a
                    href={
                      '/posts/' +
                      encodeURIComponent(quest.article.slug || id) +
                      '/'
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    公開記事を読み返す ↗
                  </a>
                  {previous && (
                    <blockquote>
                      <small>前回の自分 · {date(previous.recordedAt)}</small>
                      {previous.note}
                    </blockquote>
                  )}
                </div>
                <fieldset>
                  <legend>今の気持ちに近いものは？</legend>
                  <div className="journey-options">
                    {(Object.keys(stances) as Reflection['stance'][]).map(
                      (key) => (
                        <label key={key}>
                          <input
                            type="radio"
                            name="stance"
                            value={key}
                            checked={stance === key}
                            onChange={() =>
                              setAnswers({ ...answers, [id]: key })
                            }
                          />
                          {stances[key]}
                        </label>
                      )
                    )}
                  </div>
                </fieldset>
                <label>
                  {prompts[quest.days]}
                  <textarea
                    rows={4}
                    value={note}
                    maxLength={600}
                    placeholder="今の自分なら……"
                    onChange={(e) =>
                      setNotes({ ...notes, [id]: e.target.value })
                    }
                  />
                </label>
                <div className="journey-between">
                  <small>非公開 · 保存後は編集・削除できません</small>
                  <small>{note.length} / 600</small>
                </div>
                {error && <p role="alert">{error}</p>}
                <button
                  className="admin-btn admin-btn-primary"
                  type="submit"
                  disabled={saving || !stance || !note.trim()}
                >
                  {saving ? '記録中…' : '記録して灯りをともす'}
                </button>
              </fieldset>
            </form>
          )}
        </section>
        <aside>
          <span className="journey-kicker">Field notes</span>
          <h2>旅の記録</h2>
          <dl>
            <div>
              <dt>公開中の自分の記事</dt>
              <dd>{posts} 本</dd>
            </div>
            <div>
              <dt>振り返り</dt>
              <dd>{events.length - posts + undated} 件</dd>
            </div>
          </dl>
          {undated > 0 && (
            <p>
              公開日が不明または未来の記事 {undated}{' '}
              本は、地図とクエストから除外しています。
            </p>
          )}
          <p>
            公開から30日、90日、365日。到達した最新の節目に一度だけ返事を書けます。どの答えでも、灯りはひとつ。
          </p>
          <p>地図の灯りを選んで、その記事の足あとをたどれます。</p>
          <Link to="/posts/new" className="admin-btn admin-btn-secondary">
            次の記事を書く →
          </Link>
        </aside>
      </div>
      <Timeline events={events} filter={filter} select={showHistory} />
    </div>
  );
}

function JourneyLoader() {
  const [data, setData] = useState<Journey>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    loadJourney(controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attempt]);
  if (failed)
    return (
      <div role="alert">
        旅の記録を取得できませんでした。
        <button
          className="admin-btn admin-btn-secondary"
          onClick={() => {
            setFailed(false);
            retry(attempt + 1);
          }}
        >
          再試行
        </button>
      </div>
    );
  if (!data) return <div role="status">地図を広げています…</div>;
  return <Journal initial={data} />;
}
export default function JourneyPage() {
  const { user } = useAuth();
  return <AdminLayout>{user && <JourneyLoader key={user.id} />}</AdminLayout>;
}
