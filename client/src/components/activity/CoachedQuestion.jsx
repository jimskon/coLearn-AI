import React from 'react';

/**
 * A question of a group activity with what the group was told about it
 * (server/coaching/rules.js). Only a question that needs work is highlighted.
 *
 *   remark   { kind, text, open, isNew, earlier, forName }, or nothing yet
 *   working  the group is still on this question group
 *   sample   the author's sample answer, offered beside the review
 *
 * The question keeps its place in here with and without a remark: moving it would
 * reset its code boxes.
 */
export default function CoachedQuestion({ qid, remark, working, sample = '', children }) {
  const { kind, text, open, isNew, forName, earlier = [] } = remark || {};
  const needsWork = !!open && working;

  return (
    <div
      className={needsWork ? 'border border-warning rounded-3 bg-warning-subtle p-3 mb-3' : remark ? 'mb-3' : undefined}
      data-coached-question={qid}
      data-remark={needsWork ? 'work' : kind}
      data-new-remark={isNew ? 'true' : undefined}
    >
      {needsWork && <span className="float-end ms-3 fw-semibold text-warning-emphasis">Work on this one</span>}
      {remark && !open && <span className="float-end ms-3 text-muted">✓ Done</span>}
      {children}
      <div role="status" data-remark-text>
        {text && (
          <>
            {kind === 'follow_up' && <div className="fw-semibold">Something to talk about</div>}
            {kind === 'review' && <div className="fw-semibold">Looking back</div>}
            <div style={{ whiteSpace: 'pre-wrap' }}>{text}</div>
          </>
        )}
      </div>
      {text && kind === 'follow_up' && working && (
        <div className="text-muted small mt-1">
          {forName ? `${forName}, would you start? ` : ''}
          Discuss it together, then press Continue. You don’t need to write anything.
        </div>
      )}
      {kind === 'review' && sample && (
        <details className="mt-2">
          <summary>One way to think about it</summary>
          <div className="mt-1" style={{ whiteSpace: 'pre-wrap' }}>{sample}</div>
        </details>
      )}
      {earlier.length > 0 && (
        <details className="mt-2 text-muted small">
          <summary>{earlier.length === 1 ? 'Earlier note' : `${earlier.length} earlier notes`}</summary>
          {earlier.map((text, i) => (
            <div key={i} className="mt-1" style={{ whiteSpace: 'pre-wrap' }}>{text}</div>
          ))}
        </details>
      )}
    </div>
  );
}
