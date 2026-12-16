'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const settings = require('../../web/converter-options.js');
const { rawInput, protectedMovie } = require('./engine-input.cjs');

// Use the FFmpeg already shipped with the desktop app. Avoid playlist demuxers
// that can open unrelated files or URLs referenced by a selected media file.
const DEMUXERS = [
  'mov', 'matroska', 'avi', 'flv', 'asf', 'asf_o', 'mpeg', 'mpegts', 'mpegvideo', 'm4v',
  'dv', 'mxf', 'swf', 'rm', 'wtv', 'hevc', 'h264', 'h263', 'mjpeg', 'gif', 'yuv4mpegpipe',
  'aac', 'ac3', 'eac3', 'ogg', 'wav', 'w64', 'mp3', 'flac', 'aiff', 'ape', 'au', 'caf',
  'wv', 'tta', 'tak', 'oma', 'amr', 'amrnb', 'amrwb', 'dts', 'dtshd', 'acm', 'libopenmpt'
];
const MEDIA = DEMUXERS.join(',');
const CAPTIONS = 'srt,ass,webvtt';
const MUXERS = { mp4: 'mp4', m4v: 'mp4', mov: 'mov', mkv: 'matroska', avi: 'avi', webm: 'webm',
  ts: 'mpegts', flv: 'flv', wmv: 'asf', mp3: 'mp3', m4a: 'ipod', wav: 'wav', aiff: 'aiff',
  flac: 'flac', aac: 'adts', ac3: 'ac3' };
const SUB_CODECS = { mkv: 'srt', mp4: 'mov_text', m4v: 'mov_text', mov: 'mov_text', webm: 'webvtt' };

function inputArgs(file, formats = MEDIA, raw) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0')) throw new Error('请选择本机文件。');
  const layout = raw && rawInput(raw);
  return ['-protocol_whitelist', 'file', '-format_whitelist', layout?.demuxer || formats, '-threads', '2',
    ...(layout?.args || []), '-i', file];
}

function mediaError(log) {
  if (/No space left|Disk quota/i.test(log)) return '磁盘空间不足，请更换保存目录。';
  if (/Permission denied|Read-only file/i.test(log)) return '无法读写文件，请检查文件夹权限。';
  if (/already exists/i.test(log)) return '目标文件已存在，请更换文件名。';
  if (/No such file/i.test(log)) return '找不到文件，请重新选择。';
  if (/encrypted|decryption|drm protected/i.test(log)) return '无法读取受保护的媒体。';
  if (/Unknown encoder.*libxvid/i.test(log)) return '当前版本不包含 Xvid 编码器，请使用 MPEG-4。';
  if (/subtitle|mov_text|subrip|libass/i.test(log)) return '字幕与输出格式不兼容，请更换字幕或选择 MKV。';
  if (/videotoolbox/i.test(log)) return '硬件编码失败，请尝试软件编码。';
  if (/encoder|encoding|bitrate|sample rate/i.test(log)) return '编码失败，请检查编码器、码率和采样率。';
  return '无法处理该文件，请检查媒体是否完整，或尝试其他格式。';
}

