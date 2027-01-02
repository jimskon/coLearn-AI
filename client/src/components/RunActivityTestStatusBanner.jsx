// client/src/components/RunActivityTestStatusBanner.jsx
import React from 'react';
import { Alert, Button } from 'react-bootstrap';
import { formatUtcToLocal, parseUtcDbDatetime } from '../utils/time';

export default function RunActivityTestStatusBanner({
  isTestMode,
  isAssignmentMode = false,
  isPracticeMode = false,
  onPracticeReset = null,
  isResettingPractice = false,
  testWindow,
  testLockState,
  missed = false,
  isStudent,
  submittedAt,
  assignmentDueAt,
  submittedLate = false,
  reviewComplete = false,
  score,
  formatRemainingSeconds,
}) {
  if (!isTestMode && !isAssignmentMode) return null;

  const { lockedBefore, lockedAfter, remainingSeconds } = testLockState || {};
  const earned = Number(score?.earned);
  const possible = Number(score?.max);
  const hasScore = Number.isFinite(earned) && Number.isFinite(possible) && possible > 0;
  const percentage = hasScore ? ((earned / possible) * 100).toFixed(1) : null;

  // Practice tests: take the whole test, submit for a grade with feedback,
  // then optionally clear and retry. Never "pending instructor review".
  if (isPracticeMode) {
    if (!isStudent) return null;
    if (!submittedAt) {
      return (
        <Alert variant="info" className="mt-2">
          <strong>Practice test.</strong> Answer every question, then press{' '}
          <strong>Submit Practice Test</strong> at the bottom to get your score and feedback. You can clear it and try again as many times as you like.
        </Alert>
      );
    }
    return (
      <Alert variant="success" className="mt-2">
        <div>
          <strong>Practice test graded</strong>
          <span className="text-muted"> · {formatUtcToLocal(submittedAt)}</span>
        </div>
        {hasScore ? <div className="mt-1">Score: <strong>{earned}/{possible}</strong> ({percentage}%)</div> : null}
        <div className="small mt-1">Each question below shows what you got right, what you missed, and why.</div>
        {onPracticeReset ? (
          <Button
            size="sm"
            variant="outline-primary"
            className="mt-2"
            onClick={onPracticeReset}
            disabled={isResettingPractice}
          >
            {isResettingPractice ? 'Clearing…' : 'Clear and Retry'}
          </Button>
        ) : null}
      </Alert>
    );
  }

  if (isAssignmentMode) {
    const dueDate = assignmentDueAt ? parseUtcDbDatetime(assignmentDueAt) : null;
    const pastDue = !!dueDate && Date.now() > dueDate.getTime();
    const shouldShow = !!assignmentDueAt || (submittedAt && isStudent);
    if (!shouldShow) return null;

    return (
      <Alert variant={submittedLate || (!submittedAt && pastDue) ? 'warning' : 'info'} className="mt-2">
        {assignmentDueAt ? (
          <div>
            <strong>Due:</strong> {formatUtcToLocal(assignmentDueAt)}
          </div>
        ) : null}
        {!submittedAt && pastDue ? (
          <div className="small mt-1">This assignment is past due. You may still submit, but it will be marked late.</div>
        ) : null}
        {submittedAt && isStudent ? (
          <div className="mt-2">
            <strong>{submittedLate ? 'Submitted late' : 'Submitted on time'}</strong>
            <span className="text-muted"> · {formatUtcToLocal(submittedAt)}</span>
            <div className="mt-2"><strong>{reviewComplete ? 'Reviewed by instructor' : 'Preliminary lab score — pending instructor review'}</strong></div>
            {hasScore ? <div className="mt-1">Score: <strong>{earned}/{possible}</strong> ({percentage}%)</div> : null}
          </div>
        ) : null}
      </Alert>
    );
  }

  return (
    <Alert
      variant={
        lockedAfter || missed
          ? 'secondary'
          : lockedBefore
          ? 'warning'
          : 'info'
      }
      className="mt-2"
    >
      <div>
        <strong>This is a timed test.</strong>
      </div>

      {testWindow && (
        <div className="small mt-1">
          Start:{' '}
          <strong>{testWindow.start.toLocaleString()}</strong>
          &nbsp;–&nbsp;
          End:{' '}
          <strong>{testWindow.end.toLocaleString()}</strong>
        </div>
      )}

      {isStudent && lockedBefore && (
        <div className="small mt-1">
          The test has not started yet. The questions appear here by themselves at the start time, so keep this page open.
        </div>
      )}

      {isStudent &&
        !lockedBefore &&
        !lockedAfter &&
        !missed &&
        remainingSeconds != null && (
          <div className="small mt-1">
            Time remaining:{' '}
            <strong>{formatRemainingSeconds(remainingSeconds)}</strong>
          </div>
        )}

      {isStudent && missed && (
        <div className="small mt-1">
          This test is closed, and you did not take it. Nothing was handed in. If you still need to take it, ask your instructor for another time.
        </div>
      )}

      {isStudent && lockedAfter && (
        <div className="small mt-1">
          The test window is closed
          {submittedAt ? ' and your test has been submitted.' : '.'}
        </div>
      )}

      {isStudent && submittedAt && hasScore && (
        <div className="mt-3 pt-2 border-top">
          <strong>{reviewComplete ? 'Reviewed by instructor' : 'Preliminary score — pending instructor review'}</strong>
          <div className="mt-1">
            Score: <strong>{earned}/{possible}</strong> ({percentage}%)
          </div>
        </div>
      )}
    </Alert>
  );
}
