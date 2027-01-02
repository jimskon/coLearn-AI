import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { Alert, Badge, Button, Spinner } from 'react-bootstrap';
import QuestionScorePanel from '../../components/QuestionScorePanel';
import InfoBubble from '../../components/activity/InfoBubble';
import CoachedQuestion from '../../components/activity/CoachedQuestion';
import { collectInfosForTarget, questionKey } from '../../utils/parseSheet';
import { groupMessage } from '../../utils/coaching';
import htmlText from '../../../../shared/stripHtml.cjs';
import useRuntimeFeatures from '../../hooks/useRuntimeFeatures';
import { shouldShowQuestionGradePreview } from './gradeQuestionPreviewUi';
import { ActivityAiPanel, SplitDivider, collectAiEntries, useSplitPane } from './ActivityAiPanel';

function renderInfoStack(infos, keyPrefix, anchorRef, options = {}) {
  if (!infos?.length) return null;
  const target = options.target || infos[0]?.target;
  const infoBubbleSession = options.infoBubbleSession;
  const bubbleKey = `${keyPrefix}-${target}`;
  const firstInfo = infos[0];

  return (
    <InfoBubble
      key={bubbleKey}
      info={firstInfo}
      showKey={bubbleKey}
      anchorRef={anchorRef}
      placement={options.placement || 'top'}
      infoBubbleSession={infoBubbleSession}
    />
  );
}

function collectGroupInfos(group, target) {
  return collectInfosForTarget([group?.intro, group?.prelude, group?.content], target);
}

const sampleAnswer = (block) => htmlText.stripHtml(block.samples?.[0] || '').trim();