function run(ffmpeg, args, { signal, cwd, inspect, onTime, onFrame, producer } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, [
      '-nostdin', '-n', '-hide_banner', '-nostats', '-loglevel', inspect ? 'info' : 'error',
      ...(inspect ? [] : ['-abort_on', 'empty_output', '-progress', 'pipe:1', '-stats_period', '0.3']),
      ...args
    ], { cwd, windowsHide: true, stdio: [producer ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const children = [child];
    let source;
    const cancel = () => {
      for (const proc of children) if (proc.exitCode === null && !proc.killed) proc.kill('SIGKILL');
      // If the pipe was paused for backpressure, the producer can exit with
      // unread frames and never emit close. Discard both ends on cancellation.
      if (source) {
        source.stdout.destroy();
        child.stdin.destroy();
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const timeout = inspect && setTimeout(cancel, 30000);
    let log = '', chunk = '', startupError, finished = false, failed = false;
    if (producer) {
      // Stream uncompressed frames directly. Propagate backpressure and stop
      // both processes on failures, including EPIPE during cancellation.
      source = spawn(producer.ffmpeg, [
        '-nostdin', '-n', '-hide_banner', '-nostats', '-loglevel', 'error', '-abort_on', 'empty_output',
        ...producer.args
      ], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(source);
      const stop = () => { failed = true; cancel(); };
      child.stdin.on('error', stop);
      source.stdout.on('error', stop);
      source.stdout.pipe(child.stdin);
    }
    child.stdout.setEncoding('utf8').on('data', data => {
      const lines = (chunk + data).split('\n');
      chunk = lines.pop();
      for (const line of lines) {
        if (line.trim() === 'progress=end') finished = true;
        if (line.startsWith('frame=')) onFrame?.(Number(line.slice(6)));
        if (!line.startsWith('out_time_us=')) continue;
        const seconds = Number(line.slice(12)) / 1e6;
        if (Number.isFinite(seconds)) onTime?.(Math.max(0, seconds));
      }
    });
    let pending = children.length;
    function close(code) {
      if (code !== 0) { failed = true; cancel(); }
      if (--pending) return;
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      if (signal?.aborted) reject(signal.reason);
      else if (startupError) reject(new Error('无法启动本地音视频处理工具，请检查安装是否完整。', { cause: startupError }));
      // Some builds exit with status 0 when -n prevents a write. Require
      // the encoder's terminal progress event before reporting success.
      else if (failed || (!inspect && !finished)) reject(new Error(mediaError(log)));
      else resolve(log);
    }
    for (const proc of children) {
      proc.stderr.setEncoding('utf8').on('data', data => { log = (log + data).slice(-256 * 1024); });
      proc.on('error', error => { startupError = error; cancel(); });
      proc.on('close', close);
    }
  });
}

// The packaged runtime has no ffprobe. Read only the input section of FFmpeg's
// stream copy. Ignore attached album covers and duplicate programs.
function readMetadata(log, size) {
  const demuxer = log.match(/^Input #0, (\w+),/m)?.[1];
  const info = { size, duration: 0, bitrate: 0, width: 0, height: 0, fps: 0, videoIndex: -1,
    demuxer, sampleAspectRatio: 1, videoCodec: '', audioCodec: '', audioTracks: [], subtitleTracks: [], title: '', album: '', artist: '' };
  let track, inHeader = true;
  for (const line of log.split(/\r?\n/)) {
    if (/^(Stream mapping:|Output #0)/.test(line)) break;
    const timing = line.match(/^\s*Duration: (\d+):(\d+):([\d.]+)/);
    if (timing) {
      info.duration = Number(timing[1]) * 3600 + Number(timing[2]) * 60 + Number(timing[3]);
      info.bitrate = Number(line.match(/bitrate: (\d+) kb\/s/)?.[1]) ||
        (info.duration ? Math.round(size * 8 / info.duration / 1000) : 0);
      inHeader = false;
    }
    const stream = line.match(/^\s*Stream #0:(\d+)(?:\[[^\]]+\])?(?:\(([^)]*)\))?: (\w+): (\w+)(.*)$/);
    if (stream) {
      inHeader = false;
      track = undefined;
      const [, id, lang, kind, codec, properties] = stream;
      if (/\b(?:enca|encv|drms|drmi|encrypted)\b/i.test(codec + ' ' + properties)) throw new Error('无法读取受保护的媒体。');
      const index = Number(id);
      if (kind === 'Video' && info.videoIndex < 0 && !properties.includes('attached pic')) {
        const dims = properties.match(/, (\d+)x(\d+)\b/);
        if (!dims) continue;
        info.width = Number(dims[1]);
        info.height = Number(dims[2]);
        info.videoIndex = index;
        info.videoCodec = codec;
        info.fps = Number(properties.match(/([\d.]+) (?:fps|tbr)\b/)?.[1]) || 0;
        const sar = properties.match(/\bSAR (\d+):(\d+)/);
        if (Number(sar?.[1]) && Number(sar[2])) info.sampleAspectRatio = Number(sar[1]) / Number(sar[2]);
        track = info;
      } else if (kind === 'Audio' || kind === 'Subtitle') {
        const list = kind === 'Audio' ? info.audioTracks : info.subtitleTracks;
        if (list.some(item => item.index === index)) continue;
        track = { index, codec, language: lang && lang !== 'und' ? lang : '', title: '' };
        if (kind === 'Audio') {
          info.audioCodec ||= codec;
          track.sampleRate = Number(properties.match(/(\d+) Hz/)?.[1]) || 0;
          const layout = properties.match(/\b(\d+)\.(\d+)(?:\.\d+)?\b/);
          track.channels = properties.includes('mono') ? 1 : properties.includes('stereo') ? 2 :
            layout ? Number(layout[1]) + Number(layout[2]) : Number(properties.match(/(\d+) channels/)?.[1]) || 0;
        }
        list.push(track);
      }
    }
    if (track === info && /rotation of -?(?:90|270)(?:\.0+)? degrees/i.test(line)) {
      [info.width, info.height] = [info.height, info.width];
      info.sampleAspectRatio = 1 / info.sampleAspectRatio;
    }
    const meta = line.match(/^\s+(title|artist|album|name)\s*:\s*(.+)$/i);
    if (meta) {
      const key = meta[1].toLowerCase(), value = meta[2].trim().slice(0, 200);
      if (inHeader && key !== 'name') info[key] = value;
      else if (track && track !== info && ['title', 'name'].includes(key)) track.title = value;
    }
  }
  info.audioOnly = info.videoIndex === -1;
  if (info.audioOnly && !info.audioTracks.length) throw new Error('未找到可用的视频或音频轨道。');
  return info;
}

async function probe({ ffmpeg, input, signal, raw }) {
  const args = inputArgs(input, MEDIA, raw);
  const stat = await fs.stat(input).catch(() => null);
  if (!stat?.isFile() || !stat.size) throw new Error('文件不存在、为空或不可读取。');
  // Raw ADTS has no duration header. Its first packets can be almost silent,
  // making a bitrate extrapolation wildly wrong. Count packet time without
  // decoding or re-encoding the audio. Other inputs only need their headers.
  const fullScan = !raw && /\.(?:aac|h264|h265|hevc|m1v|m2v|mpv|mpeg[124]|amv|swf)$/i.test(input);
  let elapsed = 0, frames = 0;
  const inspect = full => run(ffmpeg, [...args, '-map', '0:v?', '-map', '0:a?', '-c', 'copy',
    ...(full ? ['-progress', 'pipe:1'] : ['-t', '0']), '-f', 'null', '-'], {
    inspect: true, signal, onTime: seconds => { elapsed = seconds; }, onFrame: count => { frames = count; }
  });
  const layout = raw && rawInput(raw, stat.size);
  const log = await inspect(fullScan);
  const info = readMetadata(log, stat.size);
  if (info.demuxer === 'mov' && await protectedMovie(input, stat.size, signal)) throw new Error('无法读取受保护的媒体。');
  if (layout) {
    info.raw = raw;
    info.duration = layout.duration;
    if (layout.demuxer === 'rawvideo') info.fps = raw.fps;
  } else if (!info.duration || info.demuxer === 'aac') {
    // Some elementary streams have no packet timestamps. In that case
    // FFmpeg still reports the frame count from stream copy.
    if (!fullScan) await inspect(true);
    if (elapsed > 0) info.duration = elapsed;
    else if (frames > 0 && info.fps > 0) info.duration = frames / info.fps;
  }
  if (info.duration > 0 && (layout || elapsed || frames)) info.bitrate = Math.round(stat.size / 125 / info.duration);
  return info;
}

function normalized(mode, options) {
  const audioOnly = mode === 'audio';
  const formats = audioOnly ? settings.audioFormats : settings.videoFormats;
  const settingsForMode = settings.defaults(mode, options.format);
  const o = { ...settingsForMode, ...options };
  if (typeof o.format !== 'string' || !Object.hasOwn(formats, o.format) || !Object.hasOwn(MUXERS, o.format)) throw new Error('不支持这个输出格式。');
  const codecs = formats[o.format];
  if (!audioOnly) o.videoCodec ||= codecs.video[0];
  o.audioCodec ||= codecs.audio[0];
  if ((!audioOnly && !codecs.video.includes(o.videoCodec)) || !codecs.audio.includes(o.audioCodec)) {
    throw new Error('编码器与输出格式不兼容。');
  }
  for (const [key, max] of Object.entries({ width: 16384, height: 16384, fps: 240, channels: 2, sampleRate: 384000,
    videoBitrate: 1000000, audioBitrate: 2048, percent: 100, targetMB: 10000000 })) {
    const value = Number(o[key] ?? 0);
    if (!Number.isFinite(value) || value < 0 || value > max ||
      (!['targetMB', 'fps', 'percent'].includes(key) && !Number.isInteger(value))) throw new Error('请检查输出参数的范围。');
    o[key] = value;
  }
  if (!['high', 'medium', 'low'].includes(o.quality) ||
      !['quality', 'resolution', 'size', 'percent'].includes(o.compression) ||
      (mode === 'compress' && ((o.compression === 'size' && !o.targetMB) || (o.compression === 'percent' && !o.percent)))) {
    throw new Error('请检查画质和压缩设置。');
  }
  if (o.profile && !['main', 'high'].includes(o.profile)) throw new Error('请选择有效的 H.264 编码规格。');
  return o;
}

function selectTracks(tracks, selector) {
  if (selector === 'none') return [];
  if (selector === 'all') return tracks;
  if (selector === 'first') return tracks.slice(0, 1);
  const chosen = tracks.find(t => t.index === Number(selector));
  if (!chosen) throw new Error('找不到所选轨道，请重新选择。');
  return [chosen];
}

function audioArgs(o, tracks) {
  const codec = o.audioCodec;
  const args = ['-c:a', codec];
  if (codec === 'libvorbis' && !o.audioBitrate) {
    args.push('-q:a', String({ high: 6, medium: 4, low: 2 }[o.quality]));
  } else if (!/^(pcm_|flac|alac)/.test(codec)) {
    tracks.forEach((track, index) => {
      const rate = settings.audioBitrate({ ...o, audioTrack: 'first' }, { audioTracks: [track] });
      args.push('-b:a:' + index, rate + 'k');
    });
  }
  if (o.format === 'flv' && codec === 'libmp3lame') {
    // FLV uses the 44.1 kHz tag for 48 kHz MP3. The MP3 packet header
    // contains the actual rate, which FFmpeg preserves on playback.
    args.push('-ar', String(o.sampleRate || 44100));
  } else if (o.sampleRate) {
    const hz = settings.sampleRates[codec]?.reduce((a, b) => Math.abs(o.sampleRate - a) < Math.abs(o.sampleRate - b) ? a : b) || o.sampleRate;
    args.push('-ar', String(hz));
  }
  if (o.channels) args.push('-ac', String(o.channels));
  return args;
}

function videoArgs(o, bitrate, pass) {
  const codec = o.videoCodec;
  const args = ['-c:v', codec, '-pix_fmt', 'yuv420p', '-threads:v', '3'];
  const quality = o.quality === 'high' ? 0 : o.quality === 'low' ? 2 : 1;
  if (o.profile && ['libx264', 'h264_videotoolbox'].includes(codec)) args.push('-profile:v', o.profile);
  if (bitrate) args.push('-b:v', Math.round(bitrate) + 'k');
  if (codec === 'libx264' || codec === 'libx265') {
    args.push('-preset', 'fast');
    if (!bitrate) args.push('-crf', String([18, 23, 29][quality] + (codec === 'libx265' ? 3 : 0)));
    if (codec === 'libx265') {
      const params = 'log-level=error:pools=2:frame-threads=2' + (pass ? ':pass=' + pass + ':stats=pass.log' : '');
      args.push('-x265-params', params);
    } else if (pass) args.push('-pass', String(pass), '-passlogfile', 'pass');
  } else if (codec.startsWith('libvpx')) {
    args.push('-deadline', 'good', '-cpu-used', '4');
    if (!bitrate) {
      const q = String((codec === 'libvpx' ? [16, 30, 44] : [22, 31, 40])[quality]);
      args.push('-b:v', '0', '-crf', q);
      // VP8 can otherwise use the same default rate for every CRF.
      if (codec === 'libvpx') args.push('-qmin', q, '-qmax', q);
    }
  } else if (codec.endsWith('_videotoolbox')) {
    args.push('-allow_sw', '1');
  } else if (!bitrate) args.push('-q:v', String([2, 5, 9][quality]));
  if (['mp4', 'mov', 'm4v'].includes(o.format) && ['libx265', 'hevc_videotoolbox'].includes(codec)) args.push('-tag:v', 'hvc1');
  if (o.format === 'avi') {
    // AVI indexes frames by decode order. MP3 encoder delay must not shift
    // the first frame into an extra slot, and B-frames lack reliable PTS.
    args.push('-avoid_negative_ts', 'disabled', '-bf', '0');
    if (codec === 'mpeg4' || codec === 'libxvid') args.push('-vtag', 'XVID');
  }
  return args;
}

async function captions({ ffmpeg, signal, cwd, inputs, o, preview }) {
  const external = o.subtitleTrack === 'external';
  const tracks = external ? [{ index: 0, codec: 'external' }] : selectTracks(inputs[0].subtitleTracks, o.subtitleTrack);
  if (!tracks.length) return {};
  const index = external ? inputs.length : 0;
  const subInput = external ? inputArgs(o.subtitlePath, CAPTIONS) : [];
  const bitmap = track => /dvd_subtitle|hdmv_pgs_subtitle|dvb_subtitle|xsub/.test(track.codec);
  if (SUB_CODECS[o.format] && !preview && (o.subtitleMode !== 'burn' || o.subtitleTrack === 'all')) {
    const map = [];
    tracks.forEach((track, i) => {
      if (bitmap(track) && o.format !== 'mkv') throw new Error('图形字幕请使用 MKV 格式导出。');
      const preserve = external ? /\.(srt|ass|ssa)$/i.test(o.subtitlePath) : track.codec !== 'mov_text';
      const codec = o.format === 'mkv' && preserve ? 'copy' : SUB_CODECS[o.format];
      map.push('-map', index + ':' + track.index, '-c:s:' + i, codec);
    });
    return { subInput, map };
  }
  if (tracks.length > 1 && !preview) throw new Error('当前格式只能烧录一条字幕，请选择具体字幕或更换格式。');
  if (bitmap(tracks[0])) return { overlay: '[0:' + tracks[0].index + ']' };
  // Convert to a private, fixed filename rather than interpolating a user path
  // (possibly containing commas, apostrophes or drive letters) into a filter.
  await run(ffmpeg, [...(external ? subInput : inputArgs(inputs[0].path)), '-map', '0:' + tracks[0].index,
    '-c:s', 'ass', 'caption.ass'], { signal, cwd });
  return { burn: ',ass=caption.ass' };
}

function scale(width, height) {
  if (!(width > 0 && height > 0 && width <= 16384 && height <= 16384 && width * height <= 67108864)) {
    throw new Error('无法使用当前画面尺寸，请调整分辨率。');
  }
  const frame = width + ':' + height;
  return 'scale=' + frame + ':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,' +
    'pad=' + frame + ':(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p';
}

function mergeGraph(inputs, o, resize, sound, burn, audioFilter) {
  const filters = [], labels = [];
  const frameRate = o.fps || inputs[0].fps || 30;
  const { channels, sampleRate } = settings.mergedTrack(o, inputs);
  const layout = channels === 1 ? 'mono' : 'stereo';
  for (const [i, item] of inputs.entries()) {
    const id = '[' + i + ':' + item.videoIndex + ']';
    // FFmpeg already rebases the input as a whole. Padding each stream to
    // timestamp zero preserves a deliberate delay between sound and picture.
    filters.push(id + resize + ',fps=fps=' + frameRate + ':start_time=0[v' + i + ']');
    labels.push('[v' + i + ']');
    if (!sound) continue;
    const track = item.audioTracks[0];
    const duration = item.duration;
    if (!track && !duration) throw new Error('无法确定无声片段的长度，请先转换片段或关闭音轨。');
    const source = track ? '[' + i + ':' + track.index + ']aresample=' + sampleRate + ':async=1:first_pts=0'
      : 'anullsrc=r=' + sampleRate + ':cl=' + layout;
    const length = duration ? ',apad=whole_dur=' + duration + ',atrim=duration=' + duration : '';
    filters.push(source + ',aformat=channel_layouts=' + layout + length + '[a' + i + ']');
    labels.push('[a' + i + ']');
  }
  const merge = labels.join('') + 'concat=n=' + inputs.length + ':v=1:a=' + Number(sound);
  filters.push(merge + (burn ? '[video]' : '[out]') + (sound ? audioFilter ? '[mixed]' : '[sound]' : ''));
  if (audioFilter) filters.push('[mixed]' + audioFilter + '[sound]');
  if (burn) filters.push('[video]' + burn.slice(1) + '[out]');
  return filters.join(';\n');
}

async function encode({ ffmpeg, inputs, output, mode, o, preview, cwd, signal, progress }) {
  const audioOnly = mode === 'audio', merge = mode === 'merge';
  const source = inputs[0];
  // Reuse the detected demuxer to avoid repeating a long allowlist for
  // every clip on Windows, where the entire command must fit in 32767 chars.
  const args = ['-filter_threads', '2', '-filter_complex_threads', '2',
    ...inputs.flatMap(item => inputArgs(item.path, DEMUXERS.includes(item.demuxer) ? item.demuxer : MEDIA, item.raw))];
  const audio = [], video = [];
  if (merge && (!['first', 'none'].includes(o.audioTrack) || !['none', 'external'].includes(o.subtitleTrack))) {
    throw new Error('合并时可选择首条音轨、无音轨或外挂字幕。');
  }
  const tracks = selectTracks(source.audioTracks, o.audioTrack);
  if (audioOnly && tracks.length !== 1) throw new Error('请选择一条可用的音轨。');
  if (o.format === 'flv' && tracks.length > 1) throw new Error('FLV 只支持一条音轨。');
  const sound = merge ? o.audioTrack !== 'none' && inputs.some(i => i.audioTracks.length) : tracks.length > 0;
  const xvid = !audioOnly && o.videoCodec === 'libxvid' && process.platform === 'darwin' && process.arch === 'arm64'
    ? path.join(path.dirname(ffmpeg), 'ffmpeg-xvid') : '';
  // NUT cannot carry negative packet timestamps. Offset encoder priming
  // *before* intermediate muxing so frame 1 isn't shifted by a whole slot.
  const delay = xvid && sound && ({ libmp3lame: 1105, ac3: 256 })[o.audioCodec];
  const audioFilter = delay ? 'aresample=' + (o.sampleRate || 0) + ',asetpts=PTS+' + delay + '/SR/TB' : '';
  if (sound) {
    if (merge) audio.push('-map', '[sound]');
    else for (const track of tracks) audio.push('-map', '0:' + track.index);
    audio.push(...audioArgs(o, merge ? [settings.mergedTrack(o, inputs)] : tracks));
    if (!merge && audioFilter) audio.push('-af', audioFilter);
  }
  let subtitles = [], bitrate = 0;
  if (!audioOnly) {
    const { width, height } = settings.dimensions(mode, o, source);
    // Keep anamorphic input pixels and their display aspect when the canvas
    // is unchanged. Explicit resize and merge still normalize to square pixels.
    const nativeAspect = !merge && source.sampleAspectRatio > 0 && source.sampleAspectRatio !== 1 &&
      width === source.width && height === source.height && !o.width && !o.height && !o.fit;
    const resize = nativeAspect ? 'format=yuv420p' : scale(width, height);
    const { burn = '', overlay, map = [], subInput = [] } = await captions({ ffmpeg, signal, cwd, inputs, o, preview });
    args.push(...subInput);
    subtitles = map;
    if (merge) {
      // Keep long filter chains off the Windows command line for large queues.
      const graph = mergeGraph(inputs, o, resize, sound, burn, audioFilter);
      await fs.writeFile(path.join(cwd, 'graph.txt'), graph);
      args.push('-/filter_complex', 'graph.txt');
      video.push('-map', '[out]');
    } else {
      const filter = resize + (o.fps ? ',fps=' + o.fps : '') + burn;
      if (overlay) {
        args.push('-filter_complex', '[0:' + source.videoIndex + ']' + overlay + 'overlay,' + filter + '[out]');
        video.push('-map', '[out]');
      } else video.push('-map', '0:' + source.videoIndex, '-vf', filter);
    }
    bitrate = settings.bitrate(mode, o, inputs);
    if (!Number.isFinite(bitrate) || bitrate > 1000000) throw new Error('目标过大，请减小文件大小或码率。');
    if (mode === 'compress' && !bitrate && ['size', 'percent'].includes(o.compression)) {
      throw new Error('无法读取源文件时长，请改用指定视频码率。');
    }
    if (!bitrate && o.videoCodec.endsWith('_videotoolbox')) {
      // Intel VideoToolbox rejects -q:v. Derive kb/s from one second of
      // video-only output using the same quality estimate as the settings UI.
      const bytes = settings.estimate('video', { ...o, width, height, audioTrack: 'none' }, [{ ...source, duration: 1 }]);
      bitrate = Math.max(64, Math.min(1000000, Math.round(bytes / 125 / 1.02)));
    }
  }

  const duration = preview || inputs.reduce((total, item) => total + item.duration, 0);
  const limit = preview ? ['-t', String(preview)] : [];
  const bounded = mode === 'compress' && ['size', 'percent'].includes(o.compression) && !preview;
  const twoPass = bounded && ['libx264', 'libx265'].includes(o.videoCodec);
  const timing = (start, scale) => seconds => {
    if (duration) progress(start + scale * Math.min(1, seconds / duration));
  };
  if (twoPass) await run(ffmpeg, [...args, ...video, ...videoArgs(o, bitrate, 1), '-an', '-sn', '-f', 'null', '-'],
    { signal, cwd, onTime: timing(0, 0.4) });
  const flags = ['mp4', 'mov', 'm4v', 'm4a'].includes(o.format) ? ['-movflags', '+faststart'] : [];
  const write = (file, rate, start, end) => {
    const context = { signal, cwd, onTime: timing(start, end - start) };
    const encoder = audioOnly ? [] : videoArgs(o, rate, twoPass ? 2 : 0);
    if (xvid) {
      // The Apple Silicon runtime lacks libxvid. Keep source decoding, filters
      // and audio on the main binary, and delegate only the final AVI encoder.
      const producer = { ffmpeg, args: [...args, ...video, '-c:v', 'rawvideo', '-threads:v', '2',
        ...audio, ...limit, '-f', 'nut', 'pipe:1'] };
      return run(xvid, ['-protocol_whitelist', 'pipe', '-f', 'nut', '-i', 'pipe:0',
        '-map', '0:v:0', '-map', '0:a?', ...encoder, '-c:a', 'copy', '-f', 'avi', file], { ...context, producer });
    }
    return run(ffmpeg, [...args, ...video, ...encoder, ...audio, ...subtitles, ...limit,
      ...flags, '-f', MUXERS[o.format], file], context);
  };
  if (!bounded) return write(output, bitrate, 0, 1);

  // Treat a requested size as an upper bound for the entire file. Never use
  // -fs: it can truncate the timeline. Keep the first pass's scene analysis
  // and reduce only the video budget when the actual muxed size is too big.
  const target = Math.floor(o.compression === 'size' ? o.targetMB * 1048576 : source.size * o.percent / 100);
  const audioBytes = settings.audioRate(o, source) * duration * 125;
  const attempts = [twoPass ? 0.4 : 0, 0.9, 0.97, 1];
  const folder = await fs.mkdtemp(path.join(path.dirname(output), '.brclio-size-'));
  const candidate = path.join(folder, 'candidate.' + o.format);
  try {
    for (let i = 0; i < attempts.length - 1; i++) {
      await write(candidate, bitrate, attempts[i], attempts[i + 1]);
      const { size } = await fs.stat(candidate);
      signal?.throwIfAborted();
      if (size > 0 && size <= target) {
        // Never replace an existing file, including on volumes without links.
        try { await fs.link(candidate, output); }
        catch (error) {
          if (error.code === 'EEXIST') throw new Error('目标文件已存在，请更换文件名。');
          await fs.copyFile(candidate, output, fs.constants.COPYFILE_EXCL);
        }
        return;
      }
      if (!size || bitrate <= 32) break;
      const ratio = (target - audioBytes) / (size - audioBytes);
      bitrate = Math.max(32, Math.floor(bitrate * ratio * (i ? 0.94 : 0.985)));
      await fs.unlink(candidate);
    }
    throw new Error('无法压缩到目标大小，已保留原文件。请提高目标大小或保留比例，或降低分辨率和音频码率。');
  } finally {
    await fs.rm(candidate, { force: true });
    await fs.rmdir(folder);
  }
}

async function convert({ ffmpeg, inputs, output, mode, options = {}, previewSeconds = 0, signal, onProgress }) {
  signal?.throwIfAborted();
  if (!['audio', 'video', 'merge', 'compress'].includes(mode)) throw new Error('请选择转换方式。');
  if (!Array.isArray(inputs) || (mode === 'merge' ? inputs.length < 2 : inputs.length !== 1)) {
    throw new Error('请选择正确数量的文件。');
  }
  if (mode !== 'audio' && inputs.some(item => item.audioOnly)) throw new Error('没有可用的视频轨道。');
  if (!path.isAbsolute(output) || inputs.some(item => output === item.path)) throw new Error('请选择新的输出路径。');
  if (!Number.isFinite(previewSeconds) || previewSeconds < 0 || previewSeconds > 300) throw new Error('请检查预览时长。');
  const o = normalized(mode, options);
  const issue = settings.validate(mode, o, inputs);
  if (issue) throw new Error(issue);
  const audioOnly = mode === 'audio';
  const replay = previewSeconds && (audioOnly ? o.format !== 'mp3'
    : o.format !== 'mp4' || !['libx264', 'h264_videotoolbox'].includes(o.videoCodec) || o.audioCodec !== 'aac');
  // Isolate each job's pass statistics, subtitle file and encoded preview.
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'brclio-encode-'));
  try {
    const stage = replay ? path.join(cwd, 'sample.' + o.format) : output;
    let previous = 0;
    function report(fraction) {
      if (fraction > previous) {
        previous = Math.min(0.999, fraction);
        onProgress?.(previous);
      }
    }
    await encode({ ffmpeg, inputs, output: stage, mode, o, preview: previewSeconds, cwd, signal,
      progress: value => report(value * (replay ? 0.8 : 1)) });
    if (replay) {
      // Decode the selected export so codec and quality changes are reflected
      // even when the embedded player cannot play the destination container.
      const codecs = audioOnly ? ['-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', '320k', '-ac', '2']
        : ['-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16',
          '-threads:v', '3', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart'];
      await run(ffmpeg, [...inputArgs(stage), ...codecs, '-t', String(previewSeconds), output],
        { signal, cwd, onTime: seconds => report(0.8 + 0.2 * seconds / previewSeconds) });
    }
    signal?.throwIfAborted();
    onProgress?.(1);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { probe, convert };
