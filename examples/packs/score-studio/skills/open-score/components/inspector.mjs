import { pitchName, chordName } from './score.mjs';
const round = (value) => Number(value.toFixed(5));
export function mountInspector(root, model, player, settings) {
  return new NoteInspector().open(root, model, player, settings);
}
class NoteInspector {
  open(root, model, player, settings) {
    this.root = root;
    this.model = model;
    this.player = player;
    this.settings = settings;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.signal = signal;
    this.find = (selector) => this.root.querySelector(selector);
    this.root.innerHTML = `<div class="summary">
 <button data-action="hear" class="primary">▶ <span>Play note</span></button>
 <button data-action="context" title="Play the draft with one beat before and after the selection">In context</button>
 <div class="reading" tabindex="0"></div>
 </div><div class="edits"></div>`;
    this.hear = this.find('[data-action=hear]');
    this.context = this.find('[data-action=context]');
    this.reading = this.find('.reading');
    this.hear.onclick = () =>
      this.player.loop && this.player.auditioning ? this.player.pause() : this.player.hear();
    this.context.onclick = () => (this.player.active ? this.player.pause() : this.player.context());
    this.fields = [
      ['pitch', 'Pitch', 'semitone', 1],
      ['tick', 'Start · s', 'start time', 1],
      ['length', 'Length · beats', 'length', 1],
      ['velocity', 'Velocity', 'velocity', 4],
    ];
    this.controls = new Map();
    for (const field of this.fields) this.addControl(field);
    const snap = document.createElement('label');
    snap.className = 'stepper snap';
    snap.innerHTML = `<span>Snap</span><select aria-label="Snap"><option value="2">1/8</option><option value="4" selected>1/16</option><option value="8">1/32</option><option value="3">1/8 T</option><option value="6">1/16 T</option><option value="1">1/4</option><option value="0">1 tick</option></select>`;
    this.find('.edits').append(snap);
    this.settings.step = () => (+snap.lastChild.value ? Math.round(this.model.ppq / +snap.lastChild.value) : 1);
    this.observe();
    this.update();
    return () => {
      this.controller.abort();
      this.root.replaceChildren();
    };
  }
  shift = (key, delta) => {
    if (!this.model.ids.length) return;
    if (
      this.model.edit((note) => ({
        [key]: note[key] + delta,
      }))
    )
      this.player.hear();
  };
  step = (key) => {
    if (key === 'length' || key === 'tick') return this.settings.step();
    return this.fields.find((row) => row[0] === key)[3];
  };
  addControl = ([key, title, hint]) => {
    const group = document.createElement('label');
    group.className = 'stepper';
    group.innerHTML = `<span>${title}</span><div><button data-action="${key}-less" aria-label="Decrease ${hint}">−</button><input spellcheck="false" aria-label="${title}" class="${key}" /><button data-action="${key}-more" aria-label="Increase ${hint}">+</button></div>`;
    const input = group.querySelector('input');
    const [minus, plus] = group.querySelectorAll('button');
    minus.onclick = () => this.shift(key, -this.step(key));
    plus.onclick = () => this.shift(key, this.step(key));
    input.inputMode = key === 'pitch' ? 'text' : 'decimal';
    this.controls.set(key, input);
    input.onfocus = () => input.select();
    input.onkeydown = (event) => {
      if (event.key === 'Escape') {
        this.update();
        input.blur();
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        input.blur();
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        this.shift(key, this.step(key) * (event.key === 'ArrowUp' ? 1 : -1));
        input.select();
      }
    };
    input.onchange = () => this.enterValue(input, key);
    this.find('.edits').append(group);
  };
  enterValue = (input, key) => {
    let value = input.value.trim();
    const first = this.model.selected()[0];
    if (!first) return;
    if (key === 'pitch') {
      const match = /^([A-G])([#♯b♭]?)(-?\d)$/i.exec(value);
      if (match)
        value =
          12 * (1 + Number(match[3])) +
          {
            C: 0,
            D: 2,
            E: 4,
            F: 5,
            G: 7,
            A: 9,
            B: 11,
          }[match[1].toUpperCase()] +
          {
            '': 0,
            '#': 1,
            '♯': 1,
            b: -1,
            '♭': -1,
          }[match[2]];
    }
    if (value === '' || !Number.isFinite(Number(value))) {
      this.model.send(
        'notice',
        key === 'pitch' ? 'Enter a pitch such as C4 or Eb3.' : 'Enter a number. The selection is unchanged.',
      );
      return this.update();
    }
    let amount = Math.round(Number(value));
    if (key === 'tick') amount = this.model.ticks(Number(value));
    if (key === 'length') amount = Math.round(Number(value) * this.model.ppq);
    const isRelative = ['pitch', 'tick'].includes(key);
    if (isRelative) this.shift(key, amount - first[key]);
    if (
      !isRelative &&
      this.model.edit(() => ({
        [key]: amount,
      }))
    )
      this.player.hear();
    this.update();
  };
  update = () => {
    const list = this.model.selected();
    const first = list[0];
    const isSingle = list.length === 1;
    const isChord =
      first &&
      list.length > 1 &&
      list.every((note) => note.tick === first.tick && this.model.tracks[note.track].voice === 'piano');
    const groupLabel = isChord ? 'Play chord' : 'Play group';
    this.hear.dataset.label = isSingle ? 'Play note' : groupLabel;
    this.hear.querySelector('span').textContent = this.hear.dataset.label;
    if (!first) {
      this.reading.textContent = 'Choose a note or chord.';
    }
    if (first) {
      const track = this.model.tracks[first.track];
      const groupName = isChord ? chordName(list) : list.length + ' notes';
      const name = isSingle ? track.name : groupName;
      const pitches = list
        .map((note) => this.model.tracks[note.track].kit?.[note.pitch] ?? pitchName(note.pitch))
        .join('  ');
      const summary =
        name +
        '  ·  ' +
        pitches +
        '  ·  ' +
        this.model.where(first.tick) +
        '  ·  ' +
        round(this.model.seconds(first.tick)) +
        ' s';
      this.reading.textContent = summary;
      this.reading.setAttribute('aria-label', summary);
      this.reading.scrollLeft = 0;
      this.reading.title = list
        .map(
          (note) =>
            this.model.tracks[note.track].name +
            ' ' +
            pitchName(note.pitch) +
            ' · ' +
            this.model.where(note.tick) +
            ' · ' +
            round(note.length / this.model.ppq) +
            ' beats · v' +
            note.velocity,
        )
        .join('\n');
    }
    this.updateFields(first, list, isSingle);
  };
  observe = () => {
    this.model.on('selection', this.update, this.signal);
    this.model.on('audition', (isActive) => this.hear.classList.toggle('audition', isActive), this.signal);
    this.model.on(
      'transport',
      ({ active: isActive, loop: isLooping, audition }) => {
        this.context.textContent = isActive ? 'Stop' : 'In context';
        const isRepeating = isLooping && audition;
        this.hear.firstChild.textContent = isRepeating ? '■ ' : '▶ ';
        this.hear.querySelector('span').textContent = isRepeating ? 'Stop loop' : this.hear.dataset.label;
      },
      this.signal,
    );
    this.model.on(
      'preview',
      (message) => {
        if (!message) return this.update();
        this.reading.textContent = message;
      },
      this.signal,
    );
    this.model.on('nudge', ({ key, sign }) => this.shift(key, sign * this.step(key)), this.signal);
  };
  updateFields(first, list, isSingle) {
    for (const control of this.root.querySelectorAll('button,input')) control.disabled = !first;
    for (const [key, input] of this.controls) {
      const isMixed = list.some((note) => note[key] !== first[key]);
      const values = {
        pitch: () => pitchName(first.pitch),
        tick: () => round(this.model.seconds(first.tick)),
        length: () => round(first.length / this.model.ppq),
        velocity: () => first.velocity,
      };
      const descriptions = {
        pitch: isSingle ? 'Pitch' : 'Set the lowest starting pitch and transpose the group',
        tick: 'Start in seconds',
        length: 'Quarter notes',
        velocity: 'MIDI velocity from 1 to 127',
      };
      const isBlank = !first || (isMixed && ['length', 'velocity'].includes(key));
      input.value = isBlank ? '' : values[key]();
      input.placeholder = isMixed ? 'Mixed' : '-';
      input.title = descriptions[key];
    }
  }
}
