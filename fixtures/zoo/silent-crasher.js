// ZOO ANIMAL: silent-crasher
// FAILURE EMBODIED: the server dies during launch — it cannot read its own
// config file, prints the reason to stderr, and exits with code 1 before
// speaking a single protocol byte. In a real host this looks like "the
// server just never shows up."
// Plugpass must FAIL this one at L0, by name, quoting the stderr line.
console.error(
  "fatal: cannot open weather config: ENOENT: no such file or directory, open 'weather.config.json'",
);
process.exit(1);