export default function RunActivityWorkspace({
  activityPaused,
  activityEnded = false,
  renderBlocks,
  preamble,
  codeFeedbackShown,
  unansweredShown,
  isInstructor,
  isActive,
  toggleCodeViewMode,
  updateLocalCode,
  existingAnswers,
  fileContents,
  handleUpdateFileContents,
  handleFileChange,
  groups,
  activity,
  isTestMode,
  isAssignmentMode,
  isPracticeMode = false,
  isResettingPractice = false,
  handlePracticeReset,
  isCreatorTestRun,
  isStudent,
  isSubmitted,
  timeExpired,
  testLockState,
  socket,
  instanceId,
  user,
  handleCodeChange,
  baseQidFromResponseKey,
  isObserver,
  isSandbox,
  isCreatorSandbox,
  allowFreeNavigation,
  canEditAnswers,
  canSubmitGroup,
  canSubmitTest,
  canSubmitAssignment,
  canRegradeTests,
  canSaveInstructorScores,
  canGradeQuestionPreview,
  canGradeAllQuestions,
  gradingAllQuestions,
  codeViewMode,
  localCode,
  handleTextChange,
  textFeedbackShown,
  nonLegacyForUI,
  getQuestionScores,
  handleSaveQuestionScores,
  handleSubmit,
  isSubmitting,
  isDemoMode,
  coachingStates = {},
  handleRegradeTest,
  handleMarkTestReviewed,
  overallTestTotals,
  questionGradePreviews,
  gradingQuestionQid,
  handleGradeSingleQuestion,
  handleGradeAllQuestions,
  clearQuestionGradePreview,
  infoBubbleSession,
  suppressStudentTestFeedbackUi = false,
  hideStudentTestSections = false,
  onAiTurnSaved,
  activeStudentName = '',
}) {
  const { features: runtimeFeatures } = useRuntimeFeatures();
  const isTestRunner = isStudent || isCreatorTestRun;
  const isAssessmentMode = isTestMode || isAssignmentMode;
  let globalQuestionCounter = 0;

  // Saved \file blocks: every editable file. Files often sit outside question
  // groups, so every renderBlocks call gets this.
  const savedFiles = {
    // Group runs share one copy that the active student edits; tests and
    // assignments save each student's own copy.
    shared: !isAssessmentMode && !isSandbox,
    editable: isSandbox
      ? canEditAnswers
      : isAssessmentMode
        ? (canEditAnswers && isTestRunner && !isSubmitted && !timeExpired && !testLockState?.lockedBefore)
        : (canEditAnswers && isActive),
    onChange: (responseKey, text) =>
      handleCodeChange(responseKey, text, { socket, baseQidFromResponseKey }),
    isObserver,
    isInstructor,
    codeViewMode,
    localCode,
    onToggleViewMode: toggleCodeViewMode,
    onLocalCodeChange: updateLocalCode,
  };

  // An activity that uses AI anywhere is laid out as a split pane for its whole
  // duration, so the panel does not appear and vanish as the student advances.
  // An activity with no \ai block keeps the single-column layout unchanged.
  const aiEntries = useMemo(() => collectAiEntries(groups), [groups]);
  // Assignments render AI inline beside each question; the split panel is for group activities.
  const useSplitLayout = aiEntries.length > 0 && !isAssignmentMode;
  const split = useSplitPane(useSplitLayout);

  // For inline AI in assignment mode: lock reason shown when the student cannot ask.
  const assignmentAiLockReason = activityEnded
    ? 'This activity has ended. AI help is no longer available.'
    : isSubmitted
    ? 'This assignment has been submitted. The transcript is read only.'
    : (isInstructor || isObserver)
    ? 'Only the student can use the AI assistant.'
    : '';

  const completedGroupCount = Number(activity?.completed_groups ?? 0);
  const previousCompletedGroupCountRef = useRef(completedGroupCount);

  useEffect(() => {
    const previous = previousCompletedGroupCountRef.current;
    previousCompletedGroupCountRef.current = completedGroupCount;

    if (completedGroupCount <= previous) return;
    if (isSandbox || isAssessmentMode) return;

    window.setTimeout(() => {
      // What the group is told on leaving is read before the next questions: the
      // reviews of unfinished work, or the last new word about what was good.
      const left = document.querySelector(`[data-question-group="${completedGroupCount}"]`);
      const review = left?.querySelector('[data-remark="review"]');
      const praise = [...(left?.querySelectorAll('[data-new-remark]') || [])].at(-1)?.querySelector('[data-remark-text]');
      const next = document.querySelector('[data-active-group="true"]');
      (review || praise || next)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
  }, [completedGroupCount, isSandbox, isAssessmentMode]);
  // Instructors see every group, so "current" for them is the student's
  // position, not their own scroll.
  const isGroupRevealed = useCallback(
    (groupIndex) => (
      isSandbox || isAssessmentMode || isInstructor || groupIndex <= completedGroupCount
    ),
    [isSandbox, isAssessmentMode, isInstructor, completedGroupCount]
  );

  const workspaceBody = (
      <div
        aria-disabled={activityPaused ? 'true' : undefined}
        style={activityPaused ? { pointerEvents: 'none', userSelect: 'none' } : undefined}
      >
        {activityEnded && (
          <Alert variant="secondary" className="mb-3">
            <strong>Ended – incomplete.</strong> Everyone left before finishing, so this activity was closed.
            You can review your work and try code in your Local Sandbox, but answers can no longer be changed.
            Ask your instructor if you need it reopened.
          </Alert>
        )}
        {isSandbox && (
          <Alert variant="secondary" className="mb-3">
            {isCreatorSandbox ? 'Creator sandbox' : 'Sandbox'} mode is using the shared activity workspace with local edits only. Creator tools can grade one question at a time or run the whole set of questions.
          </Alert>
        )}

        {isSandbox && isAssessmentMode && canGradeAllQuestions && (
          <div className="d-flex flex-wrap gap-2 align-items-center mb-3">
            <Button
              size="sm"
              variant="outline-primary"
              onClick={handleGradeAllQuestions}
              disabled={gradingAllQuestions || !!gradingQuestionQid}
            >
              {gradingAllQuestions ? <Spinner animation="border" size="sm" className="me-1" /> : null}
              {gradingAllQuestions ? 'Grading All Questions…' : 'Grade All Questions'}
            </Button>
            <span className="text-muted small">Use the per-question button to preview just one item.</span>
          </div>
        )}

        {renderBlocks(preamble, {
          editable: false,
          isActive: false,
          mode: 'run',
          isTestMode,
          codeFeedbackShown,
          unansweredShown,
          isInstructor,
          allowLocalToggle: true,
          isObserver: !isActive,
          codeViewMode,
          onToggleViewMode: toggleCodeViewMode,
          localCode,
          onLocalCodeChange: updateLocalCode,
          prefill: existingAnswers,
          fileContents,
          setFileContents: handleUpdateFileContents,
          onFileChange: handleFileChange,
          savedFiles,
          infoBubbleSession,
          runtimeFeatures,
          activityLanguage: activity?.language || activity?.meta?.language || '',
          suppressStudentTestFeedbackUi,
          hideStudentTestSections,
          suppressAiBlocks: useSplitLayout,
          onAiTurnSaved,
          isSubmitted,
          aiLockReason: assignmentAiLockReason,
        })}

        {groups.map((group, index) => {
          const questionGroupAnchorRef = React.createRef();
          const submitAnchorRef = React.createRef();
          const completedCount = Number(activity?.completed_groups ?? 0);
          const isComplete = index < completedCount;
          const isCurrent = index === completedCount;

          const testEditable =
            canEditAnswers &&
            isAssessmentMode &&
            isTestRunner &&
            !isSubmitted &&
            !timeExpired &&
            !testLockState.lockedBefore;

          const editable = isSandbox
            ? canEditAnswers
            : isAssessmentMode
            ? testEditable
            : (canEditAnswers && isActive && isCurrent && !isComplete);

          // What was said about each question (server/coaching/).
          const coaching = isAssessmentMode ? null : coachingStates[index + 1];
          const isWorking = !isComplete && !coaching?.finished;

          const showGroup =
            isSandbox
              ? true
              : (
            isAssessmentMode
              ? true
              : (isInstructor || isComplete || isCurrent)
              );

          if (!showGroup) return null;

          return (
            <div
              key={`group-${index}`}
              className="mb-4"
              data-active-group={isCurrent ? 'true' : undefined}
              data-question-group={index + 1}
              data-current-group={editable ? 'true' : undefined}
              data-sandbox-group={isSandbox ? String(index) : undefined}
            >
              {group.prelude?.length > 0 &&
                renderBlocks(group.prelude, {
                  editable: false,
                  isActive: false,
                  mode: 'run',
                  isTestMode,
                  prefill: existingAnswers,
                  fileContents,
                  setFileContents: handleUpdateFileContents,
                  onFileChange: handleFileChange,
                  savedFiles,
                  currentGroupIndex: index,
                  codeFeedbackShown,
                  unansweredShown,
                  infoBubbleSession,
                  runtimeFeatures,
                  activityLanguage: activity?.language || activity?.meta?.language || '',
                  suppressStudentTestFeedbackUi,
                  hideStudentTestSections,
                  suppressAiBlocks: useSplitLayout,
                  onAiTurnSaved,
                  isSubmitted,
                  aiLockReason: assignmentAiLockReason,
                })}

              <p ref={questionGroupAnchorRef}>
                <strong>{index + 1}.</strong> {group.intro.content}
              </p>
              {renderInfoStack(
                collectGroupInfos(group, 'questiongroup'),
                `group-${index}-questiongroup`,
                questionGroupAnchorRef,
                { target: 'questiongroup', infoBubbleSession }
              )}

              {group.content.map((block, bIndex) => {
                const renderedBlock = renderBlocks([block], {
                  editable,
                  isActive,
                  mode: 'run',
                  prefill: existingAnswers,
                  currentGroupIndex: index,
                  // Each block is rendered alone, so give free-standing code
                  // blocks their position; otherwise all of them are <group>code1.
                  standaloneCodeStart: 1 + group.content
                    .slice(0, bIndex)
                    .filter((b) => ['python', 'pythonremote', 'pythonturtle', 'cpp'].includes(b?.type) && !b.localOnly)
                    .length,
                  textFeedbackShown,
                  unansweredShown,
                  socket,
                  instanceId,
                  answeredBy: user?.id,
                  fileContents,
                  setFileContents: handleUpdateFileContents,
                  onFileChange: handleFileChange,
                  savedFiles,
                  onCodeChange: (responseKey, code, extra) =>
                    handleCodeChange(responseKey, code, {
                      ...extra,
                      socket,
                      baseQidFromResponseKey,
                    }),
                  codeFeedbackShown,
                  isInstructor,
                  allowLocalToggle: true,
                  isObserver,
                  codeViewMode,
                  onToggleViewMode: toggleCodeViewMode,
                  localCode,
                  onLocalCodeChange: updateLocalCode,
                  onTextChange: (responseKey, value) =>
                    handleTextChange(responseKey, value, {
                      baseQidFromResponseKey,
                      socket,
                    }),
                  infoBubbleSession,
                  runtimeFeatures,
                  isTestMode,
                  suppressStudentTestFeedbackUi,
                  hideStudentTestSections,
                  suppressAiBlocks: useSplitLayout,
                  onAiTurnSaved,
                  isSubmitted,
                  aiLockReason: assignmentAiLockReason,
                });

                if (block.type !== 'question') {
                  return <div key={`group-${index}-block-${bIndex}`}>{renderedBlock}</div>;
                }
                if (!isAssessmentMode) {
                  return (
                    <CoachedQuestion
                      key={`group-${index}-block-${bIndex}`}
                      qid={questionKey(block)}
                      remark={coaching?.questions?.[questionKey(block)]}
                      working={isWorking}
                      sample={sampleAnswer(block)}
                    >
                      {renderedBlock}
                    </CoachedQuestion>
                  );
                }

                const qid = questionKey(block);
                globalQuestionCounter += 1;
                const scores = getQuestionScores(qid, block);

                const allowEdit =
                  canSaveInstructorScores &&
                  isAssessmentMode &&
                  isInstructor &&
                  isSubmitted;
                // Practice tests behave like real tests: scores and feedback
                // appear only after the whole test is submitted.
                const showScorePanel =
                  isAssessmentMode &&
                  isSubmitted &&
                  (isInstructor || isStudent);
                const canGradeQuestionPreviewForBlock = shouldShowQuestionGradePreview({
                  blockType: block.type,
                  canGradeQuestionPreview,
                  isTestMode: isAssessmentMode,
                });
                const questionGradePreview = questionGradePreviews?.[qid];
                const isGradingThisQuestion = gradingQuestionQid === qid;
                const displayNumber = nonLegacyForUI ? qid : globalQuestionCounter;

                return (
                  <div key={`group-${index}-block-${bIndex}`} className="mb-2">
                    {renderedBlock}

                    {canGradeQuestionPreviewForBlock && (
                      <div className="mt-2 d-flex flex-wrap gap-2 align-items-center">
                        <Button
                          size="sm"
                          variant="outline-primary"
                          onClick={() => handleGradeSingleQuestion(qid)}
                          disabled={isGradingThisQuestion}
                        >
                          {isGradingThisQuestion ? 'Grading…' : questionGradePreview ? 'Re-grade Question' : 'Grade This Question'}
                        </Button>
                        {questionGradePreview && (
                          <Button
                            size="sm"
                            variant="outline-secondary"
                            onClick={() => clearQuestionGradePreview(qid)}
                            disabled={isGradingThisQuestion}
                          >
                            Clear Preview
                          </Button>
                        )}
                      </div>
                    )}

                    {questionGradePreview?.status === 'ready' && canGradeQuestionPreviewForBlock && (
                      <Alert variant="info" className="mt-2 mb-0">
                        <div className="fw-semibold mb-1">
                          Question preview grade: {questionGradePreview.earnedTotal}/{questionGradePreview.maxTotal}
                        </div>
                        <div className="small text-muted mb-2">
                          Preview only — this does not save anything to the test attempt.
                          {questionGradePreview.aiTokens ? (
                            <> · AI tokens {questionGradePreview.aiTokens.used ?? '?'} / {questionGradePreview.aiTokens.limit}</>
                          ) : null}
                        </div>
                        {questionGradePreview.rubricSource === 'inferred' ? (
                          <div className="small text-info mb-2">
                            No explicit score bands were found for this question, so the sandbox used a small inferred preview rubric to show a real grading result.
                          </div>
                        ) : null}
                        <div className="mb-1">
                          {questionGradePreview.maxResp > 0 && (
                            <div>
                              <strong>Written:</strong> {questionGradePreview.responseScore}/{questionGradePreview.maxResp}
                              {questionGradePreview.responseFeedback ? (
                                <div className="small mt-1">{questionGradePreview.responseFeedback}</div>
                              ) : null}
                            </div>
                          )}
                          {questionGradePreview.maxRun > 0 && (
                            <div className="mt-1">
                              <strong>Run/output:</strong> {questionGradePreview.runScore}/{questionGradePreview.maxRun}
                              {questionGradePreview.runFeedback ? (
                                <div className="small mt-1">{questionGradePreview.runFeedback}</div>
                              ) : null}
                            </div>
                          )}
                          {questionGradePreview.maxCode > 0 && (
                            <div className="mt-1">
                              <strong>Code:</strong> {questionGradePreview.codeScore}/{questionGradePreview.maxCode}
                              {questionGradePreview.codeFeedback ? (
                                <div className="small mt-1">{questionGradePreview.codeFeedback}</div>
                              ) : null}
                            </div>
                          )}
                        </div>
                      </Alert>
                    )}

                    {questionGradePreview?.status === 'error' && canGradeQuestionPreviewForBlock && (
                      <Alert variant="warning" className="mt-2 mb-0">
                        <strong>Could not grade this question preview.</strong>{' '}
                        {questionGradePreview.error || 'Please try again.'}
                      </Alert>
                    )}

                    {showScorePanel && (
                      <QuestionScorePanel
                        qid={qid}
                        displayNumber={displayNumber}
                        scores={scores}
                        allowEdit={allowEdit}
                        showAiTokens={isInstructor}
                        onSave={handleSaveQuestionScores}
                      />
                    )}
                  </div>
                );
              })}

              {coaching && (isSandbox || isComplete || isCurrent) && (
                <div role="status" style={{ whiteSpace: 'pre-wrap' }}>{groupMessage(coaching, { working: isWorking })}</div>
              )}

              {isSandbox && canSubmitGroup && (
                <div className="mt-2" ref={submitAnchorRef}>
                  {renderInfoStack(
                    collectGroupInfos(group, 'submitbutton'),
                    `group-${index}-submitbutton`,
                    submitAnchorRef,
                    { target: 'submitbutton', infoBubbleSession }
                  )}
                  <Button onClick={() => handleSubmit('check', index)} disabled={isSubmitting}>
                    {isSubmitting ? 'Checking…' : 'Submit Group'}
                  </Button>
                  {!isAssessmentMode && (
                    <Button
                      variant="outline-secondary"
                      className="ms-2"
                      onClick={() => handleSubmit('continue', index)}
                      disabled={isSubmitting}
                    >
                      Continue
                    </Button>
                  )}
                  {coaching?.finished && (
                    <span className="text-muted small ms-2">In class, the group would now go on.</span>
                  )}
                </div>
              )}

              {editable && canSubmitGroup && !isAssessmentMode && !isSandbox && (
                <div className="mt-3">
                  {['up', 'over'].includes(coaching?.stage) && !coaching.finished && (
                    <div className="text-muted small mb-2">
                      The planned time for this question is up. You can continue, or keep improving your answer.
                    </div>
                  )}
                  <Button
                    variant={coaching?.reply?.kind === 'follow_up' ? 'outline-primary' : 'primary'}
                    onClick={() => handleSubmit('check')}
                    disabled={isSubmitting}
                  >
                    {isSubmitting ? (
                      <>
                        <Spinner animation="border" size="sm" className="me-2" />
                        {isDemoMode ? 'Loading...' : 'Reading your work…'}
                      </>
                    ) : isDemoMode ? 'Next' : 'Submit'}
                  </Button>

                  {!isDemoMode && coaching?.canContinue && (
                    <Button
                      variant={coaching.reply?.kind === 'follow_up' ? 'primary' : 'outline-secondary'}
                      className="ms-2"
                      onClick={() => handleSubmit('continue')}
                      disabled={isSubmitting}
                    >
                      Continue
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {canSubmitTest && isTestMode && !isSandbox && isTestRunner && timeExpired && !isSubmitted && (
          <Alert variant="warning" className="mt-3">
            <div className="d-flex justify-content-between align-items-center">
              <div>
                <strong>Time is up.</strong> Your test is now locked. Press Submit to record your answers.
              </div>
              <Button onClick={() => handleSubmit()} disabled={isSubmitting}>
                {isSubmitting ? 'Submitting…' : 'Submit Test'}
              </Button>
            </div>
          </Alert>
        )}

        {canSubmitTest && isTestMode && !isSandbox && isTestRunner && !timeExpired && !isSubmitted && (
          <div className="mt-3">
            <Button onClick={() => handleSubmit()} disabled={isSubmitting}>
              {isSubmitting ? (
                <>
                  <Spinner animation="border" size="sm" className="me-2" />
                  Submitting...
                </>
              ) : (
                'Submit Test'
              )}
            </Button>
          </div>
        )}

        {canSubmitAssignment && isPracticeMode && !isSandbox && isStudent && !isSubmitted && (
          <div className="mt-3">
            <Button onClick={() => handleSubmit()} disabled={isSubmitting}>
              {isSubmitting ? <><Spinner animation="border" size="sm" className="me-2" />Grading…</> : 'Submit Practice Test'}
            </Button>
            <span className="text-muted small ms-2">
              Grades the whole test. You'll see your score and feedback on every question, and you can clear it and try again.
            </span>
          </div>
        )}

        {isPracticeMode && !isSandbox && isStudent && isSubmitted && (
          <Alert variant="info" className="mt-3">
            {overallTestTotals.max > 0 && (
              <div className="mb-2">
                Practice test score:{' '}
                <strong>{overallTestTotals.earned}/{overallTestTotals.max}</strong>{' '}
                ({((overallTestTotals.earned / overallTestTotals.max) * 100).toFixed(1)}%)
              </div>
            )}
            <Button
              variant="outline-primary"
              onClick={() => handlePracticeReset?.()}
              disabled={isResettingPractice}
            >
              {isResettingPractice ? <><Spinner animation="border" size="sm" className="me-2" />Clearing…</> : 'Clear and Retry'}
            </Button>
            <span className="text-muted small ms-2">Erases your answers and score so you can take the practice test again.</span>
          </Alert>
        )}

        {canSubmitAssignment && isAssignmentMode && !isPracticeMode && !isSandbox && isStudent && !isSubmitted && (
          <div className="mt-3">
            <Button onClick={() => handleSubmit()} disabled={isSubmitting}>
              {isSubmitting ? <><Spinner animation="border" size="sm" className="me-2" />Submitting…</> : 'Submit Lab'}
            </Button>
            <span className="text-muted small ms-2">This records your final draft for preliminary grading and instructor review.</span>
          </div>
        )}

        {canRegradeTests && isAssessmentMode && isInstructor && !isSandbox && isSubmitted && (
          <div className="mt-3 d-flex align-items-center gap-2 flex-wrap">
            <Button
              variant="warning"
              onClick={() => handleRegradeTest()}
              disabled={isSubmitting}
            >
              {isSubmitting ? 'Regrading…' : isAssignmentMode ? 'Regrade Lab' : 'Regrade Test'}
            </Button>
            {!Number(activity?.review_complete) && (
              <Button
                variant="success"
                onClick={handleMarkTestReviewed}
                disabled={isSubmitting}
              >
                Mark as Reviewed
              </Button>
            )}
            {Number(activity?.review_complete) ? (
              <Badge bg="primary" className="fs-6">Reviewed</Badge>
            ) : activity?.graded_at ? (
              <Badge bg="info" className="fs-6">Graded</Badge>
            ) : null}
          </div>
        )}

        {groups.length > 0 && Number(activity?.completed_groups ?? 0) >= groups.length && (
          <Alert variant="success" className="mt-3">
            Activity is complete! Review your responses above.
          </Alert>
        )}

        {isAssessmentMode && !isPracticeMode && !isSandbox && isSubmitted && overallTestTotals.max === 0 && isInstructor && (
          <Alert variant="warning" className="mt-3">
            There is no score: this {isAssignmentMode ? 'lab' : 'test'} was graded out of 0 points. Points come from
            the <code>\score</code> blocks of its questions.
          </Alert>
        )}

        {isAssessmentMode && !isPracticeMode && !isSandbox && overallTestTotals.max > 0 && isInstructor && (
          <Alert variant="info" className="mt-3">
            <strong>{Number(activity?.review_complete) ? 'Reviewed by instructor' : 'Preliminary score — pending instructor review'}</strong>
            <br />
            Overall {isAssignmentMode ? 'lab' : 'test'} score:{' '}
            <strong>
              {overallTestTotals.earned}/{overallTestTotals.max}
            </strong>{' '}
            (
            {(
              (overallTestTotals.earned / overallTestTotals.max) *
              100
            ).toFixed(1)}
            %)
          </Alert>
        )}
      </div>
  );

  const pausedOverlay = activityPaused ? (
    <div
      className="d-flex align-items-center justify-content-center"
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 20,
        background: 'rgba(255,255,255,0.45)',
        backdropFilter: 'grayscale(0.15)',
      }}
    >
      <div className="px-3 py-2 rounded border bg-light text-muted fw-semibold shadow-sm">
        Paused
      </div>
    </div>
  ) : null;

  if (!useSplitLayout) {
    return (
      <div style={{ position: 'relative' }}>
        {pausedOverlay}
        {workspaceBody}
      </div>
    );
  }

  // Split layout. The activity column scrolls with the page as it always has;
  // the divider and the AI panel are sticky so the transcript stays in view
  // while the student works down the activity.
  const stickyStyle = {
    position: 'sticky',
    top: 80,
    height: 'calc(100vh - 100px)',
    alignSelf: 'flex-start',
  };

  return (
    <div style={{ position: 'relative' }}>
      {pausedOverlay}
      <div ref={split.containerRef} className="d-flex align-items-start">
        <div style={{ flex: `0 0 ${split.pct}%`, minWidth: 0, paddingRight: 12 }}>
          {workspaceBody}
        </div>

        <div style={stickyStyle} className="d-flex">
          <SplitDivider
            pct={split.pct}
            dragging={split.dragging}
            onStart={() => split.setDragging(true)}
            onKeyDown={split.handleKeyDown}
          />
        </div>

        <div
          className="border rounded bg-white ms-2"
          style={{ ...stickyStyle, flex: '1 1 auto', minWidth: 0, overflow: 'hidden' }}
        >
          <ActivityAiPanel
            entries={aiEntries}
            currentGroupIndex={completedGroupCount}
            isRevealed={isGroupRevealed}
            isActive={isActive}
            isObserver={isObserver}
            isInstructor={isInstructor}
            isSubmitted={isSubmitted}
            isEnded={activityEnded}
            activityLanguage={activity?.language || activity?.meta?.language || ''}
            instanceId={instanceId}
            userId={user?.id}
            existingAnswers={existingAnswers}
            onAiTurnSaved={onAiTurnSaved}
            activeStudentName={activeStudentName}
          />
        </div>
      </div>
    </div>
  );
}
