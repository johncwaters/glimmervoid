import { mountStudio } from './components/studio.mjs';
function engraving(source, layout, notes) {
  const doc = new DOMParser().parseFromString(source, 'image/svg+xml');
  const ids = new Set(notes.map((note) => note.id));
  const tags = new Set('svg g defs use path ellipse polygon polyline line circle rect'.split(' '));
  const attrs = new Set(
    'id class viewBox transform d points x y x1 x2 y1 y2 width height rx ry cx cy r stroke-width stroke-linejoin stroke-linecap data-id data-on data-off'.split(
      ' ',
    ),
  );
  function copy(node) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', node.localName);
    for (const { localName: key, value } of node.attributes) {
      const paint = (key === 'fill' || key === 'stroke') && /^(?:[a-z]+|#[a-f0-9]{3,8})$/i.test(value);
      if (paint || attrs.has(key) || (key === 'href' && /^#[\w.-]+$/.test(value)))
        element.setAttribute(key, value);
    }
    return element;
  }
  if (doc.documentElement.localName !== 'svg') throw Error('Invalid engraving');
  const svg = copy(doc.documentElement);
  const pending = [[doc.documentElement, svg]];
  while (pending.length) {
    const [parent, target] = pending.pop();
    for (const child of parent.children) {
      if (!tags.has(child.localName)) continue;
      const element = copy(child);
      target.append(element);
      pending.push([child, element]);
    }
  }
  const systems = svg.querySelectorAll('g.system');
  if (layout.some((bar) => !systems[bar.system])) throw Error('Missing system in engraving');
  for (const element of svg.querySelectorAll('.note[data-on]')) {
    if (!ids.has(+element.dataset.id) || !(+element.dataset.off > +element.dataset.on))
      throw Error('Invalid note link');
  }
  return svg;
}
async function load(name) {
  const response = await fetch('./' + name);
  if (!response.ok) throw Error('Cannot open ' + name);
  return name.endsWith('.svg') ? response.text() : response.json();
}
const status = document.querySelector('p');
try {
  const [{ project, layout, captions, shared, sampleKeys }, source] = await Promise.all(
    ['boot', 'staves.svg'].map(load),
  );
  document.title = project.title;
  if (captions) document.querySelector('track').src = './captions.vtt';
  document.querySelector('.paper').append(engraving(source, layout, project.notes));
  const samples = {
    sampleKeys,
    fetchBank: (name) => load('bank/' + name),
  };
  mountStudio(document.querySelector('main'), {
    project,
    layout,
    samples,
    shared,
  });
  status.remove();
} catch (error) {
  status.textContent = 'Cannot open score. ' + error.message;
}
