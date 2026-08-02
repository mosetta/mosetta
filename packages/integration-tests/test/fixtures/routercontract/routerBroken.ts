// Negative fixture: a monolith without a usable fetch — the glue's transport guard must answer
// a loud 500, not crash the isolate.
export default {} as never;
