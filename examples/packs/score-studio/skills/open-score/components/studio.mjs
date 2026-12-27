import { connectDraft } from './shared-draft.mjs';
import { createScore, pitchName } from './score.mjs';
import { mountRoll } from './roll.mjs';
import { mountInspector } from './inspector.mjs';
import { mountSheet } from './sheet.mjs';
import { createSampler } from './sampler.mjs';
import { createTransport, mountTransport } from './transport.mjs';
import { midiFile } from './midi-file.mjs';
export function mountStudio(root, options) {
  return new Studio().open(root, options);
}
class Studio {
  open(
    root,
    { project, layout, samples, initialTick = 0, initialIds = [], storageKey, sampler, initialNotes, shared },
  ) {
    this.root = root;
    this.project = project;
    this.storageKey = storageKey;
    this.shared = shared;
    this.initialTick = initialTick;
    this.initialIds = initialIds;
    this.model = createScore(this.project, this.shared?.notes ?? initialNotes);
    this.life = new AbortController();
    const { signal } = this.life;
    this.signal = signal;
    this.find = (selector) => this.root.querySelector(selector);
    this.actionButton = (keyName) => this.find('[data-action="' + keyName + '"]');
    this.media = this.find('video');
    this.paper = this.find('.paper');
    this.panel = this.find('.studio-controls');
    const instrument = sampler ?? createSampler(samples, this.model.tracks);
    if (this.project.pianoSound) instrument.setPiano?.(this.project.pianoSound);
    this.player = createTransport(this.model, this.media, instrument);
    this.buildPanel();
    this.isFramed = window.parent !== window;
    this.canStore = !!this.storageKey && !this.isFramed && !this.shared;
    this.view = 'roll';
    this.status = this.find('.status');
    this.dialog = this.find('dialog');
    this.model.on('notice', this.notice, this.signal);
    this.status.onclick = this.hint;
    instrument.prepare?.().catch(() => this.notice('Could not preload instruments. Press play to retry.'));
    this.actionButton('save').hidden = this.isFramed;
    this.restoreLocal();
    const settings = {
      step: () => this.model.ppq / 4,
    };
    this.dispose = [
      mountTransport(this.find('.transport'), this.model, this.player),
      mountInspector(this.find('.inspector'), this.model, this.player, settings),
      mountRoll(this.find('.roll'), this.model, this.player, settings),
      mountSheet(this.paper, this.model, this.player, layout),
    ];
    this.mountMeasures();
    this.bindViews();
    this.bindDraft();
    this.bindHistory();
    this.watchHistory();
    this.root.addEventListener('keydown', this.keyboard, {
      signal: this.signal,
    });
    this.bindVideo();
    return this.controls();
  }
  hint = () => {
    this.status.classList.remove('warning');
    const reference = this.project.referenceNote ? this.project.referenceNote + ' ' : '';
    this.status.textContent =
      this.view === 'roll'
        ? 'Scroll for more notes and measures · Drag the ruler to scrub · Shift-click to group · Drag a note or its right edge to edit'
        : reference + 'Draft changes stay in the MIDI editor.';
  };
  notice = (message) => {
    this.status.classList.add('warning');
    this.status.textContent = message;
  };
  restoreLocal = () => {
    if (this.canStore) {
      try {
        const stored = localStorage.getItem(this.storageKey);
        if (stored) {
          const list = JSON.parse(stored);
          if (
            !Array.isArray(list) ||
            list.length !== this.model.original.length ||
            list.some(
              (note, index) =>
                note.id !== this.model.original[index].id || note.track !== this.model.original[index].track,
            )
          )
            throw Error('Obsolete draft');
          this.model.commit(list);
        }
      } catch {
        this.canStore = false;
        this.notice('Local storage unavailable. Use Save MIDI to keep your draft.');
      }
    }
  };
  measureButton = (bar) => {
    const barButton = document.createElement('button');
    barButton.append(String(bar.i + 1));
    const label = document.createElement('span');
    label.textContent = bar.name;
    barButton.append(label);
    barButton.title = 'Measure ' + (bar.i + 1) + ' · ' + bar.name + ' · ' + bar.beats + '/' + bar.unit;
    barButton.setAttribute('aria-label', barButton.title);
    barButton.onclick = () => this.player.seek(bar.start);
    return barButton;
  };
  setupJump = () => {
    this.measureInput.type = 'number';
    this.measureInput.setAttribute('aria-label', 'Jump to measure');
    this.measureInput.min = 1;
    this.measureInput.max = this.model.bars.length;
  };
  jumpTo = (index) => {
    if (this.model.bars[index]) this.player.seek(this.model.bars[index].start);
    this.measureInput.value = this.model.at(this.model.time).i + 1;
  };
  stepButton = (step, title) => {
    const button = document.createElement('button');
    button.textContent = step > 0 ? '›' : '‹';
    button.setAttribute('aria-label', title);
    button.onclick = () => this.jumpTo(this.model.at(this.model.time).i + step);
    return button;
  };
  setupBars = () => {
    if (this.hasJump) {
      this.barStrip.classList.add('long-score');
      this.barStrip.append(this.back, this.measureInput, this.visibleBars, this.forward);
    }
    if (!this.hasJump) this.barStrip.append(this.visibleBars);
  };
  drawBars = (index) => {
    const first = Math.max(0, Math.min(index - 1, this.model.bars.length - this.windowSize));
    this.visibleBars.replaceChildren(
      ...this.model.bars.slice(first, first + this.windowSize).map(this.measureButton),
    );
    this.visibleBars.children[index - first].setAttribute('aria-pressed', 'true');
    this.back.disabled = index === 0;
    this.forward.disabled = index === this.model.bars.length - 1;
    if (document.activeElement !== this.measureInput) this.measureInput.value = index + 1;
  };
  viewAs = (next) => {
    if (this.view !== next) {
      this.view = next;
      if (!this.player.active) this.player.pause();
      this.player.use(this.view === 'sheet' ? 'mix' : 'draft');
    }
    for (const name of ['roll', 'sheet']) this.actionButton(name).setAttribute('aria-pressed', this.view === name);
    this.find('.workspace').hidden = this.view !== 'roll';
    this.find('.reference').hidden = this.paper.hidden = this.view === 'roll';
    this.root.dataset.view = this.view;
    if (this.view === 'roll') this.model.send('reveal');
    if (this.view === 'sheet') this.model.send('sheet-open');
    if (!this.status.classList.contains('warning')) this.hint();
  };
  bindViews = () => {
    this.actionButton('roll').onclick = () => this.viewAs('roll');
    this.actionButton('sheet').onclick = () => this.viewAs('sheet');
    this.actionButton('save').onclick = () => {
      const link = document.createElement('a');
      link.download = this.project.title + ' - draft.mid';
      const payload = Array.from(midiFile(this.model), (byte) => String.fromCharCode(byte)).join('');
      link.setAttribute('href', 'data:audio/midi;base64,' + btoa(payload));
      link.click();
    };
  };
  bindDraft = () => {
    if (this.shared) {
      const badge = this.find('.sync-state');
      badge.hidden = false;
      const positionBadge = () => {
        const isCompact = this.root.clientWidth <= 550 && this.view === 'roll';
        const parent = isCompact ? this.find('.inspector') : this.find('.views');
        if (badge.parentNode === parent) return;
        parent.insertBefore(badge, isCompact ? null : this.actionButton('changes'));
      };
      const observer = new ResizeObserver(positionBadge);
      observer.observe(this.root);
      this.model.on('sheet-open', positionBadge, this.signal);
      this.model.on('reveal', positionBadge, this.signal);
      this.signal.addEventListener('abort', () => observer.disconnect(), {
        once: true,
      });
      positionBadge();
      this.actionButton('export').hidden = this.isFramed;
      this.actionButton('export').onclick = () => this.actionButton('save').click();
      this.actionButton('copy').onclick = () => {
        const text = this.dialog.querySelector('textarea');
        text.hidden = false;
        text.value = JSON.stringify({
          title: this.project.title,
          ppq: this.project.ppq,
          tempo: this.project.tempo,
          notes: this.model.notes,
        });
        text.select();
      };
      connectDraft(
        this.model,
        this.shared,
        {
          badge,
          notify: this.actionButton('notify'),
          retry: this.actionButton('retry'),
          message: this.dialog.querySelector('p'),
          recovery: this.dialog.querySelector('.recovery'),
        },
        this.signal,
      );
    }
  };
  showHistory = () => {
    this.player.pause();
    const list = this.model.changes();
    const draftMessage = this.canStore
      ? 'This browser saves edits locally. The movie and original score stay intact.'
      : 'Use Save MIDI before closing.';
    if (!this.shared)
      this.dialog.querySelector('p').textContent =
        (!list.length ? 'The MIDI matches the original. ' : '') +
        (this.isFramed
          ? 'Edits last while this view stays open. Open the standalone editor for autosave and MIDI export.'
          : draftMessage);
    const ol = this.dialog.querySelector('ol');
    ol.replaceChildren();
    const describe = (note) =>
      pitchName(note.pitch) +
      ' · ' +
      Number(this.model.seconds(note.tick).toFixed(4)) +
      ' s · ' +
      Number((note.length / this.model.ppq).toFixed(4)) +
      ' beats · v' +
      note.velocity;
    for (const before of list) {
      const after = this.model.getNote(before.id);
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.textContent =
        this.model.tracks[after.track].name + ' · ' + describe(before) + ' → ' + describe(after);
      button.onclick = () => {
        this.dialog.close();
        this.viewAs('roll');
        this.model.select([after.id]);
        return this.player.hear();
      };
      item.append(button);
      ol.append(item);
    }
    this.actionButton('reset').disabled = !list.length;
    this.dialog.showModal();
  };
  history = () => {
    this.actionButton('undo').disabled = !this.model.canUndo;
    this.actionButton('redo').disabled = !this.model.canRedo;
    const count = this.model.changes().length;
    this.actionButton('changes').textContent = 'Changes ' + count;
    this.actionButton('changes').classList.toggle('has-edits', count > 0);
  };
  watchHistory = () => {
    this.model.on(
      'change',
      (list) => {
        this.history();
        this.hint();
        if (this.canStore)
          try {
            localStorage.setItem(this.storageKey, JSON.stringify(list));
          } catch {
            this.canStore = false;
            this.notice('Autosave is unavailable. Use Save MIDI to keep your changes.');
          }
      },
      this.signal,
    );
  };
  keyboard = (event) => {
    if (event.target.matches('input,select,textarea') || this.dialog.open || event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() === 'z') {
        event.preventDefault();
        this.actionButton(event.shiftKey ? 'redo' : 'undo').click();
      }
      return;
    }
    if (event.key.toLowerCase() === 'l' && !event.repeat) {
      event.preventDefault();
      this.player.setLoop(!this.player.loop);
      return;
    }
    if (
      event.key === ' ' &&
      (event.target === this.actionButton('loop') || event.target === this.actionButton('mute'))
    )
      return;
    if (event.key === ' ') {
      event.preventDefault();
      return this.player.toggle();
    }
    this.editKeys(event);
  };
  editKeys = (event) => {
    if (this.view !== 'roll' || event.target.matches('.roll-scroll')) return;
    if (event.key === 'Enter' && event.target.matches('.reading,.key')) {
      event.preventDefault();
      event.target.matches('.key') ? event.target.click() : this.player.hear();
      return;
    }
    const arrow = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: 1,
      ArrowDown: -1,
    }[event.key];
    if (arrow) {
      event.preventDefault();
      const horizontal = event.shiftKey ? 'length' : 'tick';
      this.model.send('nudge', {
        key: ['ArrowUp', 'ArrowDown'].includes(event.key) ? 'pitch' : horizontal,
        sign: arrow,
      });
    }
  };
  bindVideo = () => {
    this.media.addEventListener('click', this.player.toggle, {
      signal: this.signal,
    });
    this.model.on(
      'show-note',
      (id) => {
        const note = this.model.getNote(id);
        if (note) {
          this.viewAs('roll');
          this.model.select([id]);
          this.player.seek(note.tick);
          this.model.send('focus-note');
        }
      },
      this.signal,
    );
    this.model.select(
      this.initialIds.length
        ? this.initialIds
        : [this.model.notes.find((note) => note.tick >= this.initialTick)?.id ?? this.model.notes[0]?.id],
    );
    const start = this.initialIds.length ? (this.model.selected()[0]?.tick ?? this.initialTick) : this.initialTick;
    this.model.position(start);
    if (this.media.readyState) this.player.seek(start);
    if (!this.media.readyState)
      this.media.addEventListener('loadedmetadata', () => this.player.seek(this.model.time), {
        signal: this.signal,
        once: true,
      });
    this.viewAs('roll');
    this.history();
  };
  controls() {
    const instance = this;
    return {
      model: this.model,
      player: this.player,
      viewAs: this.viewAs,
      dispose() {
        instance.life.abort();
        instance.dispose.forEach((cleanup) => {
          cleanup();
        });
        instance.player.dispose();
        instance.root.insertBefore(instance.paper, instance.panel);
        instance.panel.replaceChildren();
      },
    };
  }
  mountMeasures() {
    this.barStrip = this.find('.bars');
    this.hasJump = this.model.bars.length > 6;
    this.measureInput = document.createElement('input');
    this.setupJump();
    this.measureInput.onchange = () => this.jumpTo(this.measureInput.valueAsNumber - 1);
    this.measureInput.onkeydown = (event) => {
      if (event.key === 'Enter') this.measureInput.blur();
    };
    this.back = this.stepButton(-1, 'Previous measure');
    this.forward = this.stepButton(1, 'Next measure');
    this.windowSize = this.hasJump ? 3 : 6;
    this.visibleBars = document.createElement('div');
    this.visibleBars.className = 'nearby';
    this.setupBars();
    this.last = -1;
    this.model.on(
      'position',
      (tick) => {
        const bar = this.model.at(tick);
        if (this.last === bar.i) return;
        this.last = bar.i;
        this.drawBars(this.last);
        this.find('.meta').textContent = bar.beats + '/' + bar.unit + '  ·  ' + this.model.project.tempo + ' BPM';
      },
      this.signal,
    );
  }
  bindHistory() {
    this.actionButton('changes').onclick = this.showHistory;
    this.actionButton('dismiss').onclick = () => this.dialog.close();
    this.actionButton('reset').onclick = () => {
      this.dialog.close();
      this.model.reset();
      this.player.seek(this.model.selected()[0]?.tick ?? 0);
    };
    const restore = (action) => {
      action();
      if (this.view !== 'roll') this.viewAs('roll');
      this.player.seek(this.model.selected()[0]?.tick ?? this.model.time);
      this.model.send('focus-note');
    };
    this.actionButton('undo').onclick = () => restore(this.model.undo);
    this.actionButton('redo').onclick = () => restore(this.model.redo);
  }
  buildPanel() {
    this.panel.innerHTML = `<div class="transport"></div><div class="views">
  <div class="switches"><button data-action="roll" title="Play the editable MIDI arrangement" aria-pressed="true">MIDI · Edited</button><button data-action="sheet" title="Play the original mix with the original score" aria-pressed="false">Sheet · Original</button></div>
  <span class="meta"></span><span class="sync-state" hidden role="status"></span><button data-action="changes">Changes</button>
  <button data-action="undo" title="Undo" aria-label="Undo">↶</button>
  <button data-action="redo" title="Redo" aria-label="Redo">↷</button>
  <button data-action="save" title="Download the current MIDI arrangement">Save MIDI</button>
 </div><div class="bars"></div>
 <div class="workspace"><div class="roll"></div><div class="inspector"></div></div>
 <div class="reference" hidden><b>Original score</b><span>Choose a note, then switch to the MIDI editor to change it.</span></div>
 <div class="status" role="status"></div>
 <dialog class="history"><div><strong>Draft changes</strong><button data-action="dismiss">Close</button></div><p></p><ol></ol><div class="recovery" hidden><strong>Compare with latest</strong><pre></pre><button data-action="export">Save my MIDI</button><button data-action="copy">Select my draft JSON</button><textarea aria-label="Unsaved draft JSON" hidden readonly></textarea></div><div class="actions"><button data-action="reset">Restore original</button><button data-action="retry" hidden>Retry save</button><button class="primary" data-action="notify" hidden>Notify agent</button></div></dialog>`;
    this.panel.insertBefore(this.paper, this.find('.reference'));
  }
}
