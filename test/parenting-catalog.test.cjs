'use strict';

const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

test('each parenting recording has a local cover and bilingual cues on its own timeline', async () => {
  const web = path.join(__dirname, '..', 'web');
  const context = vm.createContext({ window: {} });
  for (const file of ['parenting-catalog', 'parenting-lyrics', 'parenting-lyrics-original', 'parenting-lyrics-singles']) {
    vm.runInContext(readFileSync(path.join(web, file + '.js'), 'utf8'), context, { filename: file });
  }
  const { BrclioParentingCatalog: tracks, BrclioParentingLyrics: lyrics } = context.window;
  const originals = require('../core/parenting-videos.json');
  const videos = tracks.filter(track => track.video);
  assert.deepEqual(Object.keys(originals).sort(), Array.from(videos, track => track.id).sort());
  for (const { id, video } of videos) {
    assert.equal(video, 'https://media.bornforthis.cn/originals/' + id + '/video.mp4');
    assert.ok(Number.isSafeInteger(originals[id].bytes) && originals[id].bytes > 0);
    assert.match(originals[id].sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(tracks.length, new Set(tracks.map(track => track.id)).size);
  for (const track of tracks) {
    assert.ok(existsSync(path.join(web, track.cover)), track.id);
    const lines = await lyrics.load(track);
    assert.ok(lines.length, track.id);
    let lastStart = -1;
    for (const [index, cue] of lines.entries()) {
      const label = track.id + ' cue ' + index;
      assert.ok(cue.zh.trim() && cue.en.trim(), label);
      assert.ok(cue.start > lastStart && cue.end > cue.start && cue.start >= 0, label);
      assert.ok(cue.end <= track.duration + 1, label);
      assert.equal(lyrics.activeIndex(lines, cue.start), index, label);
      lastStart = cue.start;
    }
    assert.equal(lyrics.activeIndex(lines, lines.at(-1).end), -1, track.id);
  }
});

test('classroom captions follow the recorded countdown and the slower swimming verse', async () => {
  const context = vm.createContext({ window: {} });
  for (const file of ['parenting-lyrics', 'parenting-lyrics-singles']) {
    vm.runInContext(readFileSync(path.join(__dirname, '..', 'web', file + '.js'), 'utf8'), context);
  }
  const lyrics = context.window.BrclioParentingLyrics;
  const bed = await lyrics.load({ id: 'FejjRyuOcYw' });
  const walk = await lyrics.load({ id: 'nrrA9j51tQ0' });
  const at = (lines, seconds) => lines[lyrics.activeIndex(lines, seconds)];

  assert.match(at(bed, 8.5).en, /one fell out/i);
  assert.match(at(bed, 70).en, /two/i);
  assert.match(at(bed, 70).zh, /两|二/);
  assert.match(at(bed, 77).en, /both/i);
  assert.match(at(bed, 79.7).en, /fell out/i);
  assert.match(at(bed, 104.5).en, /good job/i);
  assert.equal(at(walk, 39), undefined);
  assert.match(at(walk, 68).en, /tiptoe/i);
  assert.match(at(walk, 86).en, /swim/i);
  assert.match(at(walk, 86).zh, /游/);
  const wakeUp = at(walk, 100.5);
  assert.match(wakeUp.en, /go fast/i);
  assert.equal(wakeUp.en.match(/wake up/gi)?.length, 2);
  assert.equal(at(walk, 125), undefined);
});
