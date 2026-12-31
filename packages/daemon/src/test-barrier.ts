/** Release a controlled asynchronous boundary without relying on a timer. */
export function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
