// ZOO ANIMAL: silent-hanger
// FAILURE EMBODIED: the server starts and stays up forever but never
// answers anything — no initialize response, no error, no exit. In a real
// host this is the spinner that never resolves.
// Plugpass must FAIL this one by timeout (at L2), in bounded time —
// a checker that hangs on this animal is worse than no checker.

// Swallow stdin so the pipe stays open, and say nothing, ever.
process.stdin.resume();

// Keep the event loop alive no matter what.
setInterval(() => {}, 1 << 30);
