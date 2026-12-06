// Recovery must not replace live edits unless the user has copied that exact state.
export function recoveryBackup(state) {
  return JSON.stringify({ type: "herdr-annotator-recovery/v1", ...state }, null, 2);
}

export function canRestoreAfterBackup(currentState, backup, clipboard) {
  return Boolean(backup && backup === clipboard && backup === recoveryBackup(currentState));
}

export function recoveryLoadIsCurrent(startGeneration, currentGeneration, inFlight, delivering) {
  return startGeneration === currentGeneration && inFlight === 0 && !delivering;
}
