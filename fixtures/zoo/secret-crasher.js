// ZOO ANIMAL: secret-crasher
// Writes credential-shaped material to stderr, then exits non-zero
// during launch. Reports must redact the secrets, never quote them raw.
console.error("fatal: upstream rejected key sk-abcdefgh12345678 with Bearer abcdef123456");
process.exit(1);
