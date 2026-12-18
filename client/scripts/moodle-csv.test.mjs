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
    [{ id: 1, title: 'HW' }, { id: 2, title: 'HW2' }],
    [{ name: 'A B', email: 'a@b.c', scores: { 1: { pointsEarned: 3, pointsPossible: 0 }, 2: { pointsEarned: 1, pointsPossible: 2 } } }]
  );
  assert.equal(csv, 'First name,Last name,Email address,HW,HW2\nA,B,a@b.c,,1\n');
});

test('students with no grades at all are left out', () => {
  const csv = toMoodleGradesCsv(
    [{ id: 1, title: 'Quiz' }],
    [
      { name: 'Jim Skon - Student', email: 'jim@s.s', scores: { 1: { pointsEarned: null, pointsPossible: null } } },
      { name: 'No Scores', email: 'none@x.y' },
      { name: 'Ray Beck', email: 'beck5@x.y', scores: { 1: { pointsEarned: 0, pointsPossible: 5 } } },
    ]
  );
  assert.equal(csv, 'First name,Last name,Email address,Quiz\nRay,Beck,beck5@x.y,0\n');
});

test('percent scale writes 0–100 to one decimal', () => {
  const items = [{ id: 1, title: 'Q1' }, { id: 2, title: 'Q2' }, { id: 3, title: 'Q3' }];
  const students = [{
    name: 'Jane Smith',
    email: 'j@x.y',
    scores: {
      1: { pointsEarned: 7, pointsPossible: 8 },
      2: { pointsEarned: 2, pointsPossible: 3 },
      3: { pointsEarned: 5, pointsPossible: 5 },
    },
  }];
  assert.equal(
    toMoodleGradesCsv(items, students, { scale: 'percent' }),
    'First name,Last name,Email address,Q1,Q2,Q3\nJane,Smith,j@x.y,87.5,66.7,100\n'
  );
  assert.equal(
    toMoodleGradesCsv(items, students),
    'First name,Last name,Email address,Q1,Q2,Q3\nJane,Smith,j@x.y,7,2,5\n'
  );
});
