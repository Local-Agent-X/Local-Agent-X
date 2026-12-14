// Disposable, idempotent binding of a navigator to a <textarea>.
// Handles only plain ArrowUp / ArrowDown; every other key is left alone.

const bindings = new WeakMap();

function onFirstLine(value, caret) {
  return !value.slice(0, caret).includes('\n');
}

function onLastLine(value, caret) {
  return value.indexOf('\n', caret) === -1;
}

export function bindTextarea(textarea, navigator, options = {}) {
  if (!textarea || typeof textarea.addEventListener !== 'function') {
    throw new TypeError('bindTextarea requires a textarea element');
  }
  if (!navigator || typeof navigator.up !== 'function') {
    throw new TypeError('bindTextarea requires a history navigator');
  }
  const existing = bindings.get(textarea);
  if (existing) {
    if (existing.navigator !== navigator) {
      throw new Error('textarea is already bound to a different history navigator');
    }
    return existing;
  }

  const notifyInput = options.notifyInput !== false;
  const isMenuOpen = typeof options.isMenuOpen === 'function' ? options.isMenuOpen : () => false;
  const onNavigate = typeof options.onNavigate === 'function' ? options.onNavigate : null;
  let composing = false;
  let applying = false;
  let disposed = false;

  function menuOpen() {
    if (isMenuOpen()) return true;
    return typeof textarea.getAttribute === 'function' && textarea.getAttribute('aria-expanded') === 'true';
  }

  function apply(result) {
    applying = true;
    try {
      textarea.value = result.value;
      textarea.setSelectionRange(result.selectionStart, result.selectionEnd, result.selectionDirection);
      if (notifyInput) textarea.dispatchEvent(new Event('input', { bubbles: true }));
    } finally {
      applying = false;
    }
  }

  function onKeyDown(event) {
    if (event.defaultPrevented) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (textarea.disabled || textarea.readOnly) return;
    if (menuOpen()) return;
    const { value, selectionStart, selectionEnd, selectionDirection } = textarea;
    if (selectionStart !== selectionEnd) return;
    const state = { value, selectionStart, selectionEnd, selectionDirection };
    let result;
    if (event.key === 'ArrowUp') {
      if (!onFirstLine(value, selectionStart)) return;
      result = navigator.up(state);
    } else {
      if (!onLastLine(value, selectionStart)) return;
      result = navigator.down(state);
    }
    if (result === null) return;
    event.preventDefault();
    apply(result);
    if (onNavigate) {
      onNavigate({ isDraft: result.isDraft, entryIndex: result.entryIndex, total: result.total, edited: result.edited });
    }
  }

  function onInput() {
    if (!applying) navigator.noteInput(textarea.value);
  }

  function onCompositionStart() {
    composing = true;
  }

  function onCompositionEnd() {
    composing = false;
  }

  textarea.addEventListener('keydown', onKeyDown);
  textarea.addEventListener('input', onInput);
  textarea.addEventListener('compositionstart', onCompositionStart);
  textarea.addEventListener('compositionend', onCompositionEnd);

  const signal = options.signal;

  const handle = Object.freeze({
    navigator,
    get disposed() {
      return disposed;
    },
    reset() {
      navigator.reset();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      textarea.removeEventListener('keydown', onKeyDown);
      textarea.removeEventListener('input', onInput);
      textarea.removeEventListener('compositionstart', onCompositionStart);
      textarea.removeEventListener('compositionend', onCompositionEnd);
      if (signal) signal.removeEventListener('abort', handle.dispose);
      if (bindings.get(textarea) === handle) bindings.delete(textarea);
      navigator.reset();
    },
  });

  bindings.set(textarea, handle);
  if (signal) {
    if (signal.aborted) handle.dispose();
    else signal.addEventListener('abort', handle.dispose, { once: true });
  }
  return handle;
}
