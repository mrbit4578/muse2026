// API Handler: /v1/videos
// There is no video model behind this gateway. The previous version returned
// status "completed" with a Pollinations still image (content_type image/jpeg)
// as data[0].url, so callers believed a video had been generated.
if (!global.__MUSE_VIDEO_TASKS) {
  global.__MUSE_VIDEO_TASKS = new Map();
}

const UNSUPPORTED = {
  error: {
    message: 'Chưa hỗ trợ tạo video thật: gateway này chỉ tạo ảnh tĩnh (không có model video). Hãy dùng Xưởng Phim Drama để dựng video Ken Burns từ ảnh tĩnh, hoặc /v1/images/generations để tạo ảnh.',
    type: 'not_implemented',
    code: 'VIDEO_NOT_SUPPORTED'
  }
};

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-muse-token, x-account-id');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method === 'POST') {
    const { prompt, image_url } = req.body || {};
    if (!prompt && !image_url) {
      return res.status(400).json({
        error: {
          message: 'Vui lòng cung cấp văn bản mô tả (prompt) hoặc hình ảnh tham chiếu (image_url)',
          type: 'invalid_request_error'
        }
      });
    }
    res.setHeader('Retry-After', '0');
    return res.status(501).json(UNSUPPORTED);
  }

  if (req.method === 'GET') {
    const urlParts = (req.url || '').split('/').pop()?.split('?') || [''];
    const taskId = req.query?.id || req.query?.taskId || urlParts[0];

    if (taskId && global.__MUSE_VIDEO_TASKS.has(taskId)) {
      return res.status(200).json(global.__MUSE_VIDEO_TASKS.get(taskId));
    }

    return res.status(200).json({ object: 'list', data: [] });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
