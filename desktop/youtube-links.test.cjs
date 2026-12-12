'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { videoUrl } = require('./youtube.cjs');

const id = 'Xbs0ygWgfWQ';
const canonical = 'https://www.youtube.com/watch?v=' + id;
const wrap = destination => 'https://www.youtube.com/redirect?q=' + encodeURIComponent(destination);

test('maps mobile, share, timestamp and embed variants to the supplied video', () => {
  const links = [
    id, canonical, canonical + '&t=1m20s&list=example',
    'https://www.youtube.com/watch?feature=shared&v=' + id + '#t=80',
    'http://m.youtube.com/watch?v=' + id, '//youtube.com/watch?v=' + id,
    'https://m.youtube.com/#/watch?v=' + id,
    'https://music.youtube.com/watch?v=' + id,
    'youtu.be/' + id + '?si=abc123&t=80',
    'https://youtube.com/shorts/' + id + '?feature=share',
    'https://www.youtube.com/live/' + id + '?si=abc123',
    'https://youtube.com/embed/' + id + '?start=80',
    'https://www.youtube-nocookie.com/embed/' + id + '?rel=0',
    'https://youtube.com/v/' + id, 'https://youtube.com/e/' + id,
    'https://youtube.com/watch_popup?v=' + id,
    'https://www.youtube.com/attribution_link?u=' + encodeURIComponent('/watch?v=' + id + '&feature=share'),
    wrap('https://youtu.be/' + id), wrap(canonical), wrap('/shorts/' + id),
  ];
  for (const link of links) assert.equal(videoUrl(link), canonical, link);
});

test('rejects ambiguous targets, playlists, and untrusted hosts including wrapped URLs', () => {
  const invalid = [
    'https://www.youtube.com/embed/videoseries?list=PL123',
    'https://www.youtube.com/playlist?list=' + id,
    'https://www.youtube.com/watch?v=' + id + '&v=jNQXAC9IVRw',
    'https://www.youtube.com/channel/' + id, 'https://www.youtube.com/@' + id,
    'https://youtube-nocookie.com/watch?v=' + id,
    'https://unlisted.youtube.com/watch?v=' + id,
    'https://evil.example/?v=' + id, 'https://youtu.be/' + id + '/another',
    'https://youtube.com.evil.example/redirect?q=' + encodeURIComponent(canonical),
    wrap('https://youtube.com.evil.example/watch?v=' + id),
    wrap('//evil.example/watch?v=' + id), wrap('https://youtu.be@evil.example/' + id),
    wrap('https://evil.example@youtu.be/' + id), wrap('file:///watch?v=' + id),
    wrap('https://youtube.com:444/watch?v=' + id), wrap('https://youtu.be\\@evil.example/' + id),
    wrap(wrap(canonical)), wrap(''), wrap('not-a-video'), wrap('java\nscript:alert(1)'),
    'https://youtube.com/redirect?u=' + encodeURIComponent(canonical),
    'https://youtube.com/#/watch?v=' + id + '&v=invalid',
  ];
  for (const link of invalid) assert.throws(() => videoUrl(link), /单个 YouTube 视频/, link);
});
