// ZOO ANIMAL: stdin-closer-server
// FAILURE EMBODIED (in the checker it attacks, audit item #5): this
// server closes its own stdin (fd 0) immediately and then stays alive
// forever, saying nothing. When plugpass writes the initialize request,
// the write hits a closed pipe — an asynchronous EPIPE on the child's
// stdin stream. An unhandled 'error' event there used to crash plugpass
// itself with a raw stack trace, no report, and exit 1.
// Plugpass must instead report this server cleanly: L2 FAIL by timeout,
// exit 1, with a normal report.
require("fs").closeSync(0);
setInterval(() => {}, 1 << 30);
