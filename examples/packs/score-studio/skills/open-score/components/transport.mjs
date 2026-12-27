import { clamp } from './score.mjs';
export function createTransport(model, video, sampler) {
  return new Playback().open(model, video, sampler);
}
export function mountTransport(root, model, player) {
  return new TransportControls().open(root, model, player);
}
class Playback {
  open(model, video, sampler) {
    this.model = model;
    this.video = video;
    this.sampler = sampler;
    this.life = new AbortController();
    const { signal } = this.life;
    this.signal = signal;
    this.hasStarted = false;
    this.source = 'draft';
    this.isLooping = false;
    this.audition = null;
    this.repeatFrom = 0;
    this.isActive = false;
    this.epoch = 0;
    this.frame = 0;
    this.boundary = this.model.end;
    this.base = 0;
    this.stamp = 0;
    this.volume = this.video.volume;
    this.unmuted = this.volume || 1;
    this.setVolume(this.volume);
    this.instrumentChange = 0;
    this.queue = [];
    this.nextIndex = 0;
    this.startTick = 0;
    this.horizon = 0;
    this.watchMedia();
    return this.controls();
  }
  setVolume = (value) => {
    this.volume = clamp(value, 0, 1);
    if (this.volume > 0) this.unmuted = this.volume;
    this.video.volume = this.volume;
    this.video.muted = this.source === 'draft' || this.volume === 0;
    this.sampler.setVolume?.(this.volume);
    this.model.send('volume', this.volume);
  };
  choosePiano = async (id) => {
    const change = ++this.instrumentChange;
    const previous = this.sampler.piano;
    try {
      await this.sampler.loadPiano?.(id);
    } catch (failure) {
      if (change === this.instrumentChange) {
        this.model.send('piano', previous);
        this.model.send('notice', 'Piano unavailable. Kept the previous sound. ' + failure.message);
      }
      return;
    }
    if (change !== this.instrumentChange) return;
    this.sampler.setPiano(id);
    if (this.isActive) {
      if (this.hasStarted && this.source === 'draft') {
        this.sampler.play(
          this.queue.slice(0, this.nextIndex),
          this.model.ticks(this.video.currentTime),
          this.model.seconds,
          {
            until: this.boundary,
            keysOnly: true,
          },
        );
      }
      return;
    }
    if (this.model.selected().some((note) => this.model.tracks[note.track].voice === 'piano')) return this.hear();
    const pianoNotes = this.model.notes.filter((note) => this.model.tracks[note.track].voice === 'piano');
    if (!pianoNotes.length) return;
    const nearest = pianoNotes.reduce((firstValue, secondValue) =>
      Math.abs(firstValue.tick - this.model.time) <= Math.abs(secondValue.tick - this.model.time)
        ? firstValue
        : secondValue,
    );
    return this.preview(
      pianoNotes.filter((note) => note.tick === nearest.tick),
      false,
    );
  };
  loopRange = () => {
    if (!this.isLooping) return null;
    if (this.audition) {
      const end = Math.max(...this.audition.notes.map((note) => note.tick + note.length));
      const beats = Number(((end - this.audition.start) / this.model.ppq).toFixed(2));
      return {
        start: this.audition.start,
        end,
        label: 'Selection · ' + beats + (beats === 1 ? ' beat' : ' beats'),
      };
    }
    if (!this.isActive || (this.repeatFrom === 0 && this.boundary === this.model.end))
      return {
        start: 0,
        end: this.model.end,
        label: 'Full video',
      };
    const bar = this.model.at(this.repeatFrom);
    if (bar.start === this.repeatFrom && bar.end === this.boundary)
      return {
        start: this.repeatFrom,
        end: this.boundary,
        label: 'Bar ' + (bar.i + 1),
      };
    return {
      start: this.repeatFrom,
      end: this.boundary,
      label:
        this.model.seconds(this.repeatFrom).toFixed(2) +
        ' to ' +
        this.model.seconds(this.boundary).toFixed(2) +
        ' s',
    };
  };
  notify = () => {
    this.model.send('transport', {
      source: this.source,
      active: this.isActive,
      loop: this.isLooping,
      audition: !!this.audition,
    });
  };
  pause = () => {
    this.epoch++;
    this.stopTimer?.();
    this.audition = null;
    cancelAnimationFrame(this.frame);
    this.hasStarted = false;
    this.isActive = false;
    this.video.pause();
    this.sampler.stop();
    this.model.send('audition', false);
    this.notify();
  };
  error = (event) => {
    this.pause();
    this.model.send('notice', 'Playback stopped. Press play to retry. Your edits are safe. ' + event.message);
  };
  position = (tick) => {
    const to = clamp(Math.round(tick), 0, this.model.end);
    this.model.position(to);
    this.video.currentTime = this.model.seconds(to);
  };
  seek = (tick) => {
    this.pause();
    this.position(tick);
  };
  scrub = (tick) => {
    if (this.isActive || this.audition) this.pause();
    this.position(tick);
  };
  fillQueue = () => {
    const through = Math.min(this.boundary, this.model.ticks(this.video.currentTime + 1.5));
    const first = this.nextIndex;
    while (this.nextIndex < this.queue.length && this.queue[this.nextIndex].tick < through) this.nextIndex++;
    if (this.nextIndex > first)
      this.sampler.play(this.queue.slice(first, this.nextIndex), this.startTick, this.model.seconds, {
        until: this.boundary,
        at: this.stamp + 0.009,
      });
    this.horizon = through;
  };
  schedule = () => {
    this.base = this.video.currentTime;
    this.stamp = this.sampler.clock;
    this.startTick = this.model.ticks(this.base);
    this.queue = this.model.notes
      .filter((note) => note.tick + note.length > this.startTick && note.tick < this.boundary)
      .sort((first, second) => first.tick - second.tick);
    this.nextIndex = 0;
    this.sampler.play([], this.startTick, this.model.seconds);
    this.fillQueue();
  };
  complete = () => {
    if (!this.isActive) return;
    if (this.isLooping) {
      this.play(this.repeatFrom, this.boundary, this.repeatFrom).catch(this.error);
      return;
    }
    this.seek(this.boundary);
  };
  draw = () => {
    if (!this.isActive) return;
    const tick = this.model.ticks(this.video.currentTime);
    if (tick >= this.boundary) {
      this.complete();
      return;
    }
    this.model.position(tick);
    if (
      this.source === 'draft' &&
      Math.abs(this.video.currentTime - this.base - (this.sampler.clock - this.stamp)) > 0.085
    )
      this.schedule();
    if (
      this.source === 'draft' &&
      this.nextIndex < this.queue.length &&
      this.model.seconds(this.horizon - tick) < 0.75
    )
      this.fillQueue();
    this.frame = requestAnimationFrame(this.draw);
  };
  play = async (start = this.model.time, stop = this.model.end, restart = 0) => {
    this.seek(start >= this.model.end - 1 ? 0 : start);
    this.boundary = Math.min(stop, this.model.end);
    this.repeatFrom = restart;
    this.isActive = true;
    this.notify();
    const token = this.epoch;
    this.video.muted = this.source === 'draft' || this.volume === 0;
    try {
      const ready = this.source === 'draft' ? this.sampler.ready() : Promise.resolve();
      await ready;
      if (token !== this.epoch) return;
      await this.video.play();
      if (token !== this.epoch) return;
      this.hasStarted = true;
      if (this.source === 'draft') this.schedule();
      this.frame = requestAnimationFrame(this.draw);
    } catch (failure) {
      if (token === this.epoch) this.error(failure);
    }
  };
  toggle = () => {
    if (this.isActive || (this.isLooping && this.audition)) return this.pause();
    return this.play();
  };
  use = (mode) => {
    if (mode === this.source) return;
    const shouldResume = this.isActive;
    const stop = this.boundary;
    this.pause();
    this.source = mode;
    this.notify();
    if (shouldResume) this.play(this.model.time, stop, this.repeatFrom).catch(this.error);
  };
  scheduleAudition = () => {
    this.stopTimer?.();
    if (!this.audition) return;
    const { notes, start, period } = this.audition;
    if (!this.isLooping) {
      this.stopTimer = this.sampler.onClock(() => {
        this.audition = null;
        this.model.send('audition', false);
        this.notify();
      }, this.audition.next + 0.14);
      return;
    }
    this.stopTimer = this.sampler.onClock(() => {
      if (!this.isLooping || !this.audition) return;
      const at = Math.max(this.audition.next, this.sampler.clock + 0.004);
      this.sampler.play(notes, start, this.model.seconds, {
        solo: true,
        at,
      });
      this.audition.next = at + period;
      return this.audition.next - 0.065;
    }, this.audition.next - 0.065);
  };
  setLoop = (value) => {
    this.isLooping = Boolean(value);
    if (this.audition) {
      if (!this.isLooping) {
        this.pause();
        return;
      }
      this.scheduleAudition();
    }
    this.notify();
  };
  hear = () => {
    return this.preview(this.model.selected(), true);
  };
  preview = async (notes, shouldFollow) => {
    if (!notes.length) return;
    this.use('draft');
    const start = notes[0].tick;
    if (shouldFollow) {
      this.seek(start);
      this.model.send('focus-note');
    }
    if (!shouldFollow) this.pause();
    const token = this.epoch;
    try {
      await this.sampler.ready();
      if (token !== this.epoch) return;
      const length = Math.max(...notes.map((note) => note.tick + note.length)) - start;
      const period = Math.max(0.25, this.model.seconds(length));
      this.audition = {
        notes,
        start,
        period,
        next: this.sampler.clock + 0.009 + period,
      };
      this.sampler.play(notes, start, this.model.seconds, {
        solo: true,
      });
      this.model.send('audition', true);
      this.notify();
      this.scheduleAudition();
    } catch (failure) {
      if (token === this.epoch) this.error(failure);
    }
  };
  context = () => {
    const list = this.model.selected();
    if (!list.length) return;
    this.use('draft');
    const start = Math.max(0, list[0].tick - this.model.ppq);
    return this.play(start, Math.max(...list.map((note) => note.tick + note.length)) + this.model.ppq, start);
  };
  watchMedia = () => {
    this.video.addEventListener(
      'ended',
      () => {
        if (this.video.ended) return this.complete();
      },
      {
        signal: this.signal,
      },
    );
    this.video.addEventListener(
      'pause',
      () => {
        if (this.isActive && this.video.paused && !this.video.ended) this.pause();
      },
      {
        signal: this.signal,
      },
    );
    this.video.addEventListener(
      'waiting',
      () => {
        if (this.isActive && this.source === 'draft') {
          this.sampler.stop();
          cancelAnimationFrame(this.frame);
        }
      },
      {
        signal: this.signal,
      },
    );
    this.video.addEventListener(
      'playing',
      () => {
        if (this.hasStarted && this.isActive && this.source === 'draft') {
          cancelAnimationFrame(this.frame);
          this.schedule();
          this.frame = requestAnimationFrame(this.draw);
        }
      },
      {
        signal: this.signal,
      },
    );
    this.video.addEventListener('error', () => this.error(Error('The movie could not load.')), {
      signal: this.signal,
    });
    this.model.on('change', this.pause, this.signal);
  };
  controls() {
    const instance = this;
    return {
      seek: this.seek,
      scrub: this.scrub,
      play: this.play,
      setLoop: this.setLoop,
      choosePiano: this.choosePiano,
      get pianos() {
        return instance.sampler.pianos ?? [];
      },
      get piano() {
        return instance.sampler.piano;
      },
      setVolume: this.setVolume,
      get volume() {
        return instance.volume;
      },
      toggleMute() {
        instance.setVolume(instance.volume ? 0 : instance.unmuted);
      },
      get range() {
        return instance.loopRange();
      },
      get loop() {
        return instance.isLooping;
      },
      get auditioning() {
        return !!instance.audition;
      },
      toggle: this.toggle,
      use: this.use,
      hear: this.hear,
      pause: this.pause,
      context: this.context,
      get active() {
        return instance.isActive;
      },
      get source() {
        return instance.source;
      },
      dispose() {
        instance.life.abort();
        instance.pause();
        instance.sampler.dispose();
      },
    };
  }
}
class TransportControls {
  open(root, model, player) {
    this.root = root;
    this.model = model;
    this.player = player;
    this.life = new AbortController();
    const { signal } = this.life;
    this.signal = signal;
    this.find = (name) => this.root.querySelector('[data-action="' + name + '"]');
    this.root.innerHTML = `<button data-action="start" title="Return to start" aria-label="Return to start"><svg viewBox="0 0 16 16"><path d="M2 2h2v12H2zM14 2 5 8l9 6z"/></svg></button>
 <button data-action="play" aria-label="Play" title="Play or pause · Space"><svg viewBox="0 0 16 16"><path d="M3 1.5 14 8 3 14.5z"/></svg></button>
 <button data-action="loop" aria-label="Loop" aria-pressed="false" title="Repeat the video, selected notes or In context passage · L"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 10V8a3 3 0 0 1 3-3h11m-3-3 3 3-3 3M18 10v2a3 3 0 0 1-3 3H4m3 3-3-3 3-3" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg><b>Loop</b></button>
 <output data-action="loop-range" hidden></output><output data-action="counter"></output><input data-action="seek" aria-label="Video position" type="range" min="0" step="1">
 <span data-action="end"></span>
 <div class="volume">
  <button data-action="mute" type="button" aria-label="Mute"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 9h4l6-5v16l-6-5H2z"/><path class="level" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.8"/></svg></button>
  <input data-action="volume" aria-label="Volume" type="range" min="0" max="100" step="1">
  <output data-action="percent"></output>
 </div>`;
    this.slider = this.find('seek');
    this.slider.max = this.model.end;
    this.find('start').onclick = () => this.player.seek(0);
    this.find('play').onclick = this.player.toggle;
    this.find('loop').onclick = () => this.player.setLoop(!this.player.loop);
    this.slider.oninput = () => this.player.seek(+this.slider.value);
    this.volume = this.find('volume');
    this.mute = this.find('mute');
    this.percent = this.find('percent');
    this.bindControls();
    this.clock = (tick) => Math.floor(tick / 60) + ':' + (tick % 60).toFixed(2).padStart(5, '0');
    this.find('end').textContent = this.clock(this.model.seconds(this.model.end));
    this.model.on('position', this.update, this.signal);
    this.update(this.model.time);
    return () => {
      this.life.abort();
      this.root.replaceChildren();
    };
  }
  level = (value) => {
    const label = Math.round(value * 100) + '%';
    this.volume.value = Math.round(value * 100);
    this.volume.style.setProperty('--progress', label);
    this.volume.setAttribute('aria-valuetext', label);
    this.volume.title = 'Volume ' + label;
    this.percent.textContent = label;
    this.mute.title = value ? 'Mute' : 'Unmute';
    this.mute.setAttribute('aria-label', this.mute.title);
    const wave = value > 0.5 ? 'M18 5a9 9 0 0 1 0 14' : '';
    this.mute
      .querySelector('.level')
      .setAttribute('d', !value ? 'M16 9l6 6M22 9l-6 6' : 'M15.5 8.5a5 5 0 0 1 0 7' + wave);
  };
  bindControls = () => {
    this.mute.onclick = this.player.toggleMute;
    this.volume.oninput = () => this.player.setVolume(Number(this.volume.value) / 100);
    this.model.on('volume', this.level, this.signal);
    this.level(this.player.volume);
    this.model.on(
      'transport',
      ({ active: isActive, loop: isLooping, audition }) => {
        this.find('loop').setAttribute('aria-pressed', isLooping);
        const range = this.player.range;
        this.find('loop-range').hidden = !range;
        this.find('loop-range').textContent = range ? 'Loop · ' + range.label : '';
        this.find('loop').setAttribute('aria-label', range ? 'Loop · ' + range.label : 'Loop');
        const isRunning = isActive || (isLooping && audition);
        const play = this.find('play');
        play.setAttribute('aria-label', isRunning ? 'Pause' : 'Play');
        play
          .querySelector('path')
          .setAttribute('d', isRunning ? 'M3 2h4v12H3zM10 2h4v12h-4z' : 'M3 1.5 14 8 3 14.5z');
      },
      this.signal,
    );
  };
  update = (tick) => {
    this.slider.value = tick;
    this.slider.style.setProperty('--progress', (tick / this.model.end) * 100 + '%');
    this.find('counter').textContent = this.clock(this.model.seconds(tick));
  };
}
