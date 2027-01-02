'use strict';

// How long a group has worked on a question group, and how long it was meant to.
// Pure functions.

const DEFAULT_GROUP_SECONDS = 5 * 60;  // when the author planned no minutes
const MIN_PLANNED_SECONDS = 60;
const EXTRA_SHARE = 0.10;              // extra time after the planned time...
const MIN_EXTRA_SECONDS = 60;          // ...but never less than this
const IDLE_LIMIT_SECONDS = 5 * 60;     // the clock stops when nobody does anything
const MAX_TICK_SECONDS = 60;           // a longer gap means every page was closed

/**
 * The seconds planned for one question group: an equal share of what is left of
 * its section, so a slow question shortens the later ones, not the whole class.
 */
function plannedSeconds({ sectionMinutes, groupsInSection, indexInSection, usedEarlierSeconds = 0 }) {
  const minutes = Number(sectionMinutes);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_GROUP_SECONDS;
  const total = Math.max(1, Math.floor(Number(groupsInSection)) || 1);
  const index = Math.min(total - 1, Math.max(0, Math.floor(Number(indexInSection)) || 0));
  const left = minutes * 60 - Math.max(0, Number(usedEarlierSeconds) || 0);
  return Math.max(MIN_PLANNED_SECONDS, Math.round(left / (total - index)));
}

function extraSeconds(planned) {
  return Math.max(MIN_EXTRA_SECONDS, Math.round(planned * EXTRA_SHARE));
}

/** 'early', 'up' (planned time used) or 'over' (extra time used too). */
function stageOf(used, planned) {
  if (used >= planned + extraSeconds(planned)) return 'over';
  return used >= planned ? 'up' : 'early';
}

/**
 * The seconds to add for the time since the last tick. Nothing is added while
 * the run is paused, or once nobody has typed, run code or clicked for
 * IDLE_LIMIT_SECONDS.
 */
function tickSeconds({ sinceTick = null, sinceActivity = null, active = false, paused = false }) {
  if (paused || sinceTick == null) return 0;
  if (!active && sinceActivity != null && sinceActivity >= IDLE_LIMIT_SECONDS) return 0;
  return Math.min(Math.max(0, sinceTick), MAX_TICK_SECONDS);
}

module.exports = {
  DEFAULT_GROUP_SECONDS, IDLE_LIMIT_SECONDS, plannedSeconds, extraSeconds, stageOf, tickSeconds,
};
