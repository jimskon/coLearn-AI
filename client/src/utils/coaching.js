// Coaching of group activities (server/coaching/): what the run page sends and
// saves. Pure functions, no React.

// The page leaves a question group on its own only after this pause in typing...
export const TYPING_PAUSE_MS = 10 * 1000;
// ...and this long after asking the group to fill in a blank answer.
export const BLANK_ANSWER_MS = 60 * 1000;
const RETRY_MS = 30 * 1000;

export const UNAVAILABLE_TEXT =
  'Your answer is saved, but it could not be reviewed just now. You can go on when you are ready; your teacher can look at it later.';

export function groupQuestions(group) {
  return [group?.intro, ...(group?.content || [])].filter((block) => block?.type === 'question');
}

/** The section of a question group, for the server's clock: how many groups share its minutes. */
export function sectionPlan(groups, index) {
  const section = groups?.[index]?.section;
  if (!section?.key) return { sectionKey: null, sectionMinutes: null, groupsInSection: 1, indexInSection: 0 };
  const members = groups
    .map((group, i) => ({ group, i }))
    .filter(({ group, i }) => group?.section?.key === section.key && (i === index || groupQuestions(group).length > 0));
  return {
    sectionKey: section.key,
    sectionMinutes: section.minutes || null,
    groupsInSection: members.length,
    indexInSection: members.findIndex(({ i }) => i === index),
  };
}

/** Is it time for the page to take the group on to the next question group? */
export function shouldMoveOn({ stage, finished, busy, now, lastInputAt = 0, blankAskedAt = null, lastTryAt = 0 }) {
  if (stage !== 'over' || finished || busy) return false;
  if (now - lastInputAt < TYPING_PAUSE_MS || now - lastTryAt < RETRY_MS) return false;
  return !blankAskedAt || now - blankAskedAt >= BLANK_ANSWER_MS;
}

/**
 * The rows saved beside the answers. `questions`: { qid, kind, coached }, where
 * coached is false for a survey or a question the author keeps from the AI.
 * What was said about a question is kept with it for the history and the exports,
 * and marked AF "group" because the page shows it from the coaching state.
 */
export function coachingMarks(questions, { advance, open = {}, remarks = {} }) {
  const answers = {};
  const unanswered = [];

  for (const { qid, kind, coached } of questions) {
    const isOpen = coached ? open[qid] : false; // undefined: could not be reviewed
    const passed = isOpen === false;
    answers[`${qid}S`] = passed && (advance || !coached) ? 'complete' : 'inprogress';
    const said = isOpen === undefined ? '' : remarks[qid]?.text || '';
    answers[`${qid}F1`] = said;
    answers[`${qid}AF`] = said ? 'group' : 'resolved';
    if (kind === 'code') {
      answers[`${qid}CodeFeedback`] = '';
      answers[`${qid}CodeAccepted`] = passed ? 'true' : 'false';
    } else {
      answers[`${qid}FM`] = passed ? 'accepted' : isOpen ? 'needsRevision' : '';
    }
    if (isOpen) unanswered.push(`${qid} (${kind === 'code' ? 'needs revision' : 'AI'})`);
    else if (!passed) unanswered.push(`${qid} (evaluation error)`);
  }
  return { answers, unanswered };
}

const inWords = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`);

/** Where the group stands, in one line: "1a is done. Take another look at 1b and 1c." */
export function whereTheyStand(remarks = {}) {
  const qids = Object.keys(remarks);
  const open = qids.filter((qid) => remarks[qid].open);
  if (!open.length) return '';
  const done = qids.filter((qid) => !remarks[qid].open);
  return [
    done.length ? `${inWords(done)} ${done.length === 1 ? 'is' : 'are'} done.` : '',
    `Take another look at ${inWords(open)}.`,
  ].filter(Boolean).join(' ');
}

/** The line below a question group. Groups coached before 2.17 have one reply for all questions. */
export function groupMessage({ reply, questions = {} }, { working }) {
  if (reply?.kind === 'unavailable') return UNAVAILABLE_TEXT;
  if (!Object.keys(questions).length) return reply?.text || '';
  return working ? whereTheyStand(questions) : '';
}

/** The author's settings that go with every check. */
export function authorSettings(activity) {
  return {
    context: { activity: activity?.activitycontext || '', level: activity?.studentlevel || '' },
    activityGuidance: activity?.aicodeguidance || '',
    activityAiMode: activity?.meta?.aiMode || '',
    language: activity?.language || activity?.meta?.language || '',
  };
}

/** What the server needs to know about one question. */
export function questionForCheck(block, { qid, questionText, kind, answer, output = '', codeContext = '', codeChanged = false, files = [] }) {
  return {
    qid,
    kind,
    questionText,
    answer,
    output,
    codeContext,
    codeChanged, // the code beside a text answer is the group's own work
    files,
    sample: block.samples?.[0] || '',
    guidance: [block.feedback?.[0], block.followups?.[0]].filter(Boolean).join('\n'),
    responseMode: block.responseMode || 'answer',
    aiMode: block.aiMode || '',
  };
}
