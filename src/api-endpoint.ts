export const DEFAULT_API_URL = 'https://developer-api.redredgroup.com';

export const normalizeApiUrl = (value: string) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid API URL. Supply an HTTPS API URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('Use an HTTPS API URL, or HTTP on localhost for development.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Use an API URL without credentials, query parameters or a fragment.');
  }
  return url.href.replace(/\/$/, '');
};
