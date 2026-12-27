import { pitchName, chordName, clamp } from './score.mjs';
export class RollPassage {
  open(lanes, slice, signal) {
    this.lanes = lanes;
    this.slice = slice;
    this.signal = signal;
    this.lanes.innerHTML = `<div class="roll-head"><div class="ruler"><span>Scrub</span><div class="time-strip" role="slider" aria-label="Scrub visible measures" aria-orientation="horizontal" tabindex="0" title="Drag to scrub the video and MIDI together"></div></div>
  <div class="chords"><span>Chord</span><div></div></div>
  </div><div class="notes"></div><div class="cursor"><i></i></div><output class="scrub-time" hidden></output>`;
    this.ruler = this.lanes.querySelector('.time-strip');
    this.chords = this.lanes.querySelector('.chords div');
    this.notes = this.lanes.querySelector('.notes');
    this.cursor = this.lanes.querySelector('.cursor');
    this.timeLabel = this.lanes.querySelector('.scrub-time');
    this.left = this.slice[0].start;
    this.right = this.slice.at(-1).end;
    this.drag = null;
    this.scrubSession = null;
    this.pct = (tick) => (100 * (tick - this.left)) / (this.right - this.left) + '%';
    this.isVisible = (note) =>
      (this.roll.track === -1 || note.track === this.roll.track) &&
      note.tick < this.right &&
      note.tick + note.length > this.left;
    for (const name of ['pointercancel', 'pointerup', 'lostpointercapture'])
      this.lanes.addEventListener(name, this.finish, {
        signal: this.signal,
      });
    this.lanes.addEventListener('pointermove', this.move, {
      signal: this.signal,
    });
    this.bindPointer();
    this.bindPreview();
    this.bindKeys();
    this.draw();
    this.paint(this.roll.model.time, false);
    return {
      left: this.left,
      right: this.right,
      lanes: this.lanes,
      draw: this.draw,
      paint: this.paint,
      highlight: this.highlight,
      updateLoop: this.updateLoop,
      scrubbing: () => !!this.scrubSession || !!this.drag,
    };
  }
  constructor(roll) {
    this.roll = roll;
  }
  place = (node, start, end) => {
    node.style.left = this.pct(Math.max(this.left, start));
    node.style.width =
      'calc(' +
      (100 * (Math.min(this.right, end) - Math.max(this.left, start))) / (this.right - this.left) +
      '% - 1px)';
  };
  choose = (list, shouldExpand) => {
    let ids = list.map((note) => note.id);
    if (shouldExpand) {
      const set = new Set(this.roll.model.ids);
      for (const id of ids) set.has(id) ? set.delete(id) : set.add(id);
      if (set.size) ids = [...set];
    }
    this.roll.model.select(ids);
    this.roll.player.hear();
  };
  highlight = () => {
    for (const { n: note, button } of this.buttons)
      button.setAttribute('aria-pressed', this.roll.model.isSelected(note.id));
    for (const { list, button } of this.groups)
      button.setAttribute(
        'aria-pressed',
        list.length === this.roll.model.ids.length && list.every((note) => this.roll.model.isSelected(note.id)),
      );
  };
  updateLoop = () => {
    const range = this.roll.player.range;
    const marker = this.ruler.querySelector('.repeat-span');
    marker.hidden = !range || range.start >= this.right || range.end <= this.left;
    if (marker.hidden) return;
    marker.style.setProperty('--from', this.pct(Math.max(this.left, range.start)));
    marker.style.setProperty('--to', this.pct(Math.min(this.right, range.end)));
  };
  draw = () => {
    this.drawBeats();
    this.drawChords();
    this.drawRows();
    this.highlight();
  };
  drawBeats = () => {
    this.shown = this.roll.model.notes.filter(this.isVisible);
    this.buttons = [];
    this.groups = [];
    this.chords.replaceChildren();
    this.ruler.replaceChildren();
    this.roll.addElement(this.ruler, 'i', 'repeat-span');
    this.updateLoop();
    this.ruler.setAttribute('aria-valuemin', this.left);
    this.ruler.setAttribute('aria-valuemax', this.right);
    this.notes.replaceChildren();
    const background = this.roll.addElement(this.notes, 'div', 'grid');
    for (const bar of this.slice) {
      for (let i = 0; i < bar.beats; i++) {
        const start = bar.start + i * bar.beat;
        const measure = this.roll.addElement(
          this.ruler,
          'span',
          i ? 'beat-label' : 'beat-label downbeat',
          i ? i + 1 : bar.i + 1 + '.1',
        );
        this.place(measure, start, start + bar.beat);
        for (let j = 0; j < 4; j++) {
          const beatType = i ? 'beat' : 'bar';
          const line = this.roll.addElement(background, 'i', j ? 'sub' : beatType);
          line.style.left = this.pct(start + (bar.beat * j) / 4);
        }
      }
    }
  };
  drawChords = () => {
    for (const [index, list] of this.roll.chordsByTick.entries()) {
      const tick = list[0].tick;
      if (tick >= this.right) break;
      if (tick < this.left) continue;
      const name = chordName(list);
      const button = this.roll.addElement(this.chords, 'button', 'chord');
      this.roll.addElement(button, 'span', '', name);
      const stop = this.roll.chordsByTick[index + 1]?.[0].tick ?? this.right;
      this.place(button, tick, Math.min(stop, Math.max(...list.map((note) => note.tick + note.length))));
      button.dataset.tick = tick;
      button.title =
        'Play ' +
        name +
        ' · ' +
        list.map((note) => pitchName(note.pitch)).join(' ') +
        ' · ' +
        this.roll.model.where(tick);
      button.setAttribute('aria-label', button.title);
      button.onclick = (event) => {
        if (this.roll.track !== -1) this.roll.filter(-1);
        this.choose(list, event.shiftKey);
      };
      this.groups.push({
        button,
        list,
      });
    }
    if (!this.groups.length) this.roll.addElement(this.chords, 'em', '', 'No chord starts in this view');
  };
  drawRows = () => {
    this.rows = this.roll.pitchRows(this.shown);
    if (!this.rows.length) {
      const empty = this.roll.addElement(
        this.notes,
        'div',
        'no-notes',
        'No ' + (this.roll.tracks[this.roll.track]?.name ?? 'MIDI') + ' notes in this passage. ',
      );
      this.roll.addElement(empty, 'button', '', 'Show all tracks').onclick = () => this.roll.filter(-1);
    }
    this.notes.style.setProperty('--rows', Math.max(1, this.rows.length));
    for (const [rowIndex, row] of this.rows.entries()) {
      const shading = row.name.includes('♭') ? ' flat' : '';
      const lane = this.roll.addElement(this.notes, 'div', 'lane' + (row.drum ? ' kit' : shading));
      this.roll.addElement(lane, 'span', '', row.name);
      const line = this.roll.addElement(lane, 'div', 'staff-line');
      for (const note of row.list) this.addKey(line, note, rowIndex);
    }
  };
  addKey = (line, note, rowIndex) => {
    const part = this.roll.tracks[note.track];
    const name = this.roll.kitLabel(note);
    const button = this.roll.addElement(line, 'button', 'key');
    this.roll.addElement(button, 'span', '', name);
    button.dataset.id = note.id;
    const placeName = this.roll.model.where(note.tick);
    const desc =
      part.name +
      ' ' +
      name +
      ' · ' +
      placeName +
      ' · ' +
      Number((note.length / this.roll.model.ppq).toFixed(3)) +
      ' beats · v' +
      note.velocity;
    button.title = desc;
    button.setAttribute('aria-label', desc);
    button.id =
      this.roll.prefix +
      (note.tick < this.left ? 'tie-' + this.left + '-' : '') +
      part.name.replace(/[^a-z0-9]/gi, '') +
      '-' +
      name.replace('♭', 'b') +
      '-m' +
      (this.roll.model.at(note.tick).i + 1) +
      '-t' +
      note.tick +
      '-d' +
      note.length +
      '-v' +
      note.velocity;
    button.style.setProperty('--tone', part.color);
    button.classList.toggle('changed', this.roll.changes.has(note.id));
    this.place(button, note.tick, note.tick + note.length);
    const entry = {
      n: note,
      rowIndex,
      button,
    };
    this.buttons.push(entry);
    button.onpointerdown = (event) => this.startDrag(event, entry);
    button.onclick = (event) => {
      if (event.detail === 0) this.choose([note], event.shiftKey);
    };
  };
  paint = (position, isActive) => {
    this.lanes.classList.toggle('current', isActive);
    this.cursor.hidden = !isActive;
    const tick = clamp(position, this.left, this.right);
    this.ruler.style.setProperty('--play', (100 * (tick - this.left)) / (this.right - this.left) + 'cqw');
    this.cursor.style.transform = 'translateX(' + this.pct(tick) + ')';
    this.ruler.setAttribute('aria-valuenow', tick);
    this.ruler.setAttribute(
      'aria-valuetext',
      this.roll.model.where(tick) + ' · ' + this.roll.model.seconds(tick).toFixed(2) + ' seconds',
    );
    for (const { button, n: note } of this.buttons)
      button.classList.toggle(
        'playing',
        isActive && this.roll.player.active && note.tick <= tick && note.tick + note.length > tick,
      );
  };
  scrubAt = (event) => {
    const bounds = this.ruler.getBoundingClientRect();
    const ratio = clamp((event.clientX - bounds.left) / bounds.width, 0, 1);
    const tick = Math.min(
      this.right === this.roll.model.end ? this.right : this.right - 1,
      Math.round(this.left + ratio * (this.right - this.left)),
    );
    this.timeLabel.textContent = this.roll.model.seconds(tick).toFixed(2) + ' s';
    this.timeLabel.hidden = false;
    this.timeLabel.style.transform =
      'translateX(' +
      clamp(
        bounds.left - this.lanes.getBoundingClientRect().left + ratio * bounds.width - 32,
        0,
        this.lanes.clientWidth - 64,
      ) +
      'px)';
    if (this.scrubSession) this.roll.player.scrub(tick);
  };
  bindPointer = () => {
    this.lanes.addEventListener(
      'pointerdown',
      (event) => {
        if (
          this.drag ||
          this.scrubSession ||
          event.button !== 0 ||
          !event.isPrimary ||
          event.target.closest('button,.lane>span,.no-notes')
        )
          return;
        if (!event.target.closest('.time-strip,.notes,.chords>div')) return;
        if (event.pointerType === 'touch' && event.target.closest('.notes')) {
          this.pendingTouch = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
          };
          return;
        }
        this.startScrub(event);
      },
      {
        signal: this.signal,
      },
    );
  };
  startScrub = (event) => {
    this.scrubSession = {
      id: event.pointerId,
      resume: this.roll.player.active,
    };
    this.lanes.setPointerCapture(event.pointerId);
    this.ruler.focus({
      preventScroll: true,
    });
    this.roll.player.pause();
    this.lanes.classList.add('scrubbing');
    this.scrubAt(event);
  };
  bindPreview = () => {
    this.lanes.addEventListener(
      'pointermove',
      (event) => {
        if (this.pendingTouch?.id === event.pointerId) {
          const dx = Math.abs(event.clientX - this.pendingTouch.x);
          const dy = Math.abs(event.clientY - this.pendingTouch.y);
          if (Math.max(dx, dy) < 8) return;
          this.pendingTouch = null;
          if (dx > dy) this.startScrub(event);
        }
        if (
          this.scrubSession
            ? this.scrubSession.id === event.pointerId
            : !this.drag && event.target.closest('.time-strip')
        )
          return this.scrubAt(event);
        if (!this.scrubSession) this.timeLabel.hidden = true;
      },
      {
        signal: this.signal,
      },
    );
    this.lanes.addEventListener(
      'pointerleave',
      () => {
        if (!this.scrubSession) this.timeLabel.hidden = true;
      },
      {
        signal: this.signal,
      },
    );
    for (const type of ['pointerup', 'lostpointercapture', 'pointercancel']) {
      this.lanes.addEventListener(
        type,
        (event) => {
          if (this.pendingTouch?.id === event.pointerId) {
            this.pendingTouch = null;
            if (event.type === 'pointerup') {
              this.scrubSession = {
                id: event.pointerId,
                resume: this.roll.player.active,
              };
              this.roll.player.pause();
            }
          }
          if (!this.scrubSession || this.scrubSession.id !== event.pointerId) return;
          const shouldResume = this.scrubSession.resume && event.type === 'pointerup';
          if (event.type === 'pointerup') this.scrubAt(event);
          this.scrubSession = null;
          this.timeLabel.hidden = true;
          this.lanes.classList.remove('scrubbing');
          if (shouldResume && this.roll.model.time < this.roll.model.end) this.roll.player.play();
        },
        {
          signal: this.signal,
        },
      );
    }
  };
  bindKeys = () => {
    this.ruler.addEventListener(
      'keydown',
      (event) => {
        const step = event.shiftKey ? this.roll.model.ppq : this.roll.settings.step();
        const to = {
          ArrowLeft: this.roll.model.time - step,
          ArrowRight: this.roll.model.time + step,
          ArrowUp: this.roll.model.time + step,
          ArrowDown: this.roll.model.time - step,
          Home: this.left,
          End: this.right,
        }[event.key];
        if (to === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        this.roll.player.seek(to);
      },
      {
        signal: this.signal,
      },
    );
  };
  startDrag = (event, item) => {
    if (event.button !== 0 || this.drag || this.scrubSession) return;
    const { button, n: note } = item;
    const rect = button.getBoundingClientRect();
    const pointerX = event.clientX;
    const isResizing =
      (event.pointerType === 'touch' &&
        button.getAttribute('aria-pressed') === 'true' &&
        pointerX >= rect.right - 2 &&
        note.tick + note.length <= this.right) ||
      (rect.width > 15 &&
        rect.right - pointerX <= Math.min(7, rect.width * 0.24) &&
        note.tick + note.length <= this.right);
    this.roll.player.pause();
    button.setPointerCapture(event.pointerId);
    this.drag = {
      id: event.pointerId,
      x: pointerX,
      y: event.clientY,
      item,
      resize: isResizing,
      active: false,
      shift: event.shiftKey,
      dt: 0,
      dp: 0,
      ticksPerPixel: (this.right - this.left) / this.ruler.clientWidth,
      rowHeight: this.notes.clientHeight / this.rows.length,
    };
  };
  move = (event) => {
    if (!this.drag || this.drag.id !== event.pointerId) return;
    const dx = event.clientX - this.drag.x;
    const dy = this.drag.y - event.clientY;
    if (!this.drag.active && Math.hypot(dx, dy) < 4) return;
    const {
      item: { n: note },
      resize: isResizing,
    } = this.drag;
    if (!this.drag.active && !this.roll.model.isSelected(note.id)) this.roll.model.select([note.id]);
    this.drag.active = true;
    const step = this.roll.settings.step();
    this.drag.dt = Math.round((dx * this.drag.ticksPerPixel) / step) * step;
    const source = this.drag.item.rowIndex;
    const destination = clamp(source - Math.round(dy / this.drag.rowHeight), 0, this.rows.length - 1);
    this.drag.dp =
      isResizing || this.rows[source].drum !== this.rows[destination].drum
        ? 0
        : this.rows[destination].pitch - note.pitch;
    for (const { button, n: selectedNote, rowIndex } of this.buttons)
      if (this.roll.model.isSelected(selectedNote.id)) {
        const tick = selectedNote.tick + (isResizing ? 0 : this.drag.dt);
        const duration = selectedNote.length + (isResizing ? this.drag.dt : 0);
        this.place(button, tick, tick + duration);
        const rowNumber = this.rows.findIndex(
          (row) => row.pitch === selectedNote.pitch + this.drag.dp && row.drum === this.rows[rowIndex].drum,
        );
        button.style.transform =
          'translateY(' + (rowNumber < 0 ? 0 : rowNumber - rowIndex) * this.drag.rowHeight + 'px)';
        button.classList.add('dragging');
        button.firstChild.textContent = this.roll.kitLabel({
          ...selectedNote,
          pitch: selectedNote.pitch + this.drag.dp,
        });
      }
    const message = isResizing
      ? 'Length ' + Number(((note.length + this.drag.dt) / this.roll.model.ppq).toFixed(3)) + ' beats'
      : pitchName(note.pitch + this.drag.dp) + ' · ' + this.roll.model.where(note.tick + this.drag.dt);
    this.roll.model.send('preview', message);
  };
  finish = (event) => {
    if (!this.drag || this.drag.id !== event.pointerId) return;
    const {
      item: { n: note },
      resize: isResizing,
      shift,
      active: isActive,
      dt,
      dp,
    } = this.drag;
    this.drag = null;
    this.roll.model.send('preview', '');
    if (event.type !== 'pointerup') {
      this.draw();
      this.roll.sync(this.roll.model.time);
      return;
    }
    if (!isActive) {
      this.choose([note], shift);
      return;
    }
    const ok = this.roll.model.edit((selectedNote) =>
      isResizing
        ? {
            length: selectedNote.length + dt,
          }
        : {
            tick: selectedNote.tick + dt,
            pitch: selectedNote.pitch + dp,
          },
    );
    if (ok) return this.roll.player.hear();
    this.draw();
    this.roll.sync(this.roll.model.time);
  };
}
