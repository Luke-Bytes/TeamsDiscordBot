// Retired: the former script bypassed UUID ownership and event identity
// synchronisation. Explicit account corrections belong to /username update.
console.error(
  "Account replacement script retired. Use the authorised /username update workflow; investigate ambiguous ownership manually."
);
process.exitCode = 1;
