import { RollPassage } from './passage.mjs';
import { pitchName } from './score.mjs';
export function mountRoll(root, model, player, settings) {
  return new PianoRoll().open(root, model, player, settings);
}
class PianoRoll {
  open(root, model, player, settings) {
    this.root = root;
    this.model = model;
    this.player = player;
    this.settings = settings;
    this.life = new AbortController();
    const { signal } = this.life;
    this.signal = signal;
    this.root.innerHTML = `<div class="roll-options"><div class="legend"></div>
  <label class="tone"><span>Piano sound</span><select aria-label="Piano sound" data-action="piano" title="Preview a piano sound for melody and harmony"></select></label>
  <button class="play-bar" data-action="bar" title="Play this measure with the current mix. Turn on Loop to repeat it.">Play bar</button><select aria-label="Visible measures" class="zoom"><option value="1">1 bar</option><option selected value="2">2 bars</option><option value="0">All bars</option></select></div>
  <div class="roll-scroll" role="region" tabindex="0" aria-label="Scroll through the piano roll"></div>`;
    const find = (selector) => this.root.querySelector(selector);
    this.zoom = find('.zoom');
    this.legend = find('.legend');
    this.viewport = find('.roll-scroll');
    const { tracks, bars } = this.model;
    this.tracks = tracks;
    this.bars = bars;
    const instrument = find('[data-action=piano]');
    instrument.parentElement.hidden = this.player.pianos.length < 2;
    for (const [id, name] of this.player.pianos) instrument.add(new Option(name, id));
    instrument.value = this.player.piano;
    this.model.on(
      'piano',
      (sound) => {
        instrument.value = sound;
      },
      this.signal,
    );
    instrument.onchange = () => this.player.choosePiano(instrument.value);
    this.barButton = find('.play-bar');
    this.barButton.onclick = () => {
      if (this.player.active) {
        this.player.pause();
        return;
      }
      const bar = this.model.at(this.model.time);
      this.player.play(bar.start, bar.end, bar.start);
    };
    this.prefix = this.root.closest('[data-score-id]')?.dataset.scoreId ?? '';
    this.track = -1;
    this.pages = [];
    if (this.root.clientWidth && this.root.clientWidth < 510) this.zoom.value = 1;
    this.kitLabel = (note) => this.tracks[note.track].kit?.[note.pitch] ?? pitchName(note.pitch);
    this.isKeys = (note) => this.tracks[note.track].voice === 'piano';
    this.addTracks();
    this.indexScore();
    this.bindScore();
    this.render(true);
    return () => {
      this.listeners.abort();
      this.life.abort();
      this.root.replaceChildren();
    };
  }
  addElement = (parent, tag, cls, text) => {
    const child = document.createElement(tag);
    if (cls) child.className = cls;
    if (text != null) child.textContent = text;
    parent.append(child);
    return child;
  };
  filter = (tick) => {
    this.track = tick;
    Array.from(this.legend.children).forEach((secondValue, index) => {
      secondValue.setAttribute('aria-pressed', index - 1 === this.track);
    });
    this.render(true);
  };
  addTracks = () => {
    for (const [index, tr] of [
      {
        name: 'All',
      },
      ...this.tracks,
    ].entries()) {
      const itemIndex = index - 1;
      const button = this.addElement(this.legend, 'button', '', tr.name);
      if (itemIndex >= 0) button.style.setProperty('--tone', tr.color);
      button.setAttribute('aria-pressed', itemIndex === -1);
      button.title = itemIndex < 0 ? 'Show all tracks' : 'Show only ' + tr.name + ' on the roll';
      button.onclick = () => this.filter(this.track === itemIndex ? -1 : itemIndex);
    }
  };
  indexScore = () => {
    this.previousNotes = this.model.notes;
    this.changes = new Set(this.model.changes().map((note) => note.id));
    const groups = new Map();
    for (const note of this.previousNotes) {
      if (!this.isKeys(note)) continue;
      if (!groups.has(note.tick)) groups.set(note.tick, []);
      groups.get(note.tick).push(note);
    }
    this.chordsByTick = [...groups.values()]
      .filter((group) => group.length > 1)
      .sort((first, second) => first[0].tick - second[0].tick);
    for (const group of this.chordsByTick) group.sort((first, second) => first.pitch - second.pitch);
  };
  refresh = (list) => {
    const affected = new Set();
    const include = (note) => {
      for (const page of this.pages) {
        if (page.left >= note.tick + note.length) break;
        if (page.right > note.tick) affected.add(page);
      }
    };
    list.forEach((note, index) => {
      if (this.previousNotes[index] === note) return;
      include(note);
      include(this.previousNotes[index]);
    });
    const focusedId = document.activeElement?.dataset.id;
    this.indexScore();
    for (const page of affected) page.draw();
    this.sync(this.model.time);
    if (focusedId)
      this.viewport.querySelector('[data-id="' + focusedId + '"]')?.focus({
        preventScroll: true,
      });
  };
  revealSelection = () => {
    if (!this.viewport.clientHeight) return;
    const selected = this.model.selected()[0];
    if (!selected) return;
    const page = this.pages.find((section) => selected.tick >= section.left && selected.tick < section.right);
    page?.mount?.();
    const key = page?.lanes.querySelector('[data-id="' + selected.id + '"]');
    if (!key) return;
    const bounds = this.viewport.getBoundingClientRect();
    const rect = key.getBoundingClientRect();
    const top = bounds.top + page.lanes.querySelector('.roll-head').offsetHeight;
    const down = rect.bottom - bounds.bottom;
    if (down > 0) this.viewport.scrollTop += Math.ceil(down) + 6;
    if (rect.top < top) this.viewport.scrollTop -= Math.ceil(top - rect.top) + 6;
  };
  follow = (page) => {
    if (!page || !this.viewport.clientHeight) return;
    this.viewport.scrollTop = page.lanes.offsetTop + page.lanes.clientTop;
  };
  sync = (tick, shouldSeek = false) => {
    const label = this.player.active ? 'Stop' : '▶ Bar ' + (this.model.at(tick).i + 1);
    if (this.barButton.textContent !== label) this.barButton.textContent = label;
    const dest = this.pages.find((page) => tick >= page.left && tick < page.right) ?? this.pages.at(-1);
    if (this.current !== dest) {
      this.current?.paint(tick, false);
      this.current = dest;
      this.follow(this.current);
    }
    if (shouldSeek && !this.player.active && !this.current.scrubbing()) {
      const distance = this.current.lanes.offsetTop + this.current.lanes.clientTop - this.viewport.scrollTop;
      if (distance > 1 || distance + this.current.lanes.clientHeight < this.viewport.clientHeight - 1)
        this.follow(this.current);
    }
    this.current.paint(tick, true);
  };
  pitchRows = (shown) => {
    const laneKey = (note) => (this.tracks[note.track].voice === 'drums' ? 'drum' : 'pitch') + note.pitch;
    const rows = [];
    for (const note of shown.slice().sort((firstValue, secondValue) => firstValue.tick - secondValue.tick)) {
      const key = laneKey(note);
      let row = rows.find((rowNumber) => rowNumber.key === key && rowNumber.last <= note.tick);
      if (!row) {
        row = {
          key,
          pitch: note.pitch,
          drum: this.tracks[note.track].voice === 'drums',
          name: this.kitLabel(note),
          list: [],
        };
        rows.push(row);
      }
      row.last = note.tick + note.length;
      row.list.push(note);
    }
    rows.sort(
      (firstValue, secondValue) =>
        Number(firstValue.drum) - Number(secondValue.drum) || secondValue.pitch - firstValue.pitch,
    );
    return rows;
  };
  deferredPassage = (lanes, slice) => {
    const left = slice[0].start;
    const right = slice.at(-1).end;
    let mounted;
    let lifetime;
    const measure = () => {
      const rows = this.pitchRows(
        this.model.notes.filter(
          (note) =>
            (this.track === -1 || note.track === this.track) &&
            note.tick < right &&
            note.tick + note.length > left,
        ),
      );
      lanes.style.setProperty('--rows', Math.max(1, rows.length));
    };
    measure();
    const mount = () => {
      if (mounted) return mounted;
      lifetime = new AbortController();
      mounted = this.passage(lanes, slice, lifetime.signal);
      return mounted;
    };
    const release = () => {
      if (!mounted || lanes.contains(document.activeElement) || mounted.scrubbing()) return;
      lifetime.abort();
      lanes.replaceChildren();
      mounted = null;
    };
    this.listeners.signal.addEventListener('abort', () => lifetime?.abort(), {
      once: true,
    });
    return {
      left,
      right,
      lanes,
      mount,
      release,
      draw() {
        measure();
        mounted?.draw();
      },
      paint(tick, isActive) {
        mount().paint(tick, isActive);
      },
      highlight() {
        mounted?.highlight();
      },
      scrubbing() {
        return mounted?.scrubbing() ?? false;
      },
      updateLoop() {
        mounted?.updateLoop();
      },
    };
  };
  watchPages = () => {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const page = this.pages[Number(entry.target.dataset.page)];
          if (page?.lanes !== entry.target) continue;
          if (entry.isIntersecting) page.mount();
          if (!entry.isIntersecting && page !== this.current) page.release();
        }
      },
      {
        root: this.viewport,
        rootMargin: '100% 0px',
      },
    );
    this.listeners.signal.addEventListener('abort', () => observer.disconnect(), {
      once: true,
    });
    for (const page of this.pages) observer.observe(page.lanes);
  };
  render = (shouldJump = false) => {
    const focusedId = document.activeElement?.dataset?.id;
    const oldOffset = this.current ? this.viewport.scrollTop - this.current.lanes.offsetTop : 0;
    this.listeners?.abort();
    this.listeners = new AbortController();
    const size = +this.zoom.value || this.bars.length;
    this.pages = [];
    this.current = null;
    const batch = document.createDocumentFragment();
    const isVirtual = this.bars.length > size * 4;
    for (let i = 0; i < this.bars.length; i += size) {
      const lanes = this.addElement(batch, 'section', 'lanes');
      const slice = this.bars.slice(i, i + size);
      lanes.setAttribute('aria-label', 'Measures ' + (i + 1) + ' to ' + (i + slice.length));
      lanes.dataset.page = this.pages.length;
      this.pages.push(
        isVirtual ? this.deferredPassage(lanes, slice) : this.passage(lanes, slice, this.listeners.signal),
      );
    }
    this.viewport.replaceChildren(batch);
    if (isVirtual) this.watchPages();
    this.sync(this.model.time);
    if (!shouldJump) this.viewport.scrollTop = this.current.lanes.offsetTop + oldOffset;
    if (focusedId)
      this.viewport.querySelector('[data-id="' + focusedId + '"]')?.focus({
        preventScroll: true,
      });
  };
  passage = (lanes, slice, signal) => new RollPassage(this).open(lanes, slice, signal);
  bindScore = () => {
    const resizeObserver = new ResizeObserver(() => {
      if (!this.current || !this.viewport.clientHeight || this.current.scrubbing()) return;
      this.follow(this.current);
      if (this.model.selected()[0]?.tick === this.model.time) this.revealSelection();
    });
    resizeObserver.observe(this.viewport);
    this.signal.addEventListener('abort', () => resizeObserver.disconnect(), { once: true });
    this.zoom.onchange = () => {
      this.render(true);
      if (this.model.selected()[0]?.tick === this.model.time) this.revealSelection();
    };
    this.model.on('position', (tick) => this.sync(tick, true), this.signal);
    this.model.on(
      'selection',
      () =>
        this.pages.forEach((page) => {
          page.highlight();
        }),
      this.signal,
    );
    this.model.on('change', this.refresh, this.signal);
    this.model.on('focus-note', this.revealSelection, this.signal);
    this.model.on(
      'transport',
      () => {
        for (const page of this.pages) page.updateLoop();
        this.sync(this.model.time);
      },
      this.signal,
    );
    this.model.on(
      'reveal',
      () => {
        if (this.track !== -1) this.filter(-1);
        this.follow(this.current);
        if (this.model.selected()[0]?.tick === this.model.time) this.revealSelection();
      },
      this.signal,
    );
  };
}
