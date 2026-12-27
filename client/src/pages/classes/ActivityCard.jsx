import React from 'react';
import { KIND_LABELS } from '../../utils/classPages';

/** One activity: tags, title and facts on the left, its actions on the right. */
export default function ActivityCard({ title, card, hidden = false, off = false, children }) {
  return (
    <article className={off ? 'cp-card cp-card-off' : 'cp-card'}>
      <div className="cp-card-text">
        <div className="cp-tags">
          <span className={`cp-tag cp-tag-${card.kind}`}>{KIND_LABELS[card.kind]}</span>
          {card.tags.map((t) => <span key={t.text} className={`cp-tag cp-tag-${t.tone}`}>{t.text}</span>)}
          {hidden && <span className="cp-tag cp-tag-hidden">Hidden</span>}
        </div>
        <div className="cp-card-title">{title}</div>
        {card.facts.length > 0 && <div className="cp-muted">{card.facts.join(' · ')}</div>}
        {card.progress != null && (
          <div className="cp-progress" aria-hidden="true"><div style={{ width: `${card.progress * 100}%` }} /></div>
        )}
      </div>
      <div className="cp-card-actions">{children}</div>
    </article>
  );
}

/** A list of filters with counts, beside the cards. One that would change nothing is left out. */
export function Filters({ filters, value, onPick }) {
  const total = filters.find((f) => f.id === 'all').count;
  return (
    <aside className="cp-side" aria-label="Show">
      <div className="cp-label">Show</div>
      {filters.filter((f) => (f.count > 0 && f.count < total) || f.id === 'all' || f.id === value).map((f) => (
        <button
          key={f.id}
          type="button"
          className={f.id === value ? 'cp-filter cp-filter-on' : 'cp-filter'}
          aria-pressed={f.id === value}
          onClick={() => onPick(f.id)}
        >
          <span>{f.label}</span><span>{f.count}</span>
        </button>
      ))}
    </aside>
  );
}
