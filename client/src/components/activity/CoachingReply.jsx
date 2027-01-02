import React from 'react';
import { Card } from 'react-bootstrap';
import { UNAVAILABLE_TEXT } from '../../utils/coaching';

const TITLES = {
  follow_up: 'Something to talk about',
  step_back: 'Take a step back',
  talk: 'Talk it over first',
  review: 'Looking back at this question',
  praise: 'Looking back at this question',
};

/** What the group was told about a question group: one neutral box, no colors, no verdict. */
export default function CoachingReply({ reply, samples = [] }) {
  if (!reply) return null;
  const text = reply.kind === 'unavailable' ? UNAVAILABLE_TEXT : reply.text;
  if (!text) return null;
  const title = TITLES[reply.kind];

  return (
    <Card className="mt-3 border-secondary-subtle" data-coaching-reply={reply.kind} role="status">
      <Card.Body className="py-2 px-3">
        {title && <div className="fw-semibold mb-1">{title}</div>}
        <div style={{ whiteSpace: 'pre-wrap' }}>{text}</div>
        {reply.kind === 'follow_up' && (
          <div className="text-muted small mt-2">
            {reply.forName ? `${reply.forName}, would you start? ` : ''}
            Discuss it together, then press Continue. You don’t need to write anything.
          </div>
        )}
        {samples.length > 0 && (
          <details className="mt-2">
            <summary>One way to think about it</summary>
            {samples.map(({ qid, text: sample }) => (
              <div key={qid} className="mt-2">
                {samples.length > 1 && <strong>{qid}. </strong>}
                <span style={{ whiteSpace: 'pre-wrap' }}>{sample}</span>
              </div>
            ))}
          </details>
        )}
      </Card.Body>
    </Card>
  );
}
