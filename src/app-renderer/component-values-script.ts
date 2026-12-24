/**
 * Client-side functions that write the polled component values into the page:
 * inputs, data-bind targets and plain elements. renderClientScript places this
 * inside its IIFE; it is static text, with nothing interpolated.
 */

export const COMPONENT_VALUES_SCRIPT = `  // Apply component values
  function applyComponentValues(values) {
    for (var compId in values) {
      if (!values.hasOwnProperty(compId)) continue;
      var val = values[compId];
      var el = document.getElementById(compId);
      if (!el) continue;

      if (el.tagName === 'INPUT' || el.tagName === 'SELECT') {
        if (el.type === 'checkbox') el.checked = !!val;
        else el.value = String(val);
      } else {
        var bound = el.querySelector('[data-bind]');
        if (bound) {
          var bind = bound.getAttribute('data-bind');
          if (bind === 'value') {
            if (bound.classList.contains('app-progress-fill')) {
              bound.style.width = Math.min(100, Math.max(0, Number(val))) + '%';
            } else {
              bound.textContent = String(val);
            }
          } else if (bind === 'rows' && Array.isArray(val)) {
            bound.innerHTML = val.map(function(row) {
              return '<tr>' + (Array.isArray(row) ? row : []).map(function(c) { return '<td>' + escapeForDom(c) + '</td>'; }).join('') + '</tr>';
            }).join('');
          } else if (bind === 'items' && Array.isArray(val)) {
            bound.innerHTML = val.map(function(i) { return '<li>' + escapeForDom(i) + '</li>'; }).join('');
          } else if (bind === 'text') {
            bound.textContent = String(val);
          }
        } else {
          el.textContent = String(val);
        }
      }
    }
  }

  // DOM-safe escape for dynamic content insertion
  function escapeForDom(s) {
    var d = document.createElement('div');
    d.textContent = String(s);
    return d.innerHTML;
  }`;
