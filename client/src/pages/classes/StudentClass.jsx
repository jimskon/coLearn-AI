import React, { useState } from 'react';
import { studentCard, workTab, KIND_LABELS } from '../../utils/classPages';
import ActivityCard, { Filters, inUnit, Side, unitFilters, UnitSections } from './ActivityCard';

function CardList({ items, units, onOpen, busyId }) {
  return <UnitSections items={items} units={units}>{({ activity, card }) => (
    <ActivityCard key={activity.activity_id} title={activity.title} card={card}>
      {card.action && (
        <button
          type="button"
          className={card.action.how === 'demo' ? 'cp-btn' : 'cp-btn cp-btn-main'}
          disabled={busyId === activity.activity_id}
          onClick={() => onOpen(activity, card.action.how)}
        >
          {card.action.label}
        </button>
      )}
    </ActivityCard>
  )}</UnitSections>;
}

function DoneList({ items, onOpen }) {
  return (
    <div className="cp-list">
      {items.map(({ activity, card }) => (
        <div key={activity.activity_id} className="cp-list-row">
          <span className={`cp-tag cp-tag-${card.kind}`}>{KIND_LABELS[card.kind]}</span>
          <span className="cp-grow cp-strong">{activity.title}</span>
          <span className="cp-muted">{card.outcome}</span>
          {card.action && (
            <button type="button" className="cp-btn" onClick={() => onOpen(activity, card.action.how)}>
              {card.action.label}<span className="visually-hidden"> {activity.title}</span>
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function Grades({ items, onOpen }) {
  const graded = items.filter(({ card }) => card.kind === 'test' || card.kind === 'assignment');
  if (!graded.length) return <p className="cp-empty">Quizzes, tests and assignments will be listed here.</p>;
  return (
    <div className="cp-list" style={{ overflowX: 'auto' }}>
      <table className="cp-table">
        <thead><tr><th scope="col">Item</th><th scope="col">Type</th><th scope="col">Score</th><th scope="col">Your work</th></tr></thead>
        <tbody>
          {graded.map(({ activity, card }) => (
            <tr key={activity.activity_id}>
              <th scope="row" className="cp-strong">{activity.title}</th>
              <td>{KIND_LABELS[card.kind]}</td>
              <td>
                {activity.run?.score
                  ? (
                    <>
                      <span className="cp-strong">{activity.run.score.earned} / {activity.run.score.possible}</span>
                      {!activity.run.reviewed && <span className="cp-muted"> preliminary</span>}
                    </>
                  )
                  : <span className="cp-muted">{card.outcome || 'Not submitted'}</span>}
              </td>
              <td>
                {card.done && card.action
                  ? <button type="button" className="cp-btn" onClick={() => onOpen(activity, card.action.how)}>Review</button>
                  : <span className="cp-muted">After you submit</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A class as its students see it. */
export default function StudentClass({ course, activities, units, tab, onOpen, busyId }) {
  const [show, setShow] = useState('all');
  const [unit, setUnit] = useState('all');
  const all = activities.map((activity) => ({ activity, card: studentCard(activity, { demoClass: course.demo }) }));

  if (tab === 'grades') {
    return (
      <main className="cp-main">
        <h1 className="cp-title">Grades</h1>
        <p className="cp-muted mb-0">A score is preliminary until your instructor has reviewed your work, and can still change.</p>
        <Grades items={all} onOpen={onOpen} />
      </main>
    );
  }

  const { label, many, kinds } = workTab(tab);
  const onTab = all.filter(({ card }) => kinds.includes(card.kind));
  const items = onTab.filter(inUnit(unit));
  const todo = items.filter(({ card }) => !card.done);
  const done = items.filter(({ card }) => card.done);

  return (
    <>
      <Side>
        <Filters title="Units" value={unit} onPick={setUnit} filters={unitFilters(onTab, units)} />
        <Filters
          value={show}
          onPick={setShow}
          filters={[
            { id: 'all', label: 'Everything', count: items.length },
            { id: 'todo', label: 'To do', count: todo.length },
            { id: 'done', label: 'Done', count: done.length },
          ]}
        />
      </Side>
      <main className="cp-main">
        <h1 className="cp-title">{label}</h1>
        {items.length === 0 && <p className="cp-empty">There are no {many} for you yet. They appear here when your instructor opens them.</p>}
        {show !== 'done' && todo.length === 0 && items.length > 0 && <p className="cp-empty">Nothing to do right now.</p>}
        {show !== 'done' && <CardList items={todo} units={units} onOpen={onOpen} busyId={busyId} />}
        {show !== 'todo' && done.length > 0 && (
          <>
            <h2 className="cp-label mt-3 mb-0">Done</h2>
            <DoneList items={done} onOpen={onOpen} />
          </>
        )}
      </main>
    </>
  );
}
