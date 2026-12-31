import activityGrammar from '../../../shared/activityGrammar.cjs';

const SUPPORTED_SCORE_TYPES = new Set(['response', 'code', 'output']);

export function normalizeScoreType(rawType = '') {
  return String(rawType || '').trim().toLowerCase();
}

export function isSupportedScoreType(rawType = '') {
  return SUPPORTED_SCORE_TYPES.has(normalizeScoreType(rawType));
}

/** `rubric` is null while the block is still open (see scoreCommand). */
export function parseScoreCommand(trimmedLine = '') {
  const score = activityGrammar.scoreCommand(trimmedLine);
  return score && { ...score, supported: isSupportedScoreType(score.type) };
}

export function getUnsupportedScoreTypeMessage(scoreTypeRaw = '') {
  const scoreType = normalizeScoreType(scoreTypeRaw);
  if (!scoreType) {
    return 'Unsupported \\score type. Use response, code, or output.';
  }

  if (scoreType === 'choice') {
    return 'Unsupported \\score type "choice". Multiple-choice questions should use \\score{points,response}.';
  }

  return `Unsupported \\score type "${scoreType}". Use response, code, or output.`;
}

export function getMultipleChoiceTestModeIssueMessage({
  isTest,
  hasMultipleChoice,
  correctAnswer,
  hasResponseScore,
  hasChoiceScores,
}) {
  if (!isTest || !hasMultipleChoice) {
    return null;
  }

  const answer = String(correctAnswer || '').trim();
  if (hasChoiceScores) {
    if (hasResponseScore) {
      return 'Multiple-choice questions with per-choice points cannot also use \\score{points,response}. Remove the response score block.';
    }
    return null;
  }

  if (!answer) {
    if (!hasResponseScore) return null;
    return 'A scored multiple-choice question needs per-choice points or a correct answer inside \\multiplechoice{...}.';
  }

  if (!hasResponseScore) {
    return 'Multiple-choice questions in test mode must include an explicit \\score{points,response} rubric block.';
  }

  return null;
}
