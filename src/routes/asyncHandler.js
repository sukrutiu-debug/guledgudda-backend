/** Express 4 doesn't catch errors thrown by async handlers — the request
 * would hang and the rejection go unhandled. This forwards them to the app's
 * error handler (500 "Internal server error.", logged) instead. */
export function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
