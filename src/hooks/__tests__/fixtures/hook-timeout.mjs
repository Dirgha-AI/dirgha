// Fixture lifecycle hook: never exits on its own (bounded by hook timeout).
setTimeout(() => {
  process.exit(0);
}, 60_000);
