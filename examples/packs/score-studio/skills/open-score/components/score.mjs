function sameNote(first, second) {
  return (
    first === second ||
    (first.id === second.id &&
      first.track === second.track &&
      first.tick === second.tick &&
      first.length === second.length &&
      first.pitch === second.pitch &&
      first.velocity === second.velocity)
  );
}
export const clamp = (value, lower, upper) => Math.max(lower, Math.min(upper, value));
const names = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
export const pitchName = (pitch) => names[pitch % 12] + (Math.floor(pitch / 12) - 1);
export function chordName(list) {
  const pitches = [...new Set(list.map((note) => note.pitch % 12))];
  const types = {
    '0,4,7': '',
    '0,3,7': 'm',
    '0,7': '5',
    '0,4,7,10': '7',
    '0,3,7,10': 'm7',
    '0,4,7,11': 'maj7',
    '0,3,6': 'dim',
    '0,5,7': 'sus4',
    '0,2,7': 'sus2',
  };
  for (const root of pitches) {
    const keyName = pitches
      .map((pitchClass) => (pitchClass - root + 12) % 12)
      .sort((firstValue, secondValue) => firstValue - secondValue)
      .join(',');
    if (types[keyName] != null) return names[root] + types[keyName];
  }
  return pitches.map((pitchClass) => names[pitchClass]).join(' ');
}
export function createScore(project, initialNotes) {
  return new Score().open(project, initialNotes);
}
class Score {
  open(project, initialNotes) {
    this.project = project;
    const { ppq, tempo, tracks } = this.project;
    this.ppq = ppq;
    this.tracks = tracks;
    this.seconds = (tick) => (tick * 60) / (this.ppq * tempo);
    this.ticks = (time) => Math.round((time * this.ppq * tempo) / 60);
    this.mapBars();
    this.original = this.project.notes.map((note) =>
      Object.freeze({
        ...note,
      }),
    );
    this.notes = this.original;
    this.selection = new Set();
    this.ids = [];
    this.indices = new Map(this.original.map((note, index) => [note.id, index]));
    this.time = 0;
    this.wireEvents();
    if (initialNotes) {
      if (
        initialNotes.length !== this.original.length ||
        initialNotes.some(
          (note, index) => note.id !== this.original[index].id || note.track !== this.original[index].track,
        )
      )
        throw Error('This draft belongs to a different score.');
      this.notes = initialNotes.map((note) =>
        Object.freeze({
          ...note,
        }),
      );
    }
    const invalid = this.validate(this.notes);
    if (invalid) throw Error(invalid);
    this.changes = () => this.original.filter((before, index) => !sameNote(before, this.notes[index]));
    return this.controls();
  }
  validate = (list) => {
    const held = new Map();
    const seen = new Set();
    for (const note of [...list].sort((firstValue, secondValue) => firstValue.tick - secondValue.tick)) {
      const { track, tick, length, pitch, velocity, id } = note;
      if (
        !this.tracks[track] ||
        !Number.isInteger(id) ||
        seen.has(id) ||
        ![tick, length, pitch, velocity].every(Number.isInteger)
      )
        return 'Invalid MIDI note.';
      seen.add(id);
      if (pitch < 0 || pitch > 127 || velocity < 1 || velocity > 127)
        return 'Keep pitch between 0 and 127 and velocity between 1 and 127.';
      if (tick < 0 || length < 1 || tick + length > this.end) return 'Keep the whole note inside the score.';
      const key = track + '/' + pitch;
      if (held.get(key) > tick)
        return this.tracks[track].name + ' already has ' + pitchName(pitch) + ' here. Shorten or move it first.';
      held.set(key, tick + length);
    }
  };
  snapshot = () => {
    return {
      notes: this.notes,
      ids: this.ids,
    };
  };
  setSelection(list) {
    this.selection = new Set(list.filter((id) => this.indices.has(id)));
    this.ids = [...this.selection];
  }
  apply = (state) => {
    this.notes = state.notes;
    if (
      this.indices.size !== this.notes.length ||
      this.notes.some((note, index) => this.indices.get(note.id) !== index)
    )
      this.indices = new Map(this.notes.map((note, index) => [note.id, index]));
    this.setSelection(state.ids);
    this.send('change', this.notes);
    this.send('selection', this.ids);
  };
  commit = (list, selection = this.ids) => {
    const error = this.validate(list);
    if (error) {
      this.send('notice', error);
      return false;
    }
    if (list.every((note, index) => sameNote(note, this.notes[index]))) return false;
    this.past.push(this.snapshot());
    if (this.past.length > 128) this.past.shift();
    this.future.length = 0;
    this.apply({
      notes: list,
      ids: selection,
    });
    return true;
  };
  history = (from, to) => {
    if (!from.length) return;
    to.push(this.snapshot());
    this.apply(from.pop());
  };
  edit = (changes) => {
    const list = this.notes.map((note) =>
      this.selection.has(note.id)
        ? {
            ...note,
            ...changes(note),
          }
        : note,
    );
    const hasTimingChange = list.some((note, index) => note.tick !== this.notes[index].tick);
    let wasTrimmed = false;
    if (hasTimingChange) {
      const neighbors = new Map();
      for (const note of list.slice().sort((firstValue, secondValue) => secondValue.tick - firstValue.tick)) {
        const keyName = note.track + '/' + note.pitch;
        const next = neighbors.get(keyName);
        if (next && next.tick > note.tick && note.tick + note.length > next.tick) {
          list[this.indices.get(note.id)] = {
            ...note,
            length: next.tick - note.tick,
          };
          wasTrimmed = true;
        }
        neighbors.set(keyName, note);
      }
    }
    const applied = this.commit(list);
    if (applied && wasTrimmed)
      this.send('notice', 'Shortened overlapping notes of the same pitch. Undo restores their lengths.');
    return applied;
  };
  controls() {
    const instance = this;
    return {
      project: this.project,
      ppq: this.ppq,
      bars: this.bars,
      tracks: this.tracks,
      seconds: this.seconds,
      ticks: this.ticks,
      end: this.end,
      at: this.at,
      where: this.where,
      original: this.original,
      position: this.position,
      select: this.select,
      selected: this.selected,
      isSelected: (id) => this.selection.has(id),
      getNote: (id) => this.notes[this.indices.get(id)],
      on: this.on,
      send: this.send,
      commit: this.commit,
      edit: this.edit,
      changes: this.changes,
      get time() {
        return instance.time;
      },
      get notes() {
        return instance.notes;
      },
      get ids() {
        return instance.ids;
      },
      get canUndo() {
        return !!instance.past.length;
      },
      get canRedo() {
        return !!instance.future.length;
      },
      undo: () => this.history(this.past, this.future),
      redo: () => this.history(this.future, this.past),
      reset: () => this.commit(this.original),
    };
  }
  mapBars() {
    this.end = 0;
    this.bars = this.project.bars.map(({ name, beats, unit = 4 }, barIndex) => {
      const start = this.end;
      const beat = (this.ppq * 4) / unit;
      this.end += beats * beat;
      return {
        start,
        end: this.end,
        beat,
        beats,
        unit,
        name,
        i: barIndex,
      };
    });
    this.at = (tick) => this.bars.find((measure) => measure.end > tick) ?? this.bars.at(-1);
    this.where = (tick) => {
      const secondValue = this.at(tick);
      return (
        'M' +
        (secondValue.i + 1) +
        ' · Beat ' +
        Number((1 + (tick - secondValue.start) / secondValue.beat).toFixed(3))
      );
    };
  }
  wireEvents() {
    const events = new EventTarget();
    this.past = [];
    this.future = [];
    this.send = (name, detail) =>
      events.dispatchEvent(
        new CustomEvent(name, {
          detail,
        }),
      );
    this.on = (name, callback, signal) =>
      events.addEventListener(name, (event) => callback(event.detail), {
        signal,
      });
    this.position = (tick) => {
      this.time = clamp(Math.round(tick), 0, this.end);
      this.send('position', this.time);
    };
    this.select = (list) => {
      this.setSelection(list);
      this.send('selection', this.ids);
    };
    this.selected = () =>
      this.ids
        .map((id) => this.notes[this.indices.get(id)])
        .sort(
          (firstValue, secondValue) => firstValue.tick - secondValue.tick || firstValue.pitch - secondValue.pitch,
        );
  }
}
