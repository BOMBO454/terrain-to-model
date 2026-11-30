export function createBrowserBackend() {
  const worker = new Worker(new URL('./wasm-worker.mjs', import.meta.url), { type: 'module' });
  const requests = new Map();
  let counter = 0;
  let failure;

  worker.onmessage = ({ data }) => {
    const request = requests.get(data.id);
    if (!request) return;
    if (data.progress) {
      request.progress?.(data.progress);
      return;
    }
    request.finish(data.error ? new Error(data.error) : null, data.result);
  };
  worker.onerror = () => {
    failure = new Error('Браузер остановил обработку модели. Перезагрузите страницу.');
    for (const request of requests.values()) request.finish(failure);
    worker.terminate();
  };
  return (operation, input, { progress, signal } = {}) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    if (signal?.aborted) return reject(signal.reason);
    const id = ++counter;
    const abort = () => {
      worker.postMessage({ id, operation: 'cancel' });
      finish(signal.reason);
    };
    function finish(error, result) {
      requests.delete(id);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    }
    requests.set(id, { progress, finish });
    signal?.addEventListener('abort', abort, { once: true });
    worker.postMessage({ id, operation, input });
  });
}
