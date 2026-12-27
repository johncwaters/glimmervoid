function variable(value) {
  let number = value;
  const bytes = [number & 127];
  while (number >= 128) {
    number >>= 7;
    bytes.unshift(128 | (number & 127));
  }
  return bytes;
}
const text = (textValue) => [...new TextEncoder().encode(textValue)];
const word = (number) => [(number >> 8) & 255, number & 255];
const chunk = (type, payload) => [
  ...text(type),
  ...word(payload.length >> 16),
  ...word(payload.length),
  ...payload,
];
const meta = (type, payload) => [255, type, ...variable(payload.length), ...payload];
function sequence(name, events, end) {
  let last = 0;
  const payload = [0, ...meta(3, text(name))];
  events.sort((firstValue, measure) => firstValue.at - measure.at || firstValue.order - measure.order);
  for (const { at, msg: message } of events) {
    payload.push(...variable(at - last), ...message);
    last = at;
  }
  payload.push(...variable(end - last), 255, 47, 0);
  return chunk('MTrk', payload);
}
export function midiFile(model) {
  const { project, ppq, bars, end, tracks, notes } = model;
  const us = Math.round(60000000 / project.tempo);
  const file = chunk('MThd', [...word(1), ...word(tracks.length + 1), ...word(ppq)]);
  const conductor = [
    {
      at: 0,
      order: 0,
      msg: meta(81, [us >> 16, ...word(us)]),
    },
  ];
  if (project.key)
    conductor.push({
      at: 0,
      order: 2,
      msg: meta(89, [project.key.fifths & 255, +project.key.minor]),
    });
  for (const measure of bars) {
    const previous = bars[measure.i - 1];
    if (measure.beats !== previous?.beats || measure.unit !== previous?.unit)
      conductor.push({
        at: measure.start,
        order: 1,
        msg: meta(88, [measure.beats, Math.log2(measure.unit), 24, 8]),
      });
    conductor.push({
      at: measure.start,
      order: 3,
      msg: meta(6, text(measure.i + 1 + ' ' + measure.name)),
    });
  }
  for (const byte of sequence(project.title, conductor, end)) file.push(byte);
  tracks.forEach(({ name, channel, program }, index) => {
    const events = [];
    if (program != null)
      events.push({
        at: 0,
        order: 0,
        msg: [192 + channel, program],
      });
    for (const number of notes)
      if (number.track === index) {
        events.push({
          at: number.tick,
          order: 2,
          msg: [144 + channel, number.pitch, number.velocity],
        });
        events.push({
          at: number.tick + number.length,
          order: 1,
          msg: [128 + channel, number.pitch, 0],
        });
      }
    for (const byte of sequence(name, events, end)) file.push(byte);
  });
  return new Uint8Array(file);
}
