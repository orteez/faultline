/** Timers for the main thread that hidden tabs do not throttle. */
const scope = self as unknown as {
  onmessage: ((ev: { data: { id: number; ms: number } }) => void) | null;
  postMessage(id: number): void;
};
scope.onmessage = ({ data }) => {
  setTimeout(() => scope.postMessage(data.id), data.ms);
};
