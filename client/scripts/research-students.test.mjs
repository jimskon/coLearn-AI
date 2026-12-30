import assert from 'node:assert/strict';
import test from 'node:test';
import { choicesToSave, startingChoices } from '../src/utils/researchStudents.js';

const student = (id, included = null, leftOutElsewhere = []) => ({ id, included, leftOutElsewhere });

test('everyone new starts checked, except people left out of another class', () => {
  const classes = [{ courseId: 7, students: [student(1), student(2, null, ['Other class']), student(3, false), student(4, true, ['Other class'])] }];
  assert.deepEqual(startingChoices(classes), { '7:1': true, '7:2': false, '7:3': false, '7:4': true });
});

test('saving names everyone, and separately whoever is put back', () => {
  const classes = [
    { courseId: 7, students: [student(1), student(2), student(3, false)] },
    { courseId: 8, students: [student(1)] },
  ];
  const checked = { ...startingChoices(classes), '7:2': false, '7:3': true };
  assert.deepEqual(choicesToSave(classes, checked), [
    { courseId: 7, include: [1, 3], leaveOut: [2], putBack: [3] },
    { courseId: 8, include: [1], leaveOut: [], putBack: [] },
  ]);
});
