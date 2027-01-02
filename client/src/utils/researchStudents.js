// Which students of a class are part of its research (research/ResearchStudents.jsx).

/**
 * What the boxes start as: what was decided before. Someone new starts checked,
 * unless they were left out of another class.
 */
export function startingChoices(classes) {
  const checked = {};
  for (const c of classes) {
    for (const s of c.students) {
      checked[`${c.courseId}:${s.id}`] = s.included ?? s.leftOutElsewhere.length === 0;
    }
  }
  return checked;
}

/** The request that saves the boxes. putBack names the people who were left out before. */
export function choicesToSave(classes, checked) {
  return classes.map((c) => {
    const on = (s) => checked[`${c.courseId}:${s.id}`];
    const ids = (list) => list.map((s) => s.id);
    return {
      courseId: c.courseId,
      include: ids(c.students.filter(on)),
      leaveOut: ids(c.students.filter((s) => !on(s))),
      putBack: ids(c.students.filter((s) => on(s) && s.included === false)),
    };
  });
}
