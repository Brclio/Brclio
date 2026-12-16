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
    avi: { video: ['mpeg4', 'libx264', 'libxvid'], audio: ['libmp3lame', 'ac3', 'pcm_s16le'] },
    wmv: { video: ['wmv2'], audio: ['wmav2'] },
    webm: { video: ['libvpx-vp9', 'libvpx'], audio: ['libopus', 'libvorbis'] },
    flv: { video: ['libx264', 'flv', ...(mac ? ['h264_videotoolbox'] : [])], audio: ['libmp3lame', 'aac'] },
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
    libx264: 'H.264', libx265: 'H.265', mpeg4: 'MPEG-4', libxvid: 'Xvid', wmv2: 'WMV2',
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
  const frameRates = [5, 8, 10, 12, 15, 20, 23.976, 24, 25, 29.97, 30, 40, 48, 50, 59.94, 60, 90, 100, 120];
  const videoBitrates = [500, 1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 20000, 30000, 40000, 50000];
  const boxes = {
    '2160p': [3840, 2160], '1440p': [2560, 1440], '1080p': [1920, 1080], '720p': [1280, 720],
    '480p': [640, 480], '360p': [480, 360], '240p': [320, 240], wechat: [960, 544]
  };
  const supportsProfile = codec => codec === 'libx264' || codec === 'h264_videotoolbox';
  const fitName = fit => fit === 'wechat' ? '微信等比' : boxes[fit].join(' × ') + ' 等比';
  const fitBox = o => !o.width && !o.height && Object.hasOwn(boxes, o.fit) ? boxes[o.fit] : null;
  const lossless = codec => /^(pcm_|flac|alac)/.test(codec);
  const formats = mode => mode === 'audio' ? audioFormats : videoFormats;
  const even = n => Math.max(2, Math.round(n / 2) * 2);

  function defaults(mode, format) {
    const supported = formats(mode);
    if (!Object.hasOwn(supported, format)) format = mode === 'audio' ? 'mp3' : 'mp4';
    return {
      format, videoCodec: supported[format].video?.[0] || '', audioCodec: supported[format].audio[0],
      width: 0, height: 0, fit: '', fps: 0, videoBitrate: 0, audioBitrate: 0, sampleRate: 0, channels: 0,
      profile: '', quality: 'medium', qualityLevel: null, compression: 'quality', percent: 60, targetMB: 10, presetId: '',
      audioTrack: 'first', subtitleTrack: 'none', subtitleId: '', subtitleName: '', subtitleMode: 'track'
    };
  }

  function dimensions(mode, options, input) {
    const w = input?.width, h = input?.height;
    if (mode === 'audio' || !(w > 0 && h > 0)) return { width: 0, height: 0 };
    let { width, height } = options;
    const displayWidth = w * (input.sampleAspectRatio > 0 ? input.sampleAspectRatio : 1);
    // Fit by display aspect, not coded aspect. Resolve the orientation per clip,
    // including when a single preset is applied to a mixed batch.
    const box = fitBox(options);
    if (box) {
      const factor = Math.min(box[0] / Math.max(displayWidth, h), box[1] / Math.min(displayWidth, h));
      return { width: even(displayWidth * factor), height: even(h * factor) };
    }
    if (!width && !height && mode === 'compress' && options.compression === 'resolution') {
      const shorter = Math.min(displayWidth, h);
      const next = resolutions.find(n => n < shorter && n >= 240);
      if (next && displayWidth < h) width = next;
      else if (next) height = next;
    }
    return {
      width: even(width || (height ? displayWidth * height / h : w)),
      height: even(height || (width ? h * width / displayWidth : h))
    };
  }

  function audioBitrate(options, input) {
    // Output formats distinguish audio conversion from video tracks that
    // use the same encoder. Lossless encoders do not take a target bitrate.
    const rates = Object.hasOwn(audioFormats, options.format) && !lossless(options.audioCodec)
      ? { high: 256, medium: 192, low: 64 }
      : { high: 192, medium: 128, low: 96 };
    if (options.audioBitrate) return options.audioBitrate;
    const preferred = rates[options.quality] || rates.medium;
    if (!['libmp3lame', 'aac'].includes(options.audioCodec)) return preferred;
    const { bitrates } = audioChoices(options, input);
    return Math.min(preferred, bitrates.at(-1) || preferred);
  }

  function audioRate(options, input) {
    if (options.audioTrack === 'none' || input?.audioTracks?.length === 0) return 0;
    const count = options.audioTrack === 'all' ? input?.audioTracks?.length || 1 : 1;
    if (!lossless(options.audioCodec)) {
      if (count === 1) return audioBitrate(options, input);
      return input.audioTracks.reduce((sum, track) =>
        sum + audioBitrate({ ...options, audioTrack: track.index }, input), 0);
    }
    const bits = options.audioCodec.includes('32') ? 32 : options.audioCodec.includes('24') ? 24 : 16;
    const ratio = options.audioCodec.startsWith('pcm') ? 1 : 0.65;
    const track = input?.audioTracks?.find(t => t.index === options.audioTrack) || input?.audioTracks?.[0];
    return (options.sampleRate || track?.sampleRate || 44100) * bits / 1000 * (options.channels || track?.channels || 2) * count * ratio;
  }

  // Compute the unrounded budget first so the editor can flag impossible
  // targets before the encoder applies its minimum bitrate.
  function budget(mode, options, inputs) {
    if (mode === 'audio') return null;
    if (options.videoBitrate > 0) return options.videoBitrate;
    const source = inputs[0];
    if (mode !== 'compress' || !(source?.duration > 0)) return null;
    let target;
    if (options.compression === 'size') target = options.targetMB * 1024 * 1024;
    else {
      if (!(source.size > 0)) return null;
      let ratio = 0.4 + 0.004 * qualityLevel(options);
      if (options.compression === 'percent') ratio = options.percent / 100;
      if (options.compression === 'resolution' && source.width && source.height) {
        const { width, height } = dimensions(mode, options, source);
        ratio = Math.max(0.25, Math.min(0.8, (width * height / (source.width * source.height)) ** 0.65));
      }
      target = source.size * ratio;
    }
    return target / (125 * source.duration * 1.02) - audioRate(options, source);
  }

  function qualityLevel(options) {
    return options.qualityLevel ?? ({ high: 100, medium: 50, low: 0 }[options.quality] ?? 50);
  }

  function bitrate(mode, options, inputs) {
    const value = budget(mode, options, inputs);
    return value == null ? 0 : Math.max(32, Math.round(value));
  }

  function estimate(mode, options, inputs = []) {
    if (!inputs.length || inputs.some(input => !(input.duration > 0)) || validate(mode, options, inputs)) return 0;
    // The merge graph normalizes all clips to the first canvas and frame
    // rate and fills silent clips when another segment has sound.
    const mergedAudio = mode === 'merge' && inputs.some(input => input.audioTracks?.length)
      ? { audioTracks: [mergedTrack(options, inputs)] } : null;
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

  function describe(mode, options, input) {
    const format = options.format.toUpperCase();
    if (mode === 'audio') {
      const info = lossless(options.audioCodec) ? '无损' : audioBitrate(options, input) + ' kbps';
      return [format, info, options.sampleRate ? options.sampleRate + ' Hz' : ''].filter(Boolean).join(' · ');
    }
    const { width, height } = options;
    const resolution = fitBox(options) ? fitName(options.fit) : width && height ? width + ' × ' + height : width ? '宽 ' + width : height ? height + 'p'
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
    if (format === 'flv' && codec === 'libmp3lame') return [11025, 22050, 44100, 48000];
    return sampleRates[codec] || [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000];
  }

  // Explicit Vorbis bitrates use a different encoder mode from automatic VBR.
  // These are the tested mono/stereo bounds among the offered bitrate steps.
  const vorbisMax = {
    8000: [32, 80], 11025: [48, 96], 12000: [48, 96], 16000: [96, 192],
    22050: [80, 160], 24000: [80, 160], 32000: [160, 320], 44100: [224, 320], 48000: [224, 320]
  };
  function bitratesFor(codec, sampleRate, channels) {
    if (lossless(codec)) return [];
    const values = [32, 48, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
    // LAME otherwise accepts the request and silently clamps MPEG-2/2.5 rates.
    if (codec === 'libmp3lame' && sampleRate && sampleRate < 32000) {
      return values.filter(n => n <= (sampleRate < 16000 ? 64 : 160));
    }
    if (codec === 'aac' && sampleRate && channels) {
      return values.filter(n => n * 1000 <= sampleRate * channels * 6);
    }
    if (codec === 'ac3') values.push(384, 448, 512, 576, 640);
    if (codec === 'libopus' && channels === 1) return values.filter(n => n <= 256);
    if (codec === 'libvorbis' && sampleRate && channels) {
      const max = vorbisMax[sampleRate]?.[channels - 1] || 0;
      const min = channels === 2 && sampleRate >= 32000 ? 48 : 32;
      return values.filter(n => n >= min && n <= max);
    }
    return values;
  }

  function audioChoices(options, input) {
    const { audioCodec: codec, audioTrack, format } = options;
    const rates = ratesFor(codec, format);
    const tracks = input?.audioTracks || [];
    const track = tracks.find(t => t.index === audioTrack) || tracks[0];
    const channels = options.channels || track?.channels || 2;
    let sampleRate = options.sampleRate ||
      (format === 'flv' && codec === 'libmp3lame' ? 44100 : track?.sampleRate || 44100);
    if (!options.sampleRate && !rates.includes(sampleRate) && ['aac', 'libmp3lame'].includes(codec)) {
      sampleRate = rates.reduce((a, b) => Math.abs(sampleRate - a) < Math.abs(sampleRate - b) ? a : b);
    }
    let bitrates = bitratesFor(codec, sampleRate, channels);
    if (audioTrack === 'all') {
      for (const t of tracks.slice(1)) {
        const allowed = audioChoices({ ...options, audioTrack: 'first' }, { audioTracks: [t] }).bitrates;
        bitrates = bitrates.filter(n => allowed.includes(n));
      }
    }
    return { rates, bitrates, channels, sampleRate };
  }

  function mergedTrack(options, inputs) {
    const mono = inputs.length && inputs.every(i => !i.audioTracks?.length || i.audioTracks[0].channels === 1);
    return { channels: options.channels || (mono ? 1 : 2), sampleRate: options.sampleRate || 48000 };
  }

  function sharedAudio(mode, options, inputs) {
    if (mode === 'merge') {
      return audioChoices({ ...options, ...mergedTrack(options, inputs) });
    }
    const audible = inputs.filter(i => i.audioTracks?.length);
    const choices = audioChoices(options, audible[0]);
    for (const input of audible.slice(1)) {
      const { bitrates } = audioChoices(options, input);
      choices.bitrates = choices.bitrates.filter(n => bitrates.includes(n));
    }
    return choices;
  }

  function validate(mode, options, inputs = []) {
    const video = mode !== 'audio';
    const { width: w, height: h, fps, videoBitrate, qualityLevel: level } = options;
    const target = mode === 'compress' && ['percent', 'size'].includes(options.compression);
    if (video) {
      if ([w, h].some(n => n != null && n !== 0 && (!Number.isInteger(n) || n < 2 || n > 16384))) {
        return '画面宽高需在 2 到 16384 像素之间，留空可自动计算。';
      }
      if (fps != null && fps !== 0 && (!Number.isFinite(fps) || fps < 1 || fps > 240)) return '帧率需在 1 到 240 fps 之间。';
      if (videoBitrate != null && videoBitrate !== 0 && (!Number.isInteger(videoBitrate) || videoBitrate < 32 || videoBitrate > 200000)) {
        return '视频码率需在 32 到 200000 kbps 之间，留空可自动计算。';
      }
      if (level != null && (!Number.isFinite(level) || level < 0 || level > 100)) return '画质需在 0 到 100 之间。';
      if (w * h > 67108864) return '画面过大，请将总像素数降至 67108864 以内。';
      if (target && videoBitrate) return '按比例或大小压缩时请先清空视频码率。';
      if (target && options.compression === 'size' && !(options.targetMB >= 0.01 && options.targetMB <= 10000000)) {
        return '目标大小需在 0.01 到 10000000 MB 之间。';
      }
      if (target && options.compression === 'percent' && !(options.percent >= 1 && options.percent <= 100)) {
        return '保留比例需在 1% 到 100% 之间。';
      }
      for (const input of mode === 'merge' ? inputs.slice(0, 1) : inputs) {
        const { width, height } = dimensions(mode, options, input);
        if (width > 16384 || height > 16384 || width * height > 67108864) {
          return '预计输出 ' + width + ' × ' + height + '，超出支持的画面尺寸，请降低分辨率。';
        }
        if (target && (!(input.duration > 0) || (options.compression === 'percent' && !input.size))) {
          return '无法计算目标大小，请改用画质或指定视频码率。';
        }
        if (mode === 'compress') {
          const available = budget(mode, options, [input]);
          if (available > 200000) return '目标过大，换算后视频码率超过 200000 kbps，请降低目标大小或比例。';
          if (target && available < 32) {
            const min = (audioRate(options, input) + 32) * 125 * input.duration * 1.02;
            const text = options.compression === 'percent'
              ? Math.ceil(min / input.size * 100) + '%' : (Math.ceil(min / 1048576 * 100) / 100) + ' MB';
            return '目标过小，按当前音轨和最低视频码率估算至少需要 ' + text + '。请提高目标或降低音频码率。';
          }
        }
      }
    }
    if (options.audioTrack !== 'none' && (!inputs.length || inputs.some(i => i.audioTracks?.length !== 0))) {
      const { audioCodec: codec, audioBitrate: rate, sampleRate, format } = options;
      const choices = sharedAudio(mode, options, inputs);
      if (!lossless(codec) && sampleRate && !choices.rates.includes(sampleRate)) return '采样率与当前编码器不兼容，请选择自动或更换采样率。';
      if (!lossless(codec) && rate && !choices.bitrates.includes(rate)) {
        return (codecNames[codec] || format) + ' 不支持当前采样率和声道下的 ' + rate + ' kbps，请选择自动码率或调整参数。';
      }
    }
    return '';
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
    if (supportsProfile(result.videoCodec) && ['main', 'high'].includes(options.profile)) result.profile = options.profile;
    if (codecs.audio.includes(options.audioCodec)) result.audioCodec = options.audioCodec;
    if (['high', 'medium', 'low'].includes(options.quality)) result.quality = options.quality;
    if (['quality', 'resolution', 'size', 'percent'].includes(options.compression)) result.compression = options.compression;
    for (const key of ['width', 'height', 'fps', 'videoBitrate', 'channels', 'percent', 'targetMB']) {
      if (Number.isFinite(options[key])) result[key] = options[key];
    }
    if (mode !== 'audio' && fitBox(options)) result.fit = options.fit;
    if (Number.isFinite(options.qualityLevel) && options.qualityLevel >= 0 && options.qualityLevel <= 100) {
      result.qualityLevel = options.qualityLevel;
    }
    if (mode === 'compress' && ['percent', 'size'].includes(result.compression)) result.videoBitrate = 0;
    if (ratesFor(result.audioCodec, result.format).includes(options.sampleRate)) result.sampleRate = options.sampleRate;
    if (bitratesFor(result.audioCodec, result.sampleRate, result.channels).includes(options.audioBitrate)) {
      result.audioBitrate = options.audioBitrate;
    }
    if (options.audioTrack === 'none' && mode !== 'audio') result.audioTrack = 'none';
    if (options.audioTrack === 'all' && supportsAllAudio(mode, result.format)) result.audioTrack = 'all';
    if (options.subtitleTrack === 'all' && mode !== 'merge' && supportsSubtitles(result.format)) result.subtitleTrack = 'all';
    if (options.subtitleMode === 'burn' && result.subtitleTrack !== 'all') result.subtitleMode = 'burn';
    return result;
  }

  // Stable IDs are independent of translated labels and menu ordering.
  function buildCatalog() {
    const entries = new Map();
    const videoGroups = { video: '视频格式', device: '设备模板', social: '网站与应用模板' };
    const sizes = ['original', '1080p', '720p', '480p'];
    const labels = { original: '原始分辨率', '2160p': '4K · 2160p', '1440p': '2K · 1440p', wechat: '微信等比' };
    function addVideo(type, name, groupId, format, levels) {
      for (const level of levels) {
        const id = type + '/' + groupId + '/' + level;
        const label = name + ' · ' + (labels[level] || level);
        const settings = { ...defaults('video', format), presetId: id, fps: 24, channels: 2, sampleRate: 48000,
          fit: level === 'original' ? '' : level };
        if (format === 'avi') settings.videoCodec = 'libxvid';
        if (supportsProfile(settings.videoCodec)) settings.profile = 'main';
        entries.set(id, { group: videoGroups[type], label, settings });
      }
    }
    for (const format of Object.keys(videoFormats)) {
      addVideo('video', format === 'webm' ? 'WebM' : format.toUpperCase(), format, format, sizes);
    }
    for (const [format, codecs] of Object.entries(audioFormats)) {
      const levels = lossless(codecs.audio[0]) ? { lossless: '无损' } : { high: '高质量', medium: '中质量', low: '低质量' };
      for (const [quality, title] of Object.entries(levels)) {
        const id = 'audio/' + format + '/' + quality;
        const label = format.toUpperCase() + ' · ' + title + ' · 48 kHz';
        const settings = { ...defaults('audio', format), presetId: id, channels: 2, sampleRate: 48000,
          quality: quality === 'lossless' ? 'medium' : quality };
        entries.set(id, { group: '音频格式', label, settings });
      }
    }
    for (const device of devices) addVideo('device', device, device.toLowerCase(), 'mp4', sizes);
    addVideo('social', '微信朋友圈', 'wechat', 'mp4', ['wechat']);
    addVideo('social', '哔哩哔哩', 'bilibili', 'mp4', sizes.slice(1));
    addVideo('social', 'Facebook', 'facebook', 'mp4', sizes.slice(2));
    addVideo('social', 'Instagram', 'instagram', 'mp4', ['1080p']);
    addVideo('social', 'YouTube', 'youtube', 'mp4', ['2160p', '1440p', ...sizes.slice(1), '360p', '240p']);
    return entries;
  }

  const catalog = buildCatalog();
  const presetKey = mode => 'brclio.converter.presets.v1.' + mode;
  function storedPresets(mode) {
    const saved = new Map();
    if (typeof window === 'undefined') return saved;
    try {
      for (const [name, values] of JSON.parse(localStorage.getItem(presetKey(mode)) || '[]')) {
        if (typeof name === 'string' && name.length <= 40 && values) saved.set(name, reusable(mode, values));
      }
    } catch { /* Storage may be unavailable or contain an incomplete older entry. */ }
    return saved;
  }

  function presetChoices(mode, saved = storedPresets(mode)) {
    const choices = [];
    for (const name of saved.keys()) choices.push({ id: 'user/' + name, group: '我的预设', label: name });
    function shortcuts(group, names) {
      for (const id of names) choices.push({ id, group, label: id });
    }
    if (mode === 'audio') shortcuts('常用音质', Object.keys(audioTemplates));
    else {
      shortcuts('设备', devices);
      shortcuts('网站与应用', Object.keys(platforms));
    }
    for (const [id, entry] of catalog) {
      if (id.startsWith('audio/') === (mode === 'audio')) {
        choices.push({ id, group: entry.group, label: entry.label });
      }
    }
    return choices;
  }

  function preset(mode, id, saved) {
    if (typeof id !== 'string' || !id) return null;
    if (id.startsWith('user/')) {
      const settings = (saved || storedPresets(mode)).get(id.slice(5));
      return settings ? { ...settings, presetId: id } : null;
    }
    if (catalog.has(id)) {
      if (id.startsWith('audio/') !== (mode === 'audio')) return null;
      return { ...catalog.get(id).settings };
    }
    const quick = mode === 'audio' ? Object.hasOwn(audioTemplates, id) : devices.includes(id) || Object.hasOwn(platforms, id);
    return quick ? { ...template(mode, id), presetId: id } : null;
  }

  let panelSerial = 0;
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
    const key = presetKey(mode);
    const saved = storedPresets(mode);
    const listId = 'co-rate-' + ++panelSerial;
    let current = { ...defaults(mode, options?.format), ...options };
    let selected = preset(mode, current.presetId, saved) ? current.presetId : '';
    let saveOpen = false, custom = false, draft = '';
    let warning, note, rateHint, revision = 0;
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

    function normalizeAudio() {
      if (!current.audioBitrate || !hasAudio()) return false;
      if (sharedAudio(mode, current, inputs).bitrates.includes(current.audioBitrate)) return false;
      current.audioBitrate = 0;
      return true;
    }

    function commit(patch, rerender = true) {
      current = { ...current, ...patch, presetId: '' };
      selected = '';
      if (!supportsProfile(current.videoCodec)) current.profile = '';
      const adjusted = rerender && normalizeAudio();
      if (rerender) render();
      else {
        panel.querySelector('[name=preset]').value = '';
        panel.querySelector('[name=deletePreset]')?.remove();
        if ('videoBitrate' in patch || 'qualityLevel' in patch) {
          panel.querySelector('[name=quality]')?.closest('label').replaceWith(quality());
          const slider = panel.querySelector('[name=qualityLevel]');
          if (slider) slider.disabled = !!current.videoBitrate;
        }
        feedback();
      }
      if (adjusted) note.textContent = '原音频码率与当前参数不兼容，已改为自动。';
      onChange({ ...current }, patch);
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

    function numeric(name, title, max, min, step = 1) {
      const node = element('input', 'app-input');
      const rendered = revision;
      const required = name === 'targetMB' || name === 'percent';
      Object.assign(node, { name, type: 'number', min, max, step, required,
        placeholder: required ? '请输入' : '自动', value: current[name] || '' });
      node.addEventListener('input', () => {
        if (node.validity.valid) commit({ [name]: Number(node.value) }, false);
        else feedback();
      });
      node.addEventListener('change', () => {
        if (rendered !== revision || !node.validity.valid) return;
        const value = Number(node.value);
        if (value !== current[name]) commit({ [name]: value }, false);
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
      let lastGroup;
      for (const { id, group, label } of presetChoices(mode, saved)) {
        if (lastGroup !== group) choices.push(group);
        choices.push([id, label]);
        lastGroup = group;
      }
      const control = select('preset', choices, selected, value => {
        const personal = value.startsWith('user/');
        const next = preset(mode, value, saved);
        if (!next) return;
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
        if (current.audioTrack === 'all' && !supportsAllAudio(mode, current.format)) current.audioTrack = 'first';
        if (current.subtitleTrack === 'all' && !supportsSubtitles(current.format)) current.subtitleTrack = 'none';
        const adjusted = normalizeAudio();
        selected = value;
        custom = saveOpen = false;
        render();
        if (adjusted) note.textContent = '预设音频码率与当前音轨不兼容，已改为自动。';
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
        const next = storedPresets(mode);
        next.delete(selected.slice(5));
        if (!storePresets(next)) return;
        current.presetId = selected = '';
        render();
      }));
      panel.append(bar);
      if (!saveOpen) return;
      const name = element('input', 'app-input');
      Object.assign(name, { name: 'presetName', placeholder: '输入预设名称', maxLength: 40, value: draft });
      name.setAttribute('aria-label', '预设名称');
      const apply = button('storePreset', '保存', () => {
        const text = draft.trim();
        const invalid = panel.querySelector(':invalid');
        if (invalid) { invalid.reportValidity(); return; }
        const problem = validate(mode, current, inputs);
        if (problem) { note.textContent = problem; return; }
        if (!text || !storePresets(storedPresets(mode).set(text, reusable(mode, current)))) return;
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
      const adaptive = fitBox(current);
      if (adaptive) entries.unshift([current.fit, fitName(current.fit)]);
      const manual = custom || current.width || (current.height && !resolutions.includes(current.height));
      const value = adaptive ? current.fit : manual ? 'custom' : current.height;
      return field('分辨率', select('resolution', entries, value, next => {
        if (adaptive && next === current.fit) return;
        custom = next === 'custom';
        // Start a fresh manual canvas. A stale preset height would silently
        // turn a subsequent width-only edit into a padded, fixed-size export.
        commit({ fit: '', width: 0, height: custom ? 0 : next });
        if (!custom) return;
        panel.querySelector('[name=width]')?.focus();
      }));
    }

    function quality() {
      const disabled = isAudio && lossless(current.audioCodec);
      const choices = disabled ? [['medium', '无损']] : [['high', '高质量'], ['medium', '中质量'], ['low', '低质量']];
      const exact = !disabled && (isAudio ? current.audioBitrate : current.videoBitrate);
      const variable = compress && current.compression === 'quality' && current.qualityLevel != null;
      if (exact || variable) choices.unshift(['custom', exact ? '自定义码率' : '自定义画质']);
      const node = select('quality', choices, exact || variable ? 'custom' : disabled ? 'medium' : current.quality,
        next => commit({ quality: next, qualityLevel: null, ...(isAudio ? { audioBitrate: 0 } : { videoBitrate: 0 }) }));
      if (exact || variable) node.options[0].disabled = true;
      return field(isAudio ? '音质' : '画质', node);
    }

    function slider() {
      const control = element('input', 'co-slider');
      Object.assign(control, { type: 'range', name: 'qualityLevel', min: 0, max: 100, step: 1,
        value: qualityLevel(current), disabled: !!current.videoBitrate });
      const label = field('画质微调 · ' + control.value, control);
      control.addEventListener('input', () => {
        label.firstElementChild.textContent = '画质微调 · ' + control.value;
        commit({ qualityLevel: Number(control.value) }, false);
      });
      return label;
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
      const boxSize = fitBox(current);
      if (boxSize) {
        const { width, height } = dimensions(mode, current, source);
        const size = width && (inputs.length === 1 || mode === 'merge') ? '预计输出 ' + width + ' × ' + height + '。' : '';
        panel.append(hint(size + '按横竖方向在 ' + boxSize.join(' × ') + ' 范围内等比缩放。'));
      }
      if (catalog.has(selected)) panel.append(hint((isAudio ? '' : current.fps + ' fps · ') + current.sampleRate + ' Hz · 立体声'));
      if (panel.querySelector('[name=resolution]')?.value === 'custom') {
        const dims = grid();
        dims.append(numeric('width', '宽度 (px)', 16384, 2), numeric('height', '高度 (px)', 16384, 2));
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
      if (current.compression === 'quality') row.append(quality(), slider());
      if (current.compression === 'percent') row.append(numeric('percent', '保留原大小 (%)', 100, 1));
      if (current.compression === 'size') row.append(numeric('targetMB', '目标大小 (MB)', 10000000, 0.01, 'any'));
      panel.append(row);
    }
    function advancedCodecs() {
      const box = grid();
      const choices = formats(mode)[current.format];
      if (!isAudio) {
        if (!compress) box.append(videoCodec(), quality());
        if (supportsProfile(current.videoCodec)) {
          box.append(field('H.264 配置', select('profile', [['', '自动'], ['main', 'Main'], ['high', 'High']])));
        }
        box.append(field('帧率', select('fps', [[0, '自动'], ...frameRates.map(n => [n, n + ' fps'])])));
        if (compress && ['size', 'percent'].includes(current.compression)) {
          rateHint = hint('');
          box.append(rateHint);
        } else {
          const control = numeric('videoBitrate', '视频码率 (kbps)', 200000, 32);
          const list = element('datalist');
          list.id = listId;
          for (const n of videoBitrates) list.append(new Option(n + ' kbps', n));
          control.querySelector('input').setAttribute('list', list.id);
          control.append(list);
          box.append(control);
        }
      }
      if (hasAudio()) {
        const encoders = choices.audio.map(id => [id, codecNames[id]]);
        box.append(field('音频编码器', select('audioCodec', encoders, current.audioCodec, audioCodec => {
          commit({ audioCodec, audioBitrate: 0, sampleRate: ratesFor(audioCodec, current.format).includes(current.sampleRate) ? current.sampleRate : 0 });
        })));
        const allowed = sharedAudio(mode, current, inputs);
        if (!lossless(current.audioCodec)) {
          const rates = allowed.bitrates;
          const perTrack = mode !== 'merge' && (inputs.length > 1 || current.audioTrack === 'all');
          const automatic = current.audioCodec === 'libvorbis' ? '自动 · 可变码率' : perTrack ? '自动 · 按音轨' :
            '自动 · ' + audioBitrate({ ...current, audioBitrate: 0, sampleRate: allowed.sampleRate, channels: allowed.channels });
          const entries = [[0, automatic], ...rates.map(n => [n, n])];
          // A previously saved bitrate can be incompatible with a different
          // source when its sample rate or channel count is automatic.
          const conflict = current.audioBitrate && !rates.includes(current.audioBitrate);
          if (conflict) entries.push([current.audioBitrate, current.audioBitrate + ' · 需调整']);
          const bitrateSelect = select('audioBitrate', entries);
          if (conflict) bitrateSelect.selectedOptions[0].disabled = true;
          box.append(field('音频码率 (kbps)', bitrateSelect));
        }
        const hz = allowed.rates.map(n => [n, n + ' Hz']);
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
      const invalid = panel.querySelector('input:invalid');
      const problem = invalid ? invalid.closest('label').firstElementChild.textContent +
        ' 请填写 ' + invalid.min + ' 到 ' + invalid.max + ' 之间的数值。' : validate(mode, current, inputs);
      if (problem) alerts.push(problem);
      if (rateHint) {
        const auto = !problem && inputs.length === 1 && bitrate(mode, current, inputs);
        rateHint.textContent = auto ? '按压缩目标计算视频码率，约 ' + auto + ' kbps。' : '视频码率将按压缩目标自动计算。';
      }
      if (hasAudio() && !lossless(current.audioCodec)) {
        const { bitrates } = sharedAudio(mode, current, inputs);
        if (current.audioCodec === 'libvorbis' && !bitrates.length) alerts.push('当前采样率与声道组合仅支持自动可变码率。');
        if (current.audioCodec === 'libopus' && current.sampleRate && current.sampleRate !== 48000) {
          alerts.push('Opus 按所选采样率输入，解码时通常显示为 48000 Hz。');
        }
        if (['libmp3lame', 'aac'].includes(current.audioCodec) && bitrates.at(-1) < 320) {
          alerts.push('按当前采样率和声道，手动码率最高可选 ' + bitrates.at(-1) + ' kbps。');
        }
      }
      if (!isAudio && source) {
        const { width, height } = dimensions(mode, current, source);
        if (width > source.width || height > source.height) alerts.push('提高分辨率不会增加源画面细节。');
        if (source.fps && current.fps > source.fps + 0.01) alerts.push('高于原视频帧率时可能会重复部分画面。');
        if (compress && current.compression === 'resolution' && !current.width && !current.height && !fitBox(current)) {
          alerts.push('预计分辨率 ' + width + ' × ' + height + '。');
        }
        if (compress && !current.videoBitrate && !['percent', 'size'].includes(current.compression) && bitrate(mode, current, inputs) === 32) {
          alerts.push('目标过小，成片可能超出预计大小。可降低音频码率或移除音轨。');
        }
      }
      if (compress && current.videoBitrate) alerts.push('已指定视频码率。清空码率后将按所选策略压缩。');
      if (isAudio && current.audioBitrate) alerts.push('已指定音频码率。重新选择音质可恢复预设码率。');
      warning.textContent = alerts.join(' ');
    }

    function render() {
      revision++;
      rateHint = null;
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

  const api = { videoFormats, audioFormats, sampleRates, defaults, dimensions, bitrate, audioBitrate, audioRate,
    ratesFor, bitratesFor, audioChoices, mergedTrack, validate, estimate, describe, template, reusable, presetChoices, preset, mount };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.ConverterOptions = api;
})();
