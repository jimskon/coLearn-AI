import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Dropdown } from 'react-bootstrap';
import { EyeFill, EyeSlashFill, ThreeDots } from 'react-bootstrap-icons';
import { classPath, staffCard, workTab, KIND_LABELS } from '../../utils/classPages';
import ActivityCard, { Filters, inUnit, Side, unitFilters, UnitSections } from './ActivityCard';

const FILTERS = {
  all: () => true,
  ready: ({ card }) => card.ready || card.open,
  unset: ({ card }) => !card.ready && !card.open,
  review: ({ card }) => card.toReview > 0,
  hidden: ({ activity }) => activity.hidden,
};

/** One tab of a class's work as the instructor sees it. */
export default function StaffClass({ course, activities, units, tab, canAuthor, onOpen, onHide, onCopyLink, busyId }) {
  const [show, setShow] = useState('all');
  const [unit, setUnit] = useState('all');
  const { label, one, many, kinds: tabKinds } = workTab(tab);
  const all = activities
    .map((activity) => ({ activity, card: staffCard(activity, course.id, { canManage: course.can_manage }) }))
    .filter(({ card }) => tabKinds.includes(card.kind));
  const items = all.filter(inUnit(unit));
  const kinds = [...new Set(items.map(({ card }) => card.kind))];
  const pick = FILTERS[show] || (({ card }) => card.kind === show);
  const shown = items.filter(pick);
  const count = (id) => items.filter(FILTERS[id]).length;

  return (
    <>
      <Side>
        <Filters title="Units" value={unit} onPick={setUnit} filters={unitFilters(all, units)} />
        <Filters
          value={show}
          onPick={setShow}
          filters={[
            { id: 'all', label: 'Everything', count: items.length },
            { id: 'ready', label: 'Set up', count: count('ready') },
            { id: 'unset', label: 'Not set up', count: count('unset') },
            { id: 'review', label: 'To review', count: count('review') },
            { id: 'hidden', label: 'Hidden', count: count('hidden') },
            ...(kinds.length > 1 ? kinds.map((k) => ({
              id: k, label: KIND_LABELS[k], count: items.filter(({ card }) => card.kind === k).length,
            })) : []),
          ]}
        />
      </Side>
      <main className="cp-main">
        <div className="cp-main-top">
          <h1 className="cp-title cp-grow">{label}</h1>
          {canAuthor && course.class_id && (
            <>
              <Link className="cp-btn" to={`/class/${course.class_id}`} title={`All activities of ${course.class_name}`}>Library</Link>
              <Link className="cp-btn cp-btn-main" to={`/class/${course.class_id}/create`}>{`New ${one}`}</Link>
            </>
          )}
        </div>
        {items.length === 0 && (
          <p className="cp-empty">
            {course.class_name ? `There are no ${many} in ${course.class_name} yet.` : 'This class has no library of activities.'}
          </p>
        )}
        {items.length > 0 && shown.length === 0 && <p className="cp-empty">Nothing to show here now.</p>}
        <UnitSections items={shown} units={units}>{({ activity, card }) => (
          <ActivityCard
            key={activity.activity_id}
            title={activity.title}
            card={card}
            hidden={activity.hidden}
            off={activity.hidden || (!card.ready && !card.open)}
          >
            {!card.main ? null : card.main.to
              ? <Link className={card.ready ? 'cp-btn cp-btn-main' : 'cp-btn'} to={card.main.to} state={{ courseName: course.name }}>{card.main.label}</Link>
              : (
                <button
                  type="button"
                  className="cp-btn"
                  disabled={busyId === activity.activity_id}
                  onClick={() => onOpen(activity, card.main.how)}
                >
                  {card.main.label}
                </button>
              )}
            <div className="cp-row">
              {canAuthor && <Link className="cp-btn cp-grow" to={`/editor/${activity.activity_id}`}>Edit</Link>}
              {course.can_manage && <button
                type="button"
                className="cp-btn cp-btn-icon"
                disabled={busyId === activity.activity_id}
                aria-label={activity.hidden ? `Show ${activity.title} to students` : `Hide ${activity.title} from students`}
                title={activity.hidden
                  ? 'Hidden from students. Click to show it.'
                  : `Students can see it${card.ready || card.open ? '' : ' once it is set up'}. Click to hide it.`}
                onClick={() => onHide(activity)}
              >
                {activity.hidden ? <EyeSlashFill size={18} /> : <EyeFill size={18} />}
              </button>}
              <Dropdown align="end">
                <Dropdown.Toggle as="button" type="button" className="cp-btn cp-btn-icon" aria-label={`More for ${activity.title}`} id={`more-${activity.activity_id}`}>
                  <ThreeDots size={18} />
                </Dropdown.Toggle>
                <Dropdown.Menu>
                  <Dropdown.Item as={Link} to={`/preview/${activity.activity_id}?returnTo=${encodeURIComponent(classPath(course.id, tab))}`}>
                    Preview
                  </Dropdown.Item>
                  {course.can_manage && <Dropdown.Item as={Link} to={`${classPath(course.id, 'schedule')}#item-${activity.activity_id}`}>Unit and dates</Dropdown.Item>}
                  <Dropdown.Item as="button" type="button" onClick={() => onCopyLink(activity)}>Copy student link</Dropdown.Item>
                </Dropdown.Menu>
              </Dropdown>
            </div>
          </ActivityCard>
        )}</UnitSections>
      </main>
    </>
  );
}
