import React from 'react';
import { byUnit, KIND_LABELS } from '../../utils/classPages';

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

const unitOf = ({ activity }) => activity.unit_id;

/** The units that have something on this tab, to pick from beside the cards. Nothing for a single one. */
export function unitFilters(items, units) {
  const groups = byUnit(items, units, { unitOf });
  if (groups.length < 2) return [];
  return [
    { id: 'all', label: 'All units', count: items.length },
    ...groups.map(({ unit, items: own }) => ({ id: unit?.id ?? 'none', label: unit?.name ?? 'Other', count: own.length })),
  ];
}

export const inUnit = (value) => (item) => value === 'all' || (unitOf(item) ?? 'none') === value;

/** Cards under the headings of their units. */
export function UnitSections({ items, units, children }) {
  const groups = byUnit(items, units, { unitOf });
  return groups.map(({ unit, items: own }) => (
    <section key={unit?.id ?? 'none'} className="cp-unit" aria-label={unit?.name ?? 'Other'}>
      {(unit || groups.length > 1) && <h2 className="cp-unit-name">{unit?.name ?? 'Other'}</h2>}
      {own.map(children)}
    </section>
  ));
}

/** Lists of filters with counts, beside the cards. */
export function Side({ children }) {
  return <aside className="cp-side" aria-label="Show">{children}</aside>;
}

/** One list of filters. One that would change nothing is left out. */
export function Filters({ title = 'Show', filters, value, onPick }) {
  if (!filters.length) return null;
  const total = filters.find((f) => f.id === 'all').count;
  return (
    <div className="cp-side-list" role="group" aria-label={title}>
      <div className="cp-label">{title}</div>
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
    </div>
  );
}
