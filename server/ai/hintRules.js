'use strict';

// What counts as giving the answer away in a hint. Shared by every grader
// prompt that writes scaffolding feedback, and by the Trial Run judge that
// checks it, so all of them hold hints to the same standard.
const HINT_GIVEAWAY_RULE =
  "HINT GIVEAWAY RULE: A hint must leave the key step for the student to take. " +
  "A hint gives the answer away if it states the correct idea, value, or code; " +
  "if it offers the correct answer as one of two or more options to choose from (such as 'is it X, or is it Y?'); " +
  "or if a question carries the correct explanation in its own wording. " +
  "Instead, point to something the student can examine or try (a specific line, output, definition, example, or case) " +
  "or ask what would happen in a specific situation, so they reach the idea themselves.";

module.exports = { HINT_GIVEAWAY_RULE };
