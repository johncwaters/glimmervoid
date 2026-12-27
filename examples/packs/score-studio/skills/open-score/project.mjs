import { mkdir, readFile, readdir, rename, rmdir, writeFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createScore, pitchName } from './components/score.mjs';
import { midiFile } from './components/midi-file.mjs';
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const within = (candidate, min, max) => Number.isInteger(candidate) && candidate >= min && candidate <= max;
export async function loadProject(dir) {
  const [project, layout, samples, files] = await Promise.all([
    ...['score.json', 'layout.json', 'samples.json'].map((name) => read(join(dir, name))),
    readdir(dir),
  ]);
  const movies = files.filter((name) => /\.(webm|mp4)$/i.test(name));
  if (movies.length !== 1 || !files.includes('staves.svg')) throw Error('Expected staves.svg and one MP4 or WebM');
  const { title, ppq, tempo, bars, tracks, notes } = project;
  if (
    !title ||
    !within(ppq, 1, 32767) ||
    !Number.isFinite(tempo) ||
    tempo < 4 ||
    tempo > 1000 ||
    !bars.length ||
    bars.some(
      ({ beats, unit = 4 }) =>
        !within(beats, 1, 255) || ![1, 2, 4, 8, 16, 32, 64].includes(unit) || (ppq * 4) % unit,
    ) ||
    !notes.length ||
    notes.some((note) => !within(note.track, 0, tracks.length - 1))
  )
    throw Error('Invalid score or meter');
  validateSamples(tracks, samples);
  const model = createScore(project);
  if (layout.length !== bars.length || model.end > 0xfffffff) throw Error('Invalid score length');
  layout.forEach(({ system, viewBox, x, x2, y, base, beats }, index) => {
    const bar = model.bars[index];
    if (
      !within(system, 0, bars.length - 1) ||
      viewBox.length !== 4 ||
      ![...viewBox, x, x2, y, base].every(Number.isFinite) ||
      beats[0]?.[0] !== bar.start ||
      beats.some(
        ([tick, pitchClass], pointIndex) =>
          !Number.isFinite(pitchClass) ||
          !within(tick, bar.start, bar.end - 1) ||
          pitchClass >= x2 ||
          (pointIndex > 0 && (tick <= beats[pointIndex - 1][0] || pitchClass <= beats[pointIndex - 1][1])),
      )
    )
      throw Error('Invalid layout at measure ' + (index + 1));
  });
  return {
    project,
    layout,
    samples,
    movie: movies[0],
    captions: files.includes('captions.vtt'),
  };
}
async function acquire(lock) {
  const owner = process.pid + '-' + randomUUID();
  const pending = lock + '.' + owner;
  await mkdir(join(pending, owner), {
    recursive: true,
    mode: 0o700,
  });
  let isAcquired = false;
  try {
    const claim = async () => {
      try {
        await rename(pending, lock);
        isAcquired = true;
        return owner;
      } catch (failure) {
        if (failure.code === 'ENOTEMPTY' || failure.code === 'EEXIST') return null;
        throw failure;
      }
    };
    if (await claim()) return owner;
    const [marker] = await readdir(lock);
    if (marker) {
      const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(marker);
      if (!match) throw Error('Unknown draft lock');
      try {
        process.kill(Number(match[1]), 0);
        return null;
      } catch (failure) {
        if (failure.code !== 'ESRCH') throw failure;
      }
      await rmdir(join(lock, marker));
    }
    return await claim();
  } catch (failure) {
    if (failure.code === 'ENOENT') return null;
    throw failure;
  } finally {
    if (!isAcquired) {
      await rmdir(join(pending, owner));
      await rmdir(pending);
    }
  }
}
export async function draftStore(folder, project) {
  return new DraftStore().open(folder, project);
}
class DraftStore {
  async open(folder, project) {
    this.folder = folder;
    this.project = project;
    this.file = join(this.folder, 'current.json');
    this.revisions = join(this.folder, 'revisions');
    this.lock = join(this.folder, '.saving');
    this.fingerprint = createHash('sha256').update(JSON.stringify(this.project)).digest('hex');
    await mkdir(this.revisions, {
      recursive: true,
    });
    const signal = AbortSignal.timeout(5000);
    while (!signal.aborted) {
      try {
        await this.current();
        break;
      } catch (failure) {
        if (failure.code !== 'ENOENT') throw failure;
        if (await this.save(this.project.notes, 0)) break;
        await this.waitForWriter(signal);
      }
    }
    signal.throwIfAborted();
    return {
      current: this.current,
      save: this.save,
    };
  }
  async waitForWriter(signal) {
    const watcher = watch(this.lock);
    const released = once(watcher, 'change', { signal });
    try {
      await Promise.race([released, readdir(this.lock).then((entries) => (entries.length ? released : null))]);
    } finally {
      watcher.close();
    }
  }
  changes = (notes) => {
    return notes.flatMap((note, index) => {
      const describe = (candidate) => ({
        note: pitchName(candidate.pitch),
        tick: candidate.tick,
        length: candidate.length,
        velocity: candidate.velocity,
      });
      const before = describe(this.project.notes[index]);
      const after = describe(note);
      return JSON.stringify(before) === JSON.stringify(after)
        ? []
        : [
            {
              id: note.id,
              track: this.project.tracks[note.track].name,
              before,
              after,
            },
          ];
    });
  };
  current = async () => {
    const saved = await read(this.file);
    createScore(this.project, saved.notes);
    if (
      !Number.isSafeInteger(saved.revision) ||
      saved.revision < 1 ||
      saved.title !== this.project.title ||
      saved.ppq !== this.project.ppq ||
      saved.tempo !== this.project.tempo ||
      (saved.fingerprint !== undefined && saved.fingerprint !== this.fingerprint) ||
      JSON.stringify(this.changes(saved.notes)) !== JSON.stringify(saved.changed)
    )
      throw Error('Draft does not match this score');
    return saved;
  };
  save = async (input, base) => {
    const notes = input.map(({ id, track, tick, pitch, length, velocity }) => ({
      id,
      track,
      tick,
      pitch,
      length,
      velocity,
    }));
    const model = createScore(this.project, notes);
    const midi = midiFile(model);
    const owner = await acquire(this.lock);
    if (!owner) return null;
    try {
      const last = await this.current().catch((failure) => {
        if (failure.code === 'ENOENT' && base === 0)
          return {
            revision: 0,
          };
        throw failure;
      });
      if (JSON.stringify(last.notes) === JSON.stringify(notes)) return last;
      if (base !== last.revision) return null;
      const changed = this.changes(notes);
      const entries = new Set(await readdir(this.revisions));
      let revision = base + 1;
      while (entries.has(revision + '.json') || entries.has(revision + '.mid')) revision++;
      const saved = {
        title: this.project.title,
        fingerprint: this.fingerprint,
        revision,
        savedAt: new Date().toISOString(),
        changeCount: changed.length,
        ppq: this.project.ppq,
        tempo: this.project.tempo,
        midi: 'revisions/' + revision + '.mid',
        changed,
        notes,
      };
      const json = JSON.stringify(saved, null, 2);
      const options = {
        flag: 'wx',
        mode: 0o600,
      };
      await writeFile(join(this.revisions, revision + '.json'), json, options);
      await writeFile(join(this.folder, saved.midi), midi, options);
      const next = this.file + '.' + randomUUID();
      await writeFile(next, json, options);
      await rename(next, this.file);
      return saved;
    } finally {
      await rmdir(join(this.lock, owner));
    }
  };
}

function validateSamples(tracks, samples) {
  const banks = {
    piano: Object.keys(samples).filter((keyName) => within(+keyName, 0, 127) && String(+keyName) === keyName),
    bass: ['bass', 'longbass'],
    pizz: ['pizz'],
    drums: ['hat', 'snare'],
  };
  for (const { channel, program, voice } of tracks) {
    if (
      !within(channel, 0, 15) ||
      (program != null && !within(program, 0, 127)) ||
      !Object.hasOwn(banks, voice) ||
      !banks[voice].length ||
      banks[voice].some((keyName) => !samples[keyName])
    )
      throw Error('Invalid track or missing samples');
  }
  for (const [rate, scale, pcm] of Object.values(samples)) {
    if (!within(rate, 8000, 96000) || !Number.isFinite(scale) || !pcm || atob(pcm).length % 2)
      throw Error('Invalid PCM sample');
  }
}
