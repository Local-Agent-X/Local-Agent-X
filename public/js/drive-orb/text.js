// What drive mode's orb says (public/drive-orb.html): the pill's line while a
// tool runs, and the reply's text for the bubble. Pure, for tests.

/** What the orb asks for a waiting approval: the card's question (its first
 *  sentence ending in "?"), else its first sentence. */
export function askLine(context) {
  const text = String(context || '').replace(/\s+/g, ' ').trim();
  const question = text.match(/^[^?]*\?/);
  if (question && question[0].length <= 160) return question[0];
  const sentence = text.match(/^.*?[.!](\s|$)/);
  return (sentence ? sentence[0] : text).trim().slice(0, 160) || 'Should I go ahead?';
}

/** The whole reply as the bubble shows it: without markdown marks, its
 *  paragraphs kept apart. The bubble scrolls (drive-orb.html), so nothing is
 *  cut: showing only the last lines left a long reply unreadable. */
export function bubbleText(text) {
  return String(text || '')
    .replace(/[*_`#>]+/g, '')
    .split(/\n\s*\n/)
    .map((para) => para.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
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
      case 'click': case 'double_click': case 'right_click': return typeof a.control === 'string' && a.control ? `Clicking ${short(a.control)}` : 'Clicking';
      case 'scroll': return 'Scrolling';
      case 'drag': return 'Dragging';
      case 'move': return 'Moving the pointer';
      case 'open_app': return a.name ? `Opening ${short(a.name)}` : 'Opening an app';
      case 'switch_to': return a.name ? `Switching to ${short(a.name)}` : 'Switching windows';
      case 'windows': return 'Checking the open windows';
      case 'controls': return 'Reading the window';
      case 'wait': return 'Waiting';
      default: return 'Using the computer';
    }
  }
  if (name === 'voice_visual') return 'Drawing on the orb';
  if (name === 'screen_capture') return 'Looking at the screen';
  if (name === 'tool_search') return 'Getting ready';
  return `Using ${String(name || 'a tool').replace(/_/g, ' ')}`;
}

/** An app or window name as the pill shows it: a few words at most. */
function short(name) {
  const s = String(name).trim();
  if (s.length <= 24) return s;
  const cut = s.slice(0, 23);
  const space = cut.lastIndexOf(' ');
  return `${space > 10 ? cut.slice(0, space) : cut}\u2026`;
}
