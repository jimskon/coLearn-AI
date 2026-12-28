import { useMemo } from 'react';

import computeRunModePolicy from './computeRunModePolicy';

export default function useRunModePolicy({
  mode,
  user,
  activeStudentId,
  activity,
  isDemoMode = false,
  isTestMode = false,
  isAssignmentMode = false,
}) {
  return useMemo(() => computeRunModePolicy({
    mode,
    user,
    activeStudentId,
    activity,
    isDemoMode,
    isTestMode,
    isAssignmentMode,
  }), [mode, user, activeStudentId, activity?.section_timer_paused, activity?.ended_at, isDemoMode, isTestMode, isAssignmentMode]);
}
