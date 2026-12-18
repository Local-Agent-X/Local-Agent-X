// What drive mode's orb says (public/drive-orb.html): the pill's line while a
// tool runs, and the reply's last words for the bubble. Pure, for tests.

const BUBBLE_CHARS = 180;

/** The reply's last words that fit the bubble, cut at a word, without markdown marks. */
export function bubbleText(text) {
  const plain = text.replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim();
  if (plain.length <= BUBBLE_CHARS) return plain;
  const tail = plain.slice(-BUBBLE_CHARS);
  // Drop the cut-off word at the start, or the space the cut landed on.
  const cut = tail.indexOf(' ');
  return '…' + (cut >= 0 ? tail.slice(cut + 1) : tail);
}

/** What the pill says while a tool runs: the computer action in words, else the tool. */
export function toolLabel(name, args) {
  let a = args;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = {}; } }
  a = a || {};
  if (name === 'computer') {
    const keys = Array.isArray(a.keys) ? a.keys.join('+') : '';
    switch (a.action) {
      case 'press': return keys ? `Pressing ${keys}` : 'Pressing a key';
      case 'type': return 'Typing';
      case 'click': case 'double_click': case 'right_click': return 'Clicking';
      case 'scroll': return 'Scrolling';
      case 'drag': return 'Dragging';
      case 'move': return 'Moving the pointer';
      default: return 'Using the computer';
    }
  }
  if (name === 'screen_capture') return 'Looking at the screen';
  if (name === 'tool_search') return 'Getting ready';
  return `Using ${String(name || 'a tool').replace(/_/g, ' ')}`;
}

