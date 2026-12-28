export function createObjectUrlTracker(urlApi = globalThis.URL) {
  const urls = new Set();

  function track(value) {
    const url = urlApi.createObjectURL(value);
    urls.add(url);
    return url;
  }

  function revoke(url) {
    if (!url || !urls.has(url)) return;
    urls.delete(url);
    urlApi.revokeObjectURL(url);
  }

  function revokeAll() {
    for (const url of urls) {
      urlApi.revokeObjectURL(url);
    }
    urls.clear();
  }

  return { track, revoke, revokeAll };
}
