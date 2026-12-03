// Keep bearer credentials with the existing account client. Untrusted action payloads
// cannot label a URL as a free playback stream or as a Live Photo.
export function createXhsAccess(readMembership) {
  const publicMedia = new Set();
  let account = new AbortController();
  function invalidate() {
    // A login change ends paid operations. Public media provenance comes from
    // the parser and remains valid for the note still displayed in the client.
    account.abort();
    account = new AbortController();
  }
  async function requireFeature(feature) {
    const { signal } = account;
    let membership;
    try { membership = await readMembership?.(); }
    catch (error) { if (error.status !== 401) throw error; }
    if (signal.aborted) throw new Error('Brclio 账号已切换，请重试。');
    const expiry = typeof membership?.expiresAt === 'number' ? membership.expiresAt : Date.parse(membership?.expiresAt);
    if (membership?.active !== true || !membership?.userId || membership.permissions?.[feature] !== true || !(expiry > Date.now())) {
      const label = feature === 'xhsOriginalVideo' ? '小红书原视频' : '小红书主页批量下载';
      throw Object.assign(new Error(`${label}需要有效的 Brclio 会员，请在账号中查看会员。`), {status: 403});
    }
    return expiry;
  }
  function urls(media) { return [media?.url, ...(media?.backupUrls || [])].filter(Boolean); }
  function mediaKey(url) {
    const parsed = URL.parse(url);
    return parsed ? parsed.origin + parsed.pathname : url;
  }
  async function present(note) {
    const originals = note.originalVideos || [];
    const restricted = new Set(originals.flatMap(urls).map(mediaKey));
    function publicCandidate(item) {
      if (!item) return null;
      const candidates = urls(item);
      const allowed = candidates.filter(url => !restricted.has(mediaKey(url)));
      if (!allowed.length) return null;
      if (allowed.length === candidates.length) return item;
      return { ...item, url: allowed[0], backupUrls: allowed.slice(1) };
    }
    const videos = (note.videos || []).map(publicCandidate).filter(Boolean);
    const images = (note.images || []).map(publicCandidate).filter(Boolean).map(image =>
      image.liveVideo ? { ...image, liveVideo: publicCandidate(image.liveVideo) } : image);
    publicMedia.clear();
    for (const url of [...videos, ...images, ...images.map(image => image.liveVideo)].flatMap(urls)) publicMedia.add(url);
    const visible = { ...note, videos, images, count: images.length, videoCount: videos.length };
    if (originals.length) {
      try { await requireFeature('xhsOriginalVideo'); }
      catch { return { ...visible, originalVideos: [], hasOriginalVideo: true, originalLocked: true }; }
    }
    return visible;
  }
  async function checkVideos(videos) {
    if (videos.flatMap(urls).every(url => publicMedia.has(url))) return;
    const { signal } = account;
    await requireFeature('xhsOriginalVideo');
    return signal;
  }
  return { invalidate, requireFeature, present, checkVideos, isPublic: url => publicMedia.has(url) };
}
