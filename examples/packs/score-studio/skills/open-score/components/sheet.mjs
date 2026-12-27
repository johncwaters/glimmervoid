import { clamp, pitchName } from './score.mjs';
export function mountSheet(paper, model, player, layout) {
  return new Engraving().open(paper, model, player, layout);
}
class Engraving {
  open(paper, model, player, layout) {
    this.paper = paper;
    this.model = model;
    this.layout = layout;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.svg = this.paper.querySelector('svg');
    this.heads = Array.from(this.svg.querySelectorAll('.note[data-on]'), (shape) => ({
      el: shape,
      on: +shape.dataset.on,
      off: +shape.dataset.off,
      id: +shape.dataset.id,
    }));
    this.systems = [...this.svg.querySelectorAll('g.system')];
    this.shade = this.rect({
      fill: '#f0edfa',
      stroke: 'none',
    });
    this.line = this.rect({
      width: 41,
      fill: '#9b69d9',
      opacity: 0.68,
      stroke: 'none',
    });
    this.svg.prepend(this.shade);
    this.svg.append(this.line);
    this.index = -1;
    this.points = (barIndex) => [
      ...this.layout[barIndex].beats,
      [this.model.bars[barIndex].end, this.layout[barIndex].x2],
    ];
    const sourceById = new Map(this.model.original.map((note) => [note.id, note]));
    for (const head of this.heads) {
      const note = sourceById.get(head.id);
      head.el.setAttribute(
        'aria-label',
        this.model.tracks[note.track].name + ' ' + pitchName(note.pitch) + ' · ' + this.model.where(note.tick),
      );
    }
    this.wireSelection(player, signal);
    this.model.on('position', this.sync, signal);
    this.model.on('sheet-open', () => this.sync(this.model.time), signal);
    this.model.on('selection', this.select, signal);
    this.sync(this.model.time);
    this.select();
    return () => {
      this.controller.abort();
      this.line.remove();
      this.shade.remove();
    };
  }
  rect = (attrs) => {
    const shape = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    for (const [keyName, value] of Object.entries(attrs)) shape.setAttribute(keyName, value);
    return shape;
  };
  project = (itemIndex, value, axis) => {
    const pts = this.points(itemIndex);
    let pointIndex = 0;
    while (pointIndex < pts.length - 2 && pts[pointIndex + 1][axis] <= value) pointIndex++;
    const firstValue = pts[pointIndex];
    const secondValue = pts[pointIndex + 1];
    const frac = clamp((value - firstValue[axis]) / Math.max(1, secondValue[axis] - firstValue[axis]), 0, 1);
    return firstValue[1 - axis] + frac * (secondValue[1 - axis] - firstValue[1 - axis]);
  };
  sync = (tick) => {
    if (this.paper.hidden) return;
    const itemIndex = this.model.at(tick).i;
    const bar = this.layout[itemIndex];
    if (itemIndex !== this.index) {
      this.svg.setAttribute('viewBox', bar.viewBox.join(' '));
      this.systems.forEach((shape, pointIndex) => {
        shape.classList.toggle('skip', pointIndex !== bar.system);
      });
      for (const [key, value] of Object.entries({
        x: bar.x,
        y: bar.y - 491,
        width: bar.x2 - bar.x,
        height: bar.base - bar.y + 985,
      }))
        this.shade.setAttribute(key, value);
      this.line.setAttribute('y', bar.y - 70);
      this.line.setAttribute('height', bar.base - bar.y + 140);
      this.paper.dataset.measure = itemIndex + 1;
      this.index = itemIndex;
    }
    this.line.setAttribute('x', Math.round(this.project(itemIndex, tick, 0)) - 20);
    for (const head of this.heads) head.el.classList.toggle('sounding', tick >= head.on && tick < head.off);
  };
  select = () => {
    for (const head of this.heads) head.el.classList.toggle('linked', this.model.isSelected(head.id));
  };
  wireSelection(player, signal) {
    this.paper.addEventListener(
      'click',
      (event) => {
        const head = event.target.closest('g.note[data-id]');
        if (head) {
          const id = +head.dataset.id;
          this.model.select([id]);
          if (event.detail === 2) return this.model.send('show-note', id);
          player.seek(+head.dataset.on);
          return;
        }
        const scoreX = new DOMPoint(event.clientX, event.clientY).matrixTransform(
          this.svg.getScreenCTM().inverse(),
        ).x;
        const itemIndex = this.layout.findIndex(
          (secondValue) => secondValue.system === this.layout[this.index].system && scoreX <= secondValue.x2,
        );
        const last = this.layout.findLastIndex(
          (secondValue) => secondValue.system === this.layout[this.index].system,
        );
        player.seek(this.project(itemIndex < 0 ? last : itemIndex, scoreX, 1));
      },
      {
        signal,
      },
    );
  }
}
