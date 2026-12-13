// Retired: the previous unrestricted refresh bypassed conditional identity
// writes and active-event compatibility synchronisation.
console.error(
  "Unrestricted IGN refresh retired. Use reconcile-event-identities.ts for an explicitly reviewed active event; normal registrations refresh linked names."
);
process.exitCode = 1;
