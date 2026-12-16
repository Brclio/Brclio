/* Shared by the desktop encoder and its renderer. Keep sizes in bytes and bitrates in kb/s. */
(() => {
  'use strict';

  const mac = typeof process === 'object' ? process.platform === 'darwin' : /^Mac/.test(globalThis.navigator?.platform);
  const h26x = ['libx264', 'libx265', ...(mac ? ['h264_videotoolbox', 'hevc_videotoolbox'] : [])];
  const avc = [...h26x, 'mpeg4'];
  const audio = ['aac', 'libmp3lame', 'ac3'];
  const videoFormats = {
    mp4: { video: avc, audio },
    mkv: { video: avc, audio: [...audio, 'flac', 'libopus', 'pcm_s16le'] },
    mov: { video: avc, audio: [...audio, 'alac', 'pcm_s16le'] },
    m4v: { video: avc, audio },
    avi: { video: ['mpeg4', 'libx264'], audio: ['libmp3lame', 'ac3', 'pcm_s16le'] },
    wmv: { video: ['wmv2'], audio: ['wmav2'] },
    webm: { video: ['libvpx-vp9', 'libvpx'], audio: ['libopus', 'libvorbis'] },
    flv: { video: ['libx264', 'flv'], audio: ['libmp3lame', 'aac'] },
    ts: { video: h26x, audio }
  };
  const audioFormats = {
    mp3: { audio: ['libmp3lame'] },
    m4a: { audio: ['aac', 'alac'] },
    wav: { audio: ['pcm_s16le', 'pcm_s24le', 'pcm_f32le'] },
    aiff: { audio: ['pcm_s16be', 'pcm_s24be'] },
    flac: { audio: ['flac'] },
    ac3: { audio: ['ac3'] },
    aac: { audio: ['aac'] }
  };
  const codecNames = {
    libx264: 'H.264', libx265: 'H.265', mpeg4: 'MPEG-4', wmv2: 'WMV2',
    h264_videotoolbox: 'H.264 硬件加速', hevc_videotoolbox: 'H.265 硬件加速',
    'libvpx-vp9': 'VP9', libvpx: 'VP8', flv: 'FLV1', libmp3lame: 'MP3',
    wmav2: 'WMA v2', libopus: 'Opus', libvorbis: 'Vorbis', ac3: 'AC-3',
    aac: 'AAC', alac: 'ALAC', flac: 'FLAC', pcm_s16le: 'PCM 16 bit', pcm_s24le: 'PCM 24 bit',
    pcm_f32le: 'PCM 32 bit 浮点', pcm_s16be: 'PCM 16 bit', pcm_s24be: 'PCM 24 bit'
  };
  const sampleRates = {
    libmp3lame: [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000],
    aac: [7350, 8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000],
    ac3: [32000, 44100, 48000], libopus: [8000, 12000, 16000, 24000, 48000],
    wmav2: [22050, 32000, 44100, 48000]
  };
  const resolutions = [2160, 1440, 1080, 720, 480, 360, 240, 144];
  const lossless = codec => /^(pcm_|flac|alac)/.test(codec);
  const formats = mode => mode === 'audio' ? audioFormats : videoFormats;
  const even = n => Math.max(2, Math.round(n / 2) * 2);
  const wechatFit = options => options.fit === 'wechat' && !options.width && !options.height;

  function defaults(mode, format) {
    const supported = formats(mode);
    if (!Object.hasOwn(supported, format)) format = mode === 'audio' ? 'mp3' : 'mp4';
    return {
      format, videoCodec: supported[format].video?.[0] || '', audioCodec: supported[format].audio[0],
      width: 0, height: 0, fit: '', fps: 0, videoBitrate: 0, audioBitrate: 0, sampleRate: 0, channels: 0,
      quality: 'medium', compression: 'quality', percent: 60, targetMB: 10,
      audioTrack: 'first', subtitleTrack: 'none', subtitleId: '', subtitleName: '', subtitleMode: 'track'
    };
  }

  function dimensions(mode, options, input) {
    const w = input?.width, h = input?.height;
    if (mode === 'audio' || !(w > 0 && h > 0)) return { width: 0, height: 0 };
    let { width, height } = options;
    // Keep this as a rule rather than a fixed canvas so a mixed batch can
    // include both orientations. A merge uses the first clip's dimensions.
    if (wechatFit(options)) {
      const factor = Math.min(960 / Math.max(w, h), 544 / Math.min(w, h));
      return { width: even(w * factor), height: even(h * factor) };
    }
    if (!width && !height && mode === 'compress' && options.compression === 'resolution') {
      const shorter = Math.min(w, h);
      const next = resolutions.find(n => n < shorter && n >= 240) || shorter;
      if (w < h) width = next;
      else height = next;
    }
    return {
      width: even(width || (height ? w * height / h : w)),
      height: even(height || (width ? h * width / w : h))
    };
  }

  function audioBitrate(options) {
    // Output formats distinguish audio conversion from video tracks that
    // use the same encoder. Lossless encoders do not take a target bitrate.
    const rates = Object.hasOwn(audioFormats, options.format) && !lossless(options.audioCodec)
      ? { high: 256, medium: 192, low: 64 }
      : { high: 192, medium: 128, low: 96 };
    return options.audioBitrate || rates[options.quality] || rates.medium;
  }

  function audioRate(options, input) {
    if (options.audioTrack === 'none' || input?.audioTracks?.length === 0) return 0;
    const count = options.audioTrack === 'all' ? input?.audioTracks?.length || 1 : 1;
    if (!lossless(options.audioCodec)) return audioBitrate(options) * count;
    const bits = options.audioCodec.includes('32') ? 32 : options.audioCodec.includes('24') ? 24 : 16;
    const ratio = options.audioCodec.startsWith('pcm') ? 1 : 0.65;
    const track = input?.audioTracks?.find(t => t.index === options.audioTrack) || input?.audioTracks?.[0];
    return (options.sampleRate || track?.sampleRate || 44100) * bits / 1000 * (options.channels || track?.channels || 2) * count * ratio;
  }

  // The compression target includes sound and a small allowance for container overhead.
  function bitrate(mode, options, inputs) {
    if (mode === 'audio') return 0;
    if (options.videoBitrate > 0) return options.videoBitrate;
    const source = inputs[0];
    if (mode !== 'compress' || !(source?.duration > 0)) return 0;
    let target;
    if (options.compression === 'size') target = options.targetMB * 1024 * 1024;
    else {
      if (!(source.size > 0)) return 0;
      let ratio = ({ high: 0.8, medium: 0.6, low: 0.4 })[options.quality] || 0.6;
      if (options.compression === 'percent') ratio = options.percent / 100;
      if (options.compression === 'resolution' && source.width && source.height) {
        const { width, height } = dimensions(mode, options, source);
        ratio = Math.max(0.25, Math.min(0.8, (width * height / (source.width * source.height)) ** 0.65));
      }
      target = source.size * ratio;
    }
    return Math.max(32, Math.round(target / (125 * source.duration * 1.02) - audioRate(options, source)));
  }

  function estimate(mode, options, inputs = []) {
    if (!inputs.length || inputs.some(input => !(input.duration > 0))) return 0;
    // The merge graph normalizes all clips to the first canvas and frame
    // rate and fills silent clips when another segment has sound.
    const mergedAudio = mode === 'merge' && inputs.find(input => input.audioTracks?.length);
    let total = 0;
    for (const source of inputs) {
      const sound = audioRate(options, mergedAudio || source);
      let video = bitrate(mode, options, [source]);
      if (!video && mode !== 'audio') {
        const canvas = mode === 'merge' ? inputs[0] : source;
        const { width, height } = dimensions(mode, options, canvas);
        if (!width || !height) return 0;
        const bpp = ({ high: 0.13, medium: 0.085, low: 0.05 })[options.quality] || 0.085;
        const factor = /265|hevc|vp9/.test(options.videoCodec) ? 0.7 : 1;
        video = width * height * (options.fps || canvas.fps || 30) * bpp * factor / 1000;
      }
      total += (video + sound) * 125 * source.duration * (mode === 'audio' ? 1 : 1.02);
    }
    return Math.round(total);
  }

  function describe(mode, options) {
    const format = options.format.toUpperCase();
    if (mode === 'audio') {
      const info = lossless(options.audioCodec) ? '无损' : audioBitrate(options) + ' kbps';
      return [format, info, options.sampleRate ? options.sampleRate + ' Hz' : ''].filter(Boolean).join(' · ');
    }
    const { width, height } = options;
    const resolution = wechatFit(options) ? '微信等比' : width && height ? width + ' × ' + height : width ? '宽 ' + width : height ? height + 'p'
      : mode === 'compress' && options.compression === 'resolution' ? '自动降档' : '原始分辨率';
    const detail = options.videoBitrate ? options.videoBitrate + ' kbps' : mode === 'compress'
      ? ({ percent: '保留 ' + options.percent + '%', size: options.targetMB + ' MB' })[options.compression] : '';
    return [format, codecNames[options.videoCodec], resolution, detail].filter(Boolean).join(' · ');
  }

  const devices = ['Mac', 'iPhone', 'iPad', 'Android', 'Windows', 'TV'];
  const platforms = {
    微信朋友圈: { fit: 'wechat' }, 哔哩哔哩: { height: 1080 }, Facebook: { height: 720 },
    Instagram: { height: 1080 }, YouTube: { height: 1080 }
  };
  const audioTemplates = {
    'MP3 · 高质量': { format: 'mp3', quality: 'high' },
    'M4A · 中质量': { format: 'm4a', quality: 'medium' },
    'FLAC · 无损': { format: 'flac' },
    'WAV · 无损': { format: 'wav' }
  };

  const supportsAllAudio = (mode, format) => !['merge', 'audio'].includes(mode) && format !== 'flv';
  const supportsSubtitles = format => ['mp4', 'm4v', 'mov', 'mkv', 'webm'].includes(format);
  function ratesFor(codec, format) {
    if (format === 'flv' && codec === 'libmp3lame') return [11025, 22050, 44100];
    return sampleRates[codec] || [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000];
  }
  function bitratesFor(codec) {
    if (lossless(codec)) return [];
    const values = [32, 48, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    if (codec === 'ac3') values.push(384, 448, 512, 576, 640);
    return values;
  }

  function template(mode, name) {
    if (mode === 'audio' && Object.hasOwn(audioTemplates, name)) {
      return { ...defaults(mode, audioTemplates[name].format), ...audioTemplates[name] };
    }
    if (mode !== 'audio' && (devices.includes(name) || Object.hasOwn(platforms, name))) {
      return { ...defaults(mode), sampleRate: 44100, channels: 2, ...platforms[name] };
    }
    return defaults(mode);
  }

  // Stream numbers and the authorization for a local subtitle belong to the
  // current media file. Persist only reusable encoder settings in a preset.
  function reusable(mode, options) {
    const result = defaults(mode, options.format);
    const codecs = formats(mode)[result.format];
    if (codecs.video?.includes(options.videoCodec)) result.videoCodec = options.videoCodec;
    if (codecs.audio.includes(options.audioCodec)) result.audioCodec = options.audioCodec;
    if (['high', 'medium', 'low'].includes(options.quality)) result.quality = options.quality;
    if (['quality', 'resolution', 'size', 'percent'].includes(options.compression)) result.compression = options.compression;
    for (const key of ['width', 'height', 'fps', 'videoBitrate', 'channels', 'percent', 'targetMB']) {
      if (Number.isFinite(options[key])) result[key] = options[key];
    }
    if (mode !== 'audio' && wechatFit(options)) result.fit = 'wechat';
    if (bitratesFor(result.audioCodec).includes(options.audioBitrate)) result.audioBitrate = options.audioBitrate;
    if (ratesFor(result.audioCodec, result.format).includes(options.sampleRate)) result.sampleRate = options.sampleRate;
    if (options.audioTrack === 'none' && mode !== 'audio') result.audioTrack = 'none';
    if (options.audioTrack === 'all' && supportsAllAudio(mode, result.format)) result.audioTrack = 'all';
    if (options.subtitleTrack === 'all' && mode !== 'merge' && supportsSubtitles(result.format)) result.subtitleTrack = 'all';
    if (options.subtitleMode === 'burn' && result.subtitleTrack !== 'all') result.subtitleMode = 'burn';
    return result;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function mount(root, { mode, options, inputs = [], onChange, onSubtitle }) {
    const panel = element('div', 'converter-options');
    root.replaceChildren(panel);
    const isAudio = mode === 'audio', compress = mode === 'compress';
    const source = inputs[0];
    const key = 'brclio.converter.presets.v1.' + mode;
    const saved = new Map();
    try {
      for (const [name, values] of JSON.parse(localStorage.getItem(key) || '[]')) {
        if (typeof name === 'string' && name.length <= 40 && values) saved.set(name, reusable(mode, values));
      }
    } catch { /* Corrupt or unavailable storage should not prevent conversion. */ }

    let current = { ...defaults(mode, options?.format), ...options };
    let selected = '', saveOpen = false, custom = false, draft = '';
    let warning, note, revision = 0;
    const grid = () => element('div', 'co-grid');
    const hint = text => element('p', 'co-hint', text);
    const tracks = kind => (source?.[kind] || []).filter(track =>
      inputs.every(input => input[kind]?.some(item => item.index === track.index)));
    const trackTitles = kind => tracks(kind).map(({ index, title, language, codec }, i) =>
      [index, [i + 1, title, language, codec].filter(Boolean).join(' · ')]);
    const silent = inputs.length > 0 && inputs.every(input => input.audioTracks?.length === 0);
    const hasAudio = () => !silent && current.audioTrack !== 'none';
    if (typeof current.audioTrack === 'number' && !tracks('audioTracks').some(t => t.index === current.audioTrack)) {
      current.audioTrack = 'first';
    }
    if (typeof current.subtitleTrack === 'number' && !tracks('subtitleTracks').some(t => t.index === current.subtitleTrack)) {
      current.subtitleTrack = 'none';
    }

    function commit(patch, rerender = true) {
      current = { ...current, ...patch };
      selected = '';
      if (rerender) render();
      else {
        panel.querySelector('[name=preset]').value = '';
        panel.querySelector('[name=deletePreset]')?.remove();
        if ('videoBitrate' in patch) panel.querySelector('[name=quality]')?.closest('label').replaceWith(quality());
        feedback();
      }
      onChange({ ...current });
    }

    function field(title, control) {
      const label = element('label', 'co-field');
      label.append(element('span', '', title), control);
      return label;
    }

    function select(name, entries, value = current[name], change = next => commit({ [name]: next })) {
      const node = element('select', 'app-select');
      node.name = name;
      let group = node;
      for (const entry of entries) {
        if (typeof entry === 'string') {
          group = element('optgroup');
          group.label = entry;
          node.append(group);
        } else group.append(new Option(entry[1], entry[0]));
      }
      node.value = String(value);
      node.disabled = node.options.length < 2;
      node.addEventListener('change', () => {
        const choice = entries.find(item => Array.isArray(item) && String(item[0]) === node.value);
        if (choice) change(choice[0]);
      });
      return node;
    }

    function numeric(name, title, max, min = 0, step = 1) {
      const node = element('input', 'app-input');
      const rendered = revision;
      Object.assign(node, { name, type: 'number', min, max, step, placeholder: '自动', value: current[name] || '' });
      node.addEventListener('input', () => {
        if (node.validity.valid && (node.value !== '' || !min)) commit({ [name]: Number(node.value) }, false);
      });
      node.addEventListener('change', () => {
        // Removing a focused numeric input can dispatch change while a new
        // preset is rendering. Don't overwrite that preset with stale values.
        if (rendered !== revision) return;
        const value = Math.min(max, Math.max(min, Number(node.value)));
        const next = step === 1 ? Math.round(value) : value;
        node.value = next || '';
        if (next !== current[name]) commit({ [name]: next }, false);
      });
      return field(title, node);
    }

    function button(name, title, action, style = 'text-button') {
      const node = element('button', style, title);
      Object.assign(node, { type: 'button', name });
      node.addEventListener('click', action);
      return node;
    }

    function storePresets(next) {
      try { localStorage.setItem(key, JSON.stringify([...next])); }
      catch { note.textContent = '无法保存预设，请检查本地存储空间。'; return false; }
      saved.clear();
      next.forEach((values, name) => saved.set(name, values));
      return true;
    }

    function presets() {
      const choices = [['', '选择预设']];
      if (saved.size) choices.push('我的预设', ...Array.from(saved.keys(), name => ['user/' + name, name]));
      if (isAudio) choices.push('常用音质', ...Object.keys(audioTemplates).map(name => [name, name]));
      else choices.push('设备', ...devices.map(name => [name, name]),
        '网站与应用', ...Object.keys(platforms).map(name => [name, name]));
      const control = select('preset', choices, selected, value => {
        const personal = value.startsWith('user/');
        const next = personal ? saved.get(value.slice(5)) : template(mode, value);
        if (value && !personal) {
          // Explicit track choices should survive selecting a compatible device.
          next.audioTrack = current.audioTrack;
          next.subtitleTrack = current.subtitleTrack;
          next.subtitleMode = current.subtitleMode;
        }
        const keepSound = typeof current.audioTrack === 'number' && next.audioTrack === 'first';
        const keepSubtitle = value && next.subtitleTrack !== 'all' &&
          (current.subtitleTrack === 'external' || typeof current.subtitleTrack === 'number');
        current = { ...next,
          ...(keepSound ? { audioTrack: current.audioTrack } : {}),
          ...(keepSubtitle ? { subtitleTrack: current.subtitleTrack, subtitleId: current.subtitleId, subtitleName: current.subtitleName } : {})
        };
        selected = value;
        custom = saveOpen = false;
        render();
        onChange({ ...current });
      });
      control.setAttribute('aria-label', '选择预设');
      control.options[0].disabled = true;
      const bar = element('div', 'co-preset');
      bar.append(control, button('savePreset', saveOpen ? '取消' : '另存预设', () => {
        saveOpen = !saveOpen;
        draft = '';
        render();
        panel.querySelector('[name=presetName]')?.focus();
      }));
      if (selected.startsWith('user/')) bar.append(button('deletePreset', '删除预设', () => {
        const next = new Map(saved);
        next.delete(selected.slice(5));
        if (!storePresets(next)) return;
        selected = '';
        render();
      }));
      panel.append(bar);
      if (!saveOpen) return;
      const name = element('input', 'app-input');
      Object.assign(name, { name: 'presetName', placeholder: '输入预设名称', maxLength: 40, value: draft });
      name.setAttribute('aria-label', '预设名称');
      const apply = button('storePreset', '保存', () => {
        const text = draft.trim();
        if (!text || !storePresets(new Map(saved).set(text, reusable(mode, current)))) return;
        selected = 'user/' + text;
        saveOpen = false;
        render();
      }, 'button button-outline');
      const update = () => {
        draft = name.value;
        apply.disabled = !draft.trim();
        apply.textContent = saved.has(draft.trim()) ? '覆盖预设' : '保存';
      };
      update();
      name.addEventListener('input', update);
      name.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); apply.click(); }
      });
      const row = element('div', 'co-preset');
      row.append(name, apply);
      panel.append(row, hint('只保存通用参数，指定的单条轨道和外挂字幕不会保存。'));
    }

    function changeFormat(format) {
      const formatInfo = formats(mode)[format];
      const patch = { format, audioCodec: formatInfo.audio[0], videoCodec: formatInfo.video?.[0] || '' };
      if (compress && formatInfo.video.includes(current.videoCodec)) patch.videoCodec = current.videoCodec;
      if (current.audioTrack === 'all' && !supportsAllAudio(mode, format)) patch.audioTrack = 'first';
      if (current.subtitleTrack === 'all' && !supportsSubtitles(format)) patch.subtitleTrack = 'none';
      if (!ratesFor(patch.audioCodec, format).includes(current.sampleRate)) patch.sampleRate = 0;
      if (!bitratesFor(patch.audioCodec).includes(current.audioBitrate)) patch.audioBitrate = 0;
      commit(patch);
    }

    function resolution() {
      const labels = { 2160: '4K · 2160p', 1440: '2K · 1440p' };
      const auto = compress && current.compression === 'resolution';
      const entries = [[0, auto ? '自动降一档' : '原始分辨率'],
        ...resolutions.map(n => [n, labels[n] || n + 'p']), ['custom', '自定义']];
      const adaptive = wechatFit(current);
      if (adaptive) entries.unshift(['wechat', '微信等比']);
      const manual = custom || current.width || (current.height && !resolutions.includes(current.height));
      const value = adaptive ? 'wechat' : manual ? 'custom' : current.height;
      return field('分辨率', select('resolution', entries, value, next => {
        if (next === 'wechat') return;
        custom = next === 'custom';
        if (!custom) return commit({ fit: '', width: 0, height: next });
        if (adaptive) commit({ fit: '', ...dimensions(mode, current, source) });
        else render();
        panel.querySelector('[name=width]')?.focus();
      }));
    }

    function quality() {
      const disabled = isAudio && lossless(current.audioCodec);
      const choices = disabled ? [['medium', '无损']] : [['high', '高质量'], ['medium', '中质量'], ['low', '低质量']];
      const exact = !disabled && (isAudio ? current.audioBitrate : current.videoBitrate);
      if (exact) choices.unshift(['custom', '自定义码率']);
      const node = select('quality', choices, exact ? 'custom' : disabled ? 'medium' : current.quality,
        next => commit({ quality: next, ...(isAudio ? { audioBitrate: 0 } : { videoBitrate: 0 }) }));
      if (exact) node.options[0].disabled = true;
      return field(isAudio ? '音质' : '画质', node);
    }

    function videoCodec() {
      const labels = compress ? { libx264: '标准 · H.264', libx265: '深度 · H.265' } : {};
      const entries = videoFormats[current.format].video.map(id => [id, labels[id] || codecNames[id]]);
      return field(compress ? '压缩模式' : '视频编码器', select('videoCodec', entries));
    }

    function basics() {
      const box = grid();
      const entries = Object.keys(formats(mode)).map(id => [id, id === 'webm' ? 'WebM' : id.toUpperCase()]);
      box.append(field('输出格式', select('format', entries, current.format, changeFormat)), isAudio ? quality() : resolution());
      panel.append(box);
      if (wechatFit(current)) {
        const { width, height } = dimensions(mode, current, source);
        const size = width && (inputs.length === 1 || mode === 'merge') ? '预计输出 ' + width + ' × ' + height + '。' : '';
        panel.append(hint(size + '横屏按 960 × 544、竖屏按 544 × 960 的范围等比缩放。'));
      }
      if (panel.querySelector('[name=resolution]')?.value === 'custom') {
        const dims = grid();
        dims.append(numeric('width', '宽度 (px)', 16384), numeric('height', '高度 (px)', 16384));
        panel.append(dims, hint('留空一边可等比缩放。指定宽高时以黑边补齐画面。'));
      }
      if (!compress) return;
      const row = grid();
      row.append(videoCodec(), field('压缩策略', select('compression', [
        ['quality', '降低画质'], ['resolution', '降低分辨率'], ['percent', '按比例压缩'], ['size', '指定大小']
      ], current.compression, next => {
        custom = false;
        commit({ compression: next, videoBitrate: 0, ...(next === 'resolution' ? { fit: '', width: 0, height: 0 } : {}) });
      })));
      if (current.compression === 'quality') row.append(quality());
      if (current.compression === 'percent') row.append(numeric('percent', '保留原大小 (%)', 100, 1));
      if (current.compression === 'size') row.append(numeric('targetMB', '目标大小 (MB)', 10000000, 0.01, 'any'));
      panel.append(row);
    }
    function advancedCodecs() {
      const box = grid();
      const choices = formats(mode)[current.format];
      if (!isAudio) {
        if (!compress) box.append(videoCodec(), quality());
        const fps = [5, 10, 12, 15, 20, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 120];
        box.append(field('帧率', select('fps', [[0, '自动'], ...fps.map(n => [n, n + ' fps'])])),
          numeric('videoBitrate', '视频码率 (kbps)', 1000000));
      }
      if (hasAudio()) {
        const encoders = choices.audio.map(id => [id, codecNames[id]]);
        box.append(field('音频编码器', select('audioCodec', encoders, current.audioCodec, audioCodec => {
          commit({ audioCodec, audioBitrate: 0, sampleRate: ratesFor(audioCodec, current.format).includes(current.sampleRate) ? current.sampleRate : 0 });
        })));
        if (!lossless(current.audioCodec)) {
          const rates = bitratesFor(current.audioCodec);
          const automatic = '自动 · ' + audioBitrate({ ...current, audioBitrate: 0 });
          box.append(field('音频码率 (kbps)', select('audioBitrate', [[0, automatic], ...rates.map(n => [n, n])])));
        }
        const hz = ratesFor(current.audioCodec, current.format).map(n => [n, n + ' Hz']);
        box.append(field('采样率', select('sampleRate', [[0, '自动'], ...hz])),
          field('声道', select('channels', [[0, '自动'], [1, '单声道'], [2, '立体声']])));
      }
      return box;
    }

    function trackControls() {
      const box = grid();
      const sound = [['first', '首条音轨']];
      if (!isAudio) sound.push(['none', '无音轨']);
      if (supportsAllAudio(mode, current.format)) sound.push(['all', '全部音轨']);
      if (mode !== 'merge') sound.push(...trackTitles('audioTracks'));
      box.append(field('音轨', select('audioTrack', silent ? [[current.audioTrack, '无音轨']] : sound)));
      if (isAudio) return box;
      const subs = [['none', '无字幕']];
      const embedded = supportsSubtitles(current.format);
      if (mode !== 'merge') {
        if (embedded) subs.push(['all', '全部内置字幕']);
        subs.push(...trackTitles('subtitleTracks'));
      }
      if (current.subtitleTrack === 'external') subs.push(['external', current.subtitleName]);
      if (onSubtitle) subs.push(['pick', current.subtitleTrack === 'external' ? '更换外挂字幕…' : '加载外挂字幕…']);
      const subtitle = select('subtitleTrack', subs, current.subtitleTrack, async next => {
        if (next === 'external') return;
        if (next !== 'pick') return commit({ subtitleTrack: next, subtitleId: '', subtitleName: '' });
        subtitle.value = String(current.subtitleTrack);
        subtitle.disabled = true;
        try {
          const file = await onSubtitle();
          if (file && panel.contains(subtitle) && root.contains(panel)) {
            commit({ subtitleTrack: 'external', subtitleId: file.id, subtitleName: file.name });
          }
        } catch (error) {
          note.textContent = error.message || '无法读取字幕，请重新选择。';
        } finally { subtitle.disabled = false; }
      });
      box.append(field('字幕', subtitle));
      if (current.subtitleTrack !== 'none') {
        subtitle.title = subtitle.selectedOptions[0]?.text || '';
        const allTracks = current.subtitleTrack === 'all';
        if (embedded && !allTracks) {
          box.append(field('字幕输出', select('subtitleMode', [['track', '独立字幕轨道'], ['burn', '烧录到画面']])));
        }
        const separate = embedded && (allTracks || current.subtitleMode !== 'burn');
        box.append(hint(separate ? '字幕将作为独立轨道导出，可在播放器中开关。' : '字幕将烧录到画面，导出后无法关闭。'));
      }
      return box;
    }

    function feedback() {
      const alerts = [];
      if (!isAudio && source) {
        const { width, height } = dimensions(mode, current, source);
        if (width > source.width || height > source.height) alerts.push('提高分辨率不会增加源画面细节。');
        if (source.fps && current.fps > source.fps + 0.01) alerts.push('高于原视频帧率时可能会重复部分画面。');
        if (compress && current.compression === 'resolution' && !current.width && !current.height && !wechatFit(current)) {
          alerts.push('预计分辨率 ' + width + ' × ' + height + '。');
        }
        if (compress && !current.videoBitrate && bitrate(mode, current, inputs) === 32) {
          alerts.push('目标过小，成片可能超出预计大小。可降低音频码率或移除音轨。');
        }
      }
      if (compress && current.videoBitrate) alerts.push('已指定视频码率。清空码率后将按所选策略压缩。');
      if (isAudio && current.audioBitrate) alerts.push('已指定音频码率。重新选择音质可恢复预设码率。');
      warning.textContent = alerts.join(' ');
    }

    function render() {
      revision++;
      const focus = panel.contains(document.activeElement) ? document.activeElement.name : null;
      const open = [...panel.querySelectorAll('details[open]')].map(item => item.dataset.group);
      function section(group, title, info, controls) {
        const detail = element('details');
        detail.dataset.group = group;
        detail.open = open.includes(group);
        const header = element('summary', '', title);
        header.append(element('span', '', info));
        detail.append(header, controls);
        panel.append(detail);
      }
      panel.replaceChildren();
      presets();
      basics();
      const codecs = [!isAudio && codecNames[current.videoCodec], hasAudio() && codecNames[current.audioCodec]];
      section('codecs', '高级参数', codecs.filter(Boolean).join(' · '), advancedCodecs());
      const controls = trackControls();
      const tracks = [...controls.querySelectorAll('select')].map(node => node.selectedOptions[0]?.text);
      section('tracks', isAudio ? '音轨选择' : '音轨与字幕', tracks.join(' · '), controls);
      warning = hint('');
      note = hint('');
      note.setAttribute('role', 'status');
      panel.append(warning, note);
      feedback();
      if (focus) [...panel.querySelectorAll('[name]')].find(node => node.name === focus)?.focus({ preventScroll: true });
    }
    render();
    return () => { revision++; panel.remove(); };
  }

  const api = { videoFormats, audioFormats, sampleRates, defaults, dimensions, bitrate, audioBitrate, estimate, describe, template, reusable, mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.ConverterOptions = api;
})();
