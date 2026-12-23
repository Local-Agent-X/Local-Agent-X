// The topic names over the brain: one button each, following its topic. Where two
// names would cover each other the one in front wins, and the other fades until
// the turn separates them. Built with textContent; names come from memory text.

const PAD = 3;

export function createNames(stage, topics, on) {
  const names = topics.map((topic) => ({ topic, button: nameButton(topic, on), shown: false, w: 0, h: 0 }));
  stage.append(...names.map((n) => n.button));

  return {
    measure() {
      for (const n of names) {
        n.w = n.button.offsetWidth;
        n.h = n.button.offsetHeight;
      }
    },
    mark(selected, active, linked) {
      for (const { topic, button } of names) {
        button.classList.toggle('selected', topic.id === selected);
        button.classList.toggle('active', topic.id === active);
        button.classList.toggle('dim', active !== null && topic.id !== active && !linked.has(topic.id));
      }
    },
    // spots: Map of id → { x, y, depth }; active is always shown.
    place(spots, active) {
      // A name already showing holds its place against one only slightly nearer.
      const rank = (n) => (n.topic.id === active ? -100 : spots.get(n.topic.id).depth - (n.shown ? 0.35 : 0));
      const taken = [];
      for (const n of [...names].sort((a, b) => rank(a) - rank(b))) {
        const { x, y, depth } = spots.get(n.topic.id);
        const box = { l: x - n.w / 2 - PAD, r: x + n.w / 2 + PAD, t: y - n.h / 2 - PAD, b: y + n.h / 2 + PAD };
        n.shown = !taken.some((o) => box.l < o.r && box.r > o.l && box.t < o.b && box.b > o.t);
        if (n.shown) taken.push(box);
        n.button.classList.toggle('behind', !n.shown);
        n.button.style.transform = `translate(-50%,-50%) translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
        n.button.style.zIndex = String(n.topic.id === active ? 2000 : 1000 - Math.round(depth * 100));
      }
    },
  };
}

function nameButton(topic, on) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'mb-topic behind'; // until it has a place
  button.title = topic.label + ' — ' + topic.count.toLocaleString() + ' memories';
  const name = document.createElement('span');
  name.className = 'mb-topic-name';
  // The whole name shows once the topic is in the light (see .active).
  const words = topic.label.split(' · ');
  name.textContent = words.slice(0, 2).join(' · ');
  const rest = document.createElement('span');
  rest.className = 'mb-topic-rest';
  rest.textContent = words.slice(2).map((w) => ' · ' + w).join('');
  name.append(rest);
  const count = document.createElement('span');
  count.className = 'mb-topic-count';
  count.textContent = topic.count.toLocaleString();
  button.append(name, count);
  button.addEventListener('click', () => on.open(topic.id));
  // Not pointerenter: that also fires when a name drifts under a mouse at rest.
  button.addEventListener('pointermove', () => on.hover(topic.id));
  button.addEventListener('pointerleave', () => on.hover(null));
  button.addEventListener('focus', () => on.hover(topic.id));
  button.addEventListener('blur', () => on.hover(null));
  return button;
}
