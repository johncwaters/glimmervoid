import { pitchName } from './score.mjs';
export function connectDraft(model, shared, ui, signal) {
  return new DraftSync().open(model, shared, ui, signal);
}
class DraftSync {
  open(model, shared, ui, signal) {
    this.model = model;
    this.shared = shared;
    this.ui = ui;
    const { badge, notify, retry, message } = this.ui;
    this.badge = badge;
    this.notify = notify;
    this.retry = retry;
    this.message = message;
    this.revision = this.shared.revision;
    this.isSaving = false;
    this.isNotifying = false;
    this.isNotified = this.shared.notified;
    this.error = '';
    this.notify.hidden = !this.shared.canNotify;
    this.retry.onclick = this.flush;
    this.notify.onclick = async () => {
      if (this.isSaving || this.pending || this.isNotifying || this.isNotified) return;
      this.isNotifying = true;
      const requested = this.revision;
      this.draw();
      try {
        const outcome = await this.post('notify', {});
        if (this.revision === requested) {
          this.isNotified = outcome.notified;
          this.error = '';
        }
      } catch (failure) {
        this.error = failure.message.includes('newer revision')
          ? failure.message
          : 'Draft saved. Notification failed. Try again.';
      }
      this.isNotifying = false;
      this.draw();
    };
    this.model.on(
      'change',
      async (list) => {
        this.pending = list;
        await this.flush();
      },
      signal,
    );
    this.draw();
  }
  compare = async () => {
    const response = await fetch('./boot', {
      credentials: 'omit',
    });
    if (!response.ok) throw Error('Could not load latest revision');
    const { shared: latest } = await response.json();
    const describe = (note) =>
      pitchName(note.pitch) +
      ' · ' +
      Number(this.model.seconds(note.tick).toFixed(4)) +
      ' s · ' +
      Number((note.length / this.model.ppq).toFixed(4)) +
      ' beats · v' +
      note.velocity;
    const rows = ['Saved r' + latest.revision + ' / This tab'];
    for (const [index, note] of this.model.notes.entries()) {
      const saved = latest.notes[index];
      if (describe(saved) === describe(note)) continue;
      rows.push(
        this.model.tracks[note.track].name + ' #' + note.id + '\n' + describe(saved) + '\n' + describe(note),
      );
    }
    this.ui.recovery.querySelector('pre').textContent = rows.join('\n\n');
  };
  post = async (route, payload) => {
    const body = JSON.stringify({
      token: this.shared.token,
      revision: this.revision,
      ...payload,
    });
    const response = await fetch(new URL('./' + route, location.href), {
      method: 'POST',
      credentials: 'omit',
      keepalive: new Blob([body]).size < 65536,
      body,
    });
    if (response.status === 409) {
      this.ui.recovery.hidden = false;
      await this.compare();
      throw Error('A newer revision exists. Compare the notes below and keep a copy before reloading.');
    }
    if (!response.ok) throw Error('Request failed');
    return response.json();
  };
  draw = () => {
    const isWaiting = this.isSaving || !!this.pending;
    const pendingState = this.pending ? 'Unsaved' : 'Saved';
    const savedState = isWaiting ? 'Saving...' : 'Saved';
    this.badge.textContent = (this.error ? pendingState : savedState) + ' · r' + this.revision;
    this.badge.classList.toggle('warning', !!this.error);
    const request = this.shared.canNotify ? 'Notify the agent when ready.' : 'The original score stays intact.';
    const suffix = this.isNotified ? 'Agent notification queued.' : request;
    const saved = 'Revision ' + this.revision + ' saved locally. ' + suffix;
    this.message.textContent = this.error || (isWaiting ? 'Saving your MIDI edits...' : saved);
    this.notify.disabled = isWaiting || this.isNotifying || this.isNotified;
    const label = this.isNotified ? 'Notification queued' : 'Notify agent';
    this.notify.textContent = this.isNotifying ? 'Sending...' : label;
    this.retry.hidden = !this.error || !this.pending;
  };
  flush = async () => {
    if (this.isSaving || !this.pending) return;
    this.isSaving = true;
    this.error = '';
    this.draw();
    while (this.pending) {
      const notes = this.pending;
      this.pending = null;
      try {
        const outcome = await this.post('draft', {
          notes,
        });
        this.revision = outcome.revision;
        this.ui.recovery.hidden = true;
        this.isNotified = outcome.notified;
      } catch (failure) {
        this.pending ??= notes;
        this.ui.recovery.hidden = false;
        this.error = failure.message.includes('newer revision')
          ? failure.message
          : 'Changes could not be saved. Keep this view open and retry.';
        break;
      }
    }
    this.isSaving = false;
    this.draw();
  };
}
