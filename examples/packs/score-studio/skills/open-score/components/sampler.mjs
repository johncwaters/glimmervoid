export function createSampler(samples, tracks) {
  return new Sampler().open(samples, tracks);
}
class Sampler {
  open(samples, tracks) {
    this.samples = samples;
    this.tracks = tracks;
    this.master = 1;
    this.buffers = new Map();
    this.playing = new Map();
    const names = this.samples.sampleKeys ?? Object.keys(this.samples);
    this.keys = names.map(Number).filter(Number.isFinite);
    this.requests = new Map();
    this.needsKeys = this.tracks.some((track) => track.voice === 'piano');
    this.needsBand = this.tracks.some((track) => track.voice !== 'piano');
    this.pianos = [
      ['felt', 'Soft felt'],
      ['grand', 'Warm grand'],
      ['electric', 'Mellow electric'],
      ['original', 'Original'],
    ].filter(
      ([id]) => id === 'original' || (this.needsKeys && this.keys.every((key) => names.includes(id + '/' + key))),
    );
    this.piano = this.pianos[0][0];
    return this.controls();
  }
  setVolume = (value) => {
    this.master = value;
    if (this.gain) this.gain.gain.setTargetAtTime(0.78 * this.master, this.context.currentTime, 0.008);
  };
  decode = (id, [rate, scale, pcm]) => {
    const bytes = atob(pcm);
    const buffer = new AudioBuffer({
      numberOfChannels: 1,
      length: bytes.length / 2,
      sampleRate: rate,
    });
    const out = buffer.getChannelData(0);
    for (let i = 0; i < out.length; i++) {
      const sample = bytes.charCodeAt(2 * i) | (bytes.charCodeAt(2 * i + 1) << 8);
      out[i] = (((sample << 16) >> 16) * scale) / 32760;
    }
    this.buffers.set(id, buffer);
    return buffer;
  };
  bank = (name) => {
    if (!this.samples.fetchBank) return Promise.resolve();
    if (!this.requests.has(name)) {
      const load = this.samples
        .fetchBank(name)
        .then((entries) => {
          for (const [key, entry] of Object.entries(entries)) this.decode(key, entry);
        })
        .catch((error) => {
          this.requests.delete(name);
          throw error;
        });
      this.requests.set(name, load);
    }
    return this.requests.get(name);
  };
  prepare = () => {
    const pending = [];
    if (this.needsKeys) pending.push(this.bank(this.piano));
    if (this.needsBand) pending.push(this.bank('ensemble'));
    return Promise.all(pending);
  };
  ready = () => {
    if (!this.context) {
      this.context = new AudioContext({
        latencyHint: 'interactive',
      });
      this.limiter = this.context.createDynamicsCompressor();
      this.limiter.threshold.value = -8;
      this.limiter.knee.value = 6;
      this.limiter.ratio.value = 10;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.16;
      this.gain = this.context.createGain();
      this.gain.gain.value = 0.78 * this.master;
      this.limiter.connect(this.gain).connect(this.context.destination);
    }
    return Promise.all([this.context.resume(), this.prepare()]);
  };
  fade = (old) => {
    if (!old) return;
    const now = this.context.currentTime;
    old.gain.setTargetAtTime(0, now, 0.007);
    for (const [source, output] of this.playing)
      if (output === old) {
        source.stop(now + 0.044);
        this.playing.delete(source);
      }
  };
  stop = () => {
    this.fade(this.bus);
    this.fade(this.keysBus);
    this.bus = this.keysBus = null;
  };
  instrument = (voice, pitch, length) => {
    if (voice === 'drums') {
      if (pitch >= 40)
        return {
          id: 'hat',
          root: 42,
          volume: 3.1,
          tail: 0.035,
        };
      return {
        id: 'snare',
        root: 38,
        volume: 2.8,
        tail: 0.035,
      };
    }
    if (voice === 'bass')
      return {
        id: length > 0.4 ? 'longbass' : 'bass',
        root: 41,
        volume: 1.23,
        tail: 0.062,
      };
    if (voice === 'pizz')
      return {
        id: 'pizz',
        root: 65,
        volume: 4,
        tail: 0.08,
      };
    const root = this.keys.reduce((first, second) =>
      Math.abs(first - pitch) <= Math.abs(second - pitch) ? first : second,
    );
    return {
      root,
      id: this.piano === 'original' ? String(root) : this.piano + '/' + root,
      volume: 1.57,
      tail: Math.min(0.52, 0.16 + 0.12 * length),
    };
  };
  play = (
    notes,
    from,
    seconds,
    { solo: isSolo = false, until = Infinity, at, keysOnly: isKeysOnly = false } = {},
  ) => {
    this.prepareBuses(at, isKeysOnly);
    const anchor = at ?? this.context.currentTime + 0.009;
    for (const note of notes) {
      if (note.tick >= until) continue;
      const age = seconds(Math.max(0, from - note.tick));
      const when = anchor + seconds(Math.max(0, note.tick - from));
      const length = seconds(Math.min(until, note.tick + note.length) - note.tick);
      if (age >= length) continue;
      const { voice, pan = 0 } = this.tracks[note.track];
      if (isKeysOnly && voice !== 'piano') continue;
      const { id, root, volume, tail } = this.instrument(voice, note.pitch, length);
      const rate = 2 ** ((note.pitch - root) / 12);
      const buffer = this.buffers.get(id) ?? this.decode(id, this.samples[id]);
      const span = Math.min(buffer.duration / rate, length + tail);
      if (age >= span) continue;
      this.scheduleVoice({
        buffer,
        pan,
        rate,
        when,
        age,
        span,
        voice,
        volume,
        tail,
        note,
        isSolo,
        noteCount: notes.length,
      });
    }
  };
  controls() {
    const instance = this;
    return {
      ready: this.ready,
      prepare: this.prepare,
      loadPiano: this.bank,
      onClock(callback, when) {
        let marker;
        const schedule = (time) => {
          marker = instance.context.createConstantSource();
          marker.offset.value = 0;
          marker.connect(instance.context.destination);
          marker.onended = advance;
          marker.start();
          marker.stop(Math.max(time, instance.context.currentTime));
        };
        function advance() {
          marker.disconnect();
          const nextTime = callback();
          if (Number.isFinite(nextTime)) schedule(nextTime);
        }
        schedule(when);
        return () => {
          marker.onended = null;
          marker.disconnect();
        };
      },
      stop: this.stop,
      setVolume: this.setVolume,
      pianos: this.pianos,
      get piano() {
        return instance.piano;
      },
      setPiano(id) {
        if (instance.pianos.some(([key]) => id === key)) instance.piano = id;
      },
      play: this.play,
      get clock() {
        return instance.context?.currentTime ?? 0;
      },
      dispose() {
        instance.stop();
        instance.buffers.clear();
        if (instance.context)
          instance.context.close().catch((error) => console.error('Could not close sampler', error));
      },
    };
  }
  prepareBuses(at, isKeysOnly) {
    if (at === undefined || !this.bus) {
      if (!isKeysOnly || !this.bus) {
        this.fade(this.bus);
        this.bus = this.context.createGain();
        this.bus.connect(this.limiter);
      }
      this.fade(this.keysBus);
      this.keysBus = this.context.createGain();
      this.keysBus.connect(this.limiter);
    }
  }
  scheduleVoice({ buffer, pan, rate, when, age, span, voice, volume, tail, note, isSolo, noteCount }) {
    const source = this.context.createBufferSource();
    const env = this.context.createGain();
    const stereo = this.context.createStereoPanner();
    stereo.pan.value = pan;
    source.buffer = buffer;
    source.playbackRate.value = rate;
    const exponent = noteCount === 1 ? 0.65 : 0.89;
    const velocity = isSolo ? (note.velocity / 78) ** exponent : note.velocity / 78;
    const level = volume * velocity;
    const off = when + span - age;
    const release = Math.min((off - when) * 0.62, tail + 0.05);
    env.gain.setValueAtTime(0, when);
    env.gain.linearRampToValueAtTime(level, when + Math.min(0.012, (off - when) * 0.25));
    env.gain.setValueAtTime(level, off - release);
    env.gain.exponentialRampToValueAtTime(0.00001, off);
    const output = voice === 'piano' ? this.keysBus : this.bus;
    source.connect(env).connect(stereo).connect(output);
    source.onended = () => {
      source.disconnect();
      env.disconnect();
      stereo.disconnect();
      this.playing.delete(source);
    };
    this.playing.set(source, output);
    source.start(when, age * rate);
    source.stop(off + 0.002);
  }
}
