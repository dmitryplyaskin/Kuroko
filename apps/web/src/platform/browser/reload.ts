let confirmedReload = false;

export function isConfirmedReload() { return confirmedReload; }

export function reloadWithConfirmation(hasUnsavedChanges: boolean, message: string, prepare: () => void) {
  if (hasUnsavedChanges && !window.confirm(message)) return;
  prepare();
  confirmedReload = true;
  try { window.location.reload(); } catch (error) { confirmedReload = false; throw error; }
}
