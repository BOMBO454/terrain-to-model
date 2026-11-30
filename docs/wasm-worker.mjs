import { createEngine } from './wasm-engine.mjs';

let engine;
let queue = Promise.resolve();
const cancelled = new Set();
const pending = new Set();

function progress(id, value, message, connecting = false) {
  if (!cancelled.has(id)) self.postMessage({ id, progress: { value, message, connecting } });
}

self.onmessage = ({ data: { id, operation, input } }) => {
  if (operation === 'cancel') {
    if (pending.has(id)) cancelled.add(id);
    return;
  }
  pending.add(id);
  queue = queue.then(async () => {
    try {
      if (cancelled.has(id)) return;
      if (!engine) {
        progress(id, 5, 'Загружаем WebAssembly и библиотеки геометрии.', true);
        try {
          engine = await createEngine();
        } catch (error) {
          console.error(error);
          throw new Error('Не удалось запустить WebAssembly. Проверьте подключение и повторите попытку.', { cause: error });
        }
      }
      if (cancelled.has(id)) return;
      if (operation === 'preview') progress(id, 45, 'Строим слои модели…');
      if (operation === 'export') progress(id, 45, 'Собираем геометрию для выгрузки…');
      const result = await engine[operation](input, (...args) => progress(id, ...args));
      if (cancelled.has(id)) return;
      const transfer = result instanceof Uint8Array ? [result.buffer] :
        result.files ? Object.values(result.files).map(bytes => bytes.buffer) :
          result.bytes ? [result.bytes.buffer] : [];
      self.postMessage({ id, result }, transfer);
    } catch (error) {
      console.error(error);
      const message = error.type === 'ValueError'
        ? error.message.trim().split('\n').at(-1)?.replace(/^ValueError: /, '')
        : error.type
          ? 'Не удалось обработать данные модели. Попробуйте повторить запрос.'
          : error.message;
      if (!cancelled.has(id)) self.postMessage({ id, error: message });
    } finally {
      pending.delete(id);
      cancelled.delete(id);
    }
  });
};
