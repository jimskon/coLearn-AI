import React, { useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { ArrowDown, ArrowUp, EyeFill, EyeSlashFill, Trash } from 'react-bootstrap-icons';
import { byUnit, KIND_LABELS, kindOf, moved } from '../../utils/classPages';
import { utcToLocalInputValue } from '../../utils/time';

/** An input that saves when you leave it or press Enter, and goes back to the old value if that fails. */
function SavedInput({ value, onSave, ...props }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const save = async (e) => {
    // A date that is only half typed reads as empty; it must not clear the old one.
    if (e.target.validity.badInput) { e.target.value = value; setDraft(value); return; }
    if (String(draft) !== String(value) && !(await onSave(draft))) setDraft(value);
  };
  return (
    <input
      {...props}
      className="cp-input"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
    />
  );
}

function IconButton({ label, children, ...props }) {
  return <button type="button" className="cp-btn cp-btn-icon" aria-label={label} title={label} {...props}>{children}</button>;
}

function Item({ activity, units, first, last, marked, busy, onChange, onMove }) {
  const { title, hidden } = activity;
  const kind = kindOf(activity);
  const row = useRef(null);
  useEffect(() => { if (marked) row.current?.scrollIntoView({ block: 'center' }); }, [marked]);
  const date = (field, label) => (
    <label className="cp-field">
      <span>{label}</span>
      <SavedInput
        type="datetime-local"
        aria-label={`${title}: ${label.toLowerCase()}`}
        value={utcToLocalInputValue(activity[field])}
        onSave={(v) => onChange(activity, { [field]: v ? new Date(v).toISOString() : null })}
      />
    </label>
  );

  return (
    <li ref={row} className={marked ? 'cp-plan-row cp-plan-marked' : 'cp-plan-row'}>
      <div className="cp-plan-title">
        <span className={`cp-tag cp-tag-${kind}`}>{KIND_LABELS[kind]}</span>
        <span className="cp-strong">{title}</span>
        {!activity.has_groups && kind !== 'demo' && <span className="cp-muted">Not set up yet</span>}
        {activity.own_dates > 0 && <span className="cp-muted">{activity.own_dates} with their own dates</span>}
      </div>
      <label className="cp-field">
        <span>Unit</span>
        <select
          className="cp-input"
          aria-label={`${title}: unit`}
          value={activity.unit_id ?? ''}
          disabled={busy}
          onChange={(e) => onChange(activity, { unit_id: e.target.value ? Number(e.target.value) : null })}
        >
          <option value="">None</option>
          {units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
      </label>
      {date('opens_at', 'Opens')}
      {activity.activity_type === 'assignment' && date('due_at', 'Due')}
      {activity.activity_type === 'test' && (
        <label className="cp-field cp-field-short">
          <span>Minutes</span>
          <SavedInput
            type="number"
            min="1"
            aria-label={`${title}: time limit in minutes`}
            value={activity.minutes ?? ''}
            onSave={(v) => onChange(activity, { minutes: v === '' ? null : Number(v) })}
          />
        </label>
      )}
      <div className="cp-row cp-plan-buttons">
        <IconButton label={`Move ${title} up`} disabled={first || busy} onClick={() => onMove(activity, -1)}><ArrowUp size={16} /></IconButton>
        <IconButton label={`Move ${title} down`} disabled={last || busy} onClick={() => onMove(activity, 1)}><ArrowDown size={16} /></IconButton>
        <IconButton
          label={hidden ? `Hidden from students. Show ${title}` : `Students can see this once it is set up. Hide ${title}`}
          disabled={busy}
          onClick={() => onChange(activity, { hidden: !hidden })}
        >
          {hidden ? <EyeSlashFill size={18} /> : <EyeFill size={18} />}
        </IconButton>
      </div>
    </li>
  );
}

/** The class's units, and when each of its activities can be seen, opens and is due. */
export default function ClassSchedule({ units, activities, canEdit, save, busy }) {
  const [name, setName] = useState('');
  const marked = Number(useLocation().hash.replace('#item-', ''));

  const changeItem = (activity, change) => save('PUT', `/activities/${activity.activity_id}/settings`, change);
  const orderUnits = (unit, by) => save('PUT', '/units', { unit_ids: moved(units.map((u) => u.id), unit.id, by) });
  const orderItems = (unit, items, activity, by) => save('PUT', '/item-order', {
    unit_id: unit?.id ?? null,
    activity_ids: moved(items.map((a) => a.activity_id), activity.activity_id, by),
  });
  const addUnit = async (e) => {
    e.preventDefault();
    if (name.trim() && await save('POST', '/units', { name })) setName('');
  };
  const deleteUnit = (unit, items) => {
    if (items.length && !window.confirm(`Delete the unit “${unit.name}”? Its activities stay in the class, without a unit.`)) return;
    save('DELETE', `/units/${unit.id}`);
  };

  if (!canEdit) return <p className="cp-empty">The schedule cannot be changed in a demo.</p>;
  return (
    <main className="cp-main">
      <div>
        <h1 className="cp-title">Schedule</h1>
        <p className="cp-muted mb-0">
          Group the class’s work into units and set the dates, even before it is set up. Changes are saved as you make them.
          Times are in your own time zone.
        </p>
      </div>
      <form className="cp-row cp-plan-add" onSubmit={addUnit}>
        <input className="cp-input" aria-label="Name of a new unit" placeholder="New unit, such as Week 1" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="cp-btn cp-btn-main" disabled={!name.trim() || busy}>Add unit</button>
      </form>
      {byUnit(activities, units, { empty: true }).map(({ unit, items }) => {
        const at = units.indexOf(unit);
        return (
          <section key={unit?.id ?? 'none'} className="cp-list" aria-label={unit?.name || 'Without a unit'}>
            <div className="cp-plan-head">
              {unit ? (
                <>
                  <SavedInput
                    aria-label={`Name of the unit ${unit.name}`}
                    maxLength={120}
                    value={unit.name}
                    onSave={(v) => save('PUT', `/units/${unit.id}`, { name: v })}
                  />
                  <div className="cp-row">
                    <IconButton label={`Move the unit ${unit.name} up`} disabled={at === 0 || busy} onClick={() => orderUnits(unit, -1)}><ArrowUp size={16} /></IconButton>
                    <IconButton label={`Move the unit ${unit.name} down`} disabled={at === units.length - 1 || busy} onClick={() => orderUnits(unit, 1)}><ArrowDown size={16} /></IconButton>
                    <IconButton label={`Delete the unit ${unit.name}`} disabled={busy} onClick={() => deleteUnit(unit, items)}><Trash size={16} /></IconButton>
                  </div>
                </>
              ) : <h2 className="cp-label m-0">{units.length ? 'Without a unit' : 'All activities'}</h2>}
            </div>
            {items.length === 0 && <p className="cp-muted cp-plan-none">Nothing here yet. Choose this unit for an activity below.</p>}
            <ul className="cp-plan">
              {items.map((activity, i) => (
                <Item
                  key={activity.activity_id}
                  activity={activity}
                  units={units}
                  first={i === 0}
                  last={i === items.length - 1}
                  marked={activity.activity_id === marked}
                  busy={busy}
                  onChange={changeItem}
                  onMove={(a, by) => orderItems(unit, items, a, by)}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </main>
  );
}
