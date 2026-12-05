// Prompt text helpers shared by the media endpoints.
// Vietnamese (and any non-ASCII) text must survive untouched: the old
// /[^a-zA-Z0-9\s,.-]/ regex turned "hãy tạo hình ảnh con mèo" into "h y t o h nh  nh con m o".

const CONTROL_CHARS = /[\u0000-\u001F\u007F]+/g;
const DEFAULT_MAX_LENGTH = 1200;

function normalizePrompt(value, maxLength = DEFAULT_MAX_LENGTH) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFC')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

module.exports = { normalizePrompt, DEFAULT_MAX_LENGTH };
