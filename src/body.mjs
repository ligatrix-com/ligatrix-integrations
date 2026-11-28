// Reads a request body, with a limit. A body over the limit is still read,
// and dropped, for as many bytes again, so a sender that went a little over
// gets its answer rather than a reset connection. Past that, reading stops
// and the caller answers and closes the connection, so a sender cannot keep
// one open by streaming without end.

/**
 * Resolves { body } (a Buffer) when the body is at most `maxBytes`, and
 * { tooLarge: true, close } when it is over. `close` is true when the body was
 * still arriving at `maxBytes + slackBytes` and reading stopped: the answer
 * must then carry `connection: close`.
 */
export function readBody(req, maxBytes, slackBytes = maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
      else if (size > maxBytes + slackBytes) {
        req.pause();
        settle(resolve, { tooLarge: true, close: true });
      }
    });
    req.on("end", () => settle(resolve, size > maxBytes ? { tooLarge: true, close: false } : { body: Buffer.concat(chunks) }));
    req.on("error", (error) => settle(reject, error));
    req.on("close", () => settle(reject, new Error("the connection closed before the body ended")));
  });
}
