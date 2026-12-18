import assert from 'node:assert/strict';
import test from 'node:test';
import { splitName, toMoodleGradesCsv } from '../src/utils/moodleCsv.js';

test('names split on the last space', () => {
  assert.deepEqual(splitName('Jane Smith'), { first: 'Jane', last: 'Smith' });
  assert.deepEqual(splitName('  Mary  Ann   Smith '), { first: 'Mary Ann', last: 'Smith' });
  assert.deepEqual(splitName('Prince'), { first: 'Prince', last: '' });
  assert.deepEqual(splitName(null), { first: '', last: '' });
});

test('one row per student, one points column per item, ungraded left blank', () => {
  const items = [
    { id: 7, title: 'Test 1: Loops, Arrays' },
    { id: 9, title: null, name: 'quiz "two"' },
  ];
  const students = [
    {
      name: 'Jane Smith',
      email: 'jsmith@example.edu',
      scores: {
        7: { status: 'completed', pointsEarned: 17.5, pointsPossible: 20 },
        9: { status: 'not_started', pointsEarned: null, pointsPossible: null },
      },
    },
    {
      name: "O'Neil, Pat",
      email: 'pat@example.edu',
      scores: {
        7: { status: 'completed', pointsEarned: 0, pointsPossible: 20 },
        9: { status: 'completed', pointsEarned: 0.1 + 0.2, pointsPossible: 1 },
      },
    },
  ];
  assert.equal(
    toMoodleGradesCsv(items, students),
    [
      'First name,Last name,Email address,"Test 1: Loops, Arrays","quiz ""two"""',
      'Jane,Smith,jsmith@example.edu,17.5,',
      '"O\'Neil,",Pat,pat@example.edu,0,0.3',
      '',
    ].join('\n')
  );
});

test('scores with no points possible are not exported as zero', () => {
  const csv = toMoodleGradesCsv(
    [{ id: 1, title: 'HW' }],
    [{ name: 'A B', email: 'a@b.c', scores: { 1: { pointsEarned: 3, pointsPossible: 0 } } }]
  );
  assert.equal(csv, 'First name,Last name,Email address,HW\nA,B,a@b.c,\n');
});
