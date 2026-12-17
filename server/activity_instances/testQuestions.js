'use strict';

// Reads a test's markup the way grading and answer-key redaction need it.
// Kept apart from the controller so it can be unit-tested without the DB or AI.
const { parseScoreSpec } = require('./scoreSpec');
const { collapseBracedCommands } = require('../../shared/collapseBracedCommands.cjs');
const { outlineActivity } = require('../../shared/questionEngine.cjs');
const { questionOpen } = require('../../shared/activityGrammar.cjs');

function parseTestQuestionsFromLines(lines) {
  const questions = [];
  let currentQuestion = null;
  let currentMultipleChoice = null;

  const finishMultipleChoice = () => {
    if (!currentQuestion || !currentMultipleChoice) return;
    const selectionMode = currentMultipleChoice.selectionMode === 'multiple' ? 'multiple' : 'single';
    const correctAnswer = selectionMode === 'multiple'
      ? ''
      : String(currentMultipleChoice.correctAnswer || '').trim();
    const choices = Array.isArray(currentMultipleChoice.choices)
      ? currentMultipleChoice.choices
          .map((choice) => ({
            value: String(choice?.value ?? '').trim(),
            content: String(choice?.content ?? '').trim(),
            points: Number.isInteger(choice?.points) ? choice.points : null,
          }))
          .filter((choice) => !!choice.value)
      : [];

    const hasChoiceScores = choices.some((choice) => choice.points !== null);
    currentQuestion.multipleChoice = {
      correctAnswer,
      selectionMode,
      choices,
      hasChoiceScores,
      maxChoicePoints: hasChoiceScores
        ? Math.max(0, ...choices.map((choice) => Number(choice.points) || 0))
        : 0,
    };
    currentMultipleChoice = null;
  };

  const finishQuestion = () => {
    if (!currentQuestion) return;
    if (currentMultipleChoice) finishMultipleChoice();
    currentQuestion.questionText = String(currentQuestion.questionText || '').trim();
    if (currentQuestion.multipleChoice?.hasChoiceScores && !currentQuestion.scores?.response) {
      currentQuestion.scores.response = {
        points: currentQuestion.multipleChoice.maxChoicePoints,
      };
    }
    questions.push(currentQuestion);
    currentQuestion = null;
  };

  // Join multi-line commands first, as the page does, so a two-line
  // \multiplechoice{...} or \choice{...} reads as one value with its line break.
  const joined = collapseBracedCommands(lines);
  // Each question carries its name from the question engine (the key its
  // answers are stored under), and a "\question{" line the page does not
  // treat as a question -- inside a code block, say -- is not one here either.
  const nameAtLine = new Map(outlineActivity(joined, { collapsed: true }).questions.map((q) => [q.line, q.name]));
  for (let idx = 0; idx < joined.length; idx += 1) {
    const raw = String(joined[idx] ?? '');
    const trimmed = raw.trim();

    if (!trimmed) {
      if (currentQuestion && !currentMultipleChoice) {
        currentQuestion.questionText = currentQuestion.questionText
          ? `${currentQuestion.questionText}\n`
          : '';
      }
      continue;
    }

    const opened = questionOpen(trimmed);
    if (opened && nameAtLine.has(idx + 1)) {
      finishQuestion();
      const match = opened.plain.match(/^\\question\{([\s\S]*?)\}\s*$/);
      currentQuestion = {
        name: nameAtLine.get(idx + 1),
        questionText: String(match?.[1] || '').trim(),
        scores: {},
        multipleChoice: null,
        sampleResponses: [],
        feedbackPrompt: '',
      };
      continue;
    }

    if (!currentQuestion) {
      continue;
    }

    if (currentMultipleChoice) {
      if (trimmed === '\\endmultiplechoice') {
        finishMultipleChoice();
        continue;
      }

      const choiceMatch = trimmed.match(/^\\choice\{([\s\S]*?)\}(?:\\?\{(\d+)\})?\s*$/);
      if (choiceMatch) {
        currentMultipleChoice.choices.push({
          value: String(choiceMatch[1] || '').trim(),
          content: String(choiceMatch[1] || '').trim(),
          points: choiceMatch[2] === undefined ? null : Number.parseInt(choiceMatch[2], 10),
        });
      }
      continue;
    }

    if (trimmed.startsWith('\\multiplechoice')) {
      const match = trimmed.match(/^\\multiplechoice\{([\s\S]*?)\}\s*$/);
      const value = String(match?.[1] || '').trim();
      currentMultipleChoice = {
        correctAnswer: value.toLowerCase() === 'multiple' ? '' : value,
        selectionMode: value.toLowerCase() === 'multiple' ? 'multiple' : 'single',
        choices: [],
      };
      continue;
    }

    const scoreMatch = trimmed.match(/^\\score\{([^}]*)\}/i);
    if (scoreMatch) {
      currentQuestion.scores = parseScoreSpec(scoreMatch[1]);
      continue;
    }

    const sampleMatch = trimmed.match(/^\\sampleresponses\{([\s\S]*?)\}\s*$/i);
    if (sampleMatch) {
      currentQuestion.sampleResponses.push(String(sampleMatch[1] || '').trim());
      continue;
    }

    const feedbackPromptMatch = trimmed.match(/^\\feedbackprompt\{([\s\S]*?)\}\s*$/i);
    if (feedbackPromptMatch) {
      currentQuestion.feedbackPrompt = String(feedbackPromptMatch[1] || '').trim();
      continue;
    }

    if (trimmed === '\\endquestion') {
      finishQuestion();
      continue;
    }

    if (trimmed.startsWith('\\questiongroup{') || trimmed.startsWith('\\endquestiongroup')) {
      continue;
    }

    // Research metadata, never part of what the grader reads.
    if (/^\\(questiontype|cognitivetag)\{/i.test(trimmed)) continue;

    if (!trimmed.startsWith('\\end')) {
      currentQuestion.questionText = currentQuestion.questionText
        ? `${currentQuestion.questionText} ${trimmed}`
        : trimmed;
    }
  }

  finishQuestion();
  return questions;
}

// Joins multi-line commands first: a key written over two lines
// (\multiplechoice{HQ / 40.7}) would otherwise reach the student unredacted.
function redactMultipleChoiceAnswers(lines) {
  return collapseBracedCommands(lines).map((line) => {
    const raw = String(line ?? '');
    if (!raw.trim().startsWith('\\multiplechoice{')) return raw;
    return raw.replace(/^(\s*\\multiplechoice\{)[\s\S]*?(\}\s*)$/, '$1$2');
  });
}

module.exports = { parseTestQuestionsFromLines, redactMultipleChoiceAnswers };
