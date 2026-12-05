// API Handler: Full Vietnamese Drama Production Engine with Muse API Key
const crypto = require('crypto');
const { normalizePrompt } = require('../lib/prompt-text');

if (!global.__MUSE_ACCOUNTS) {
  global.__MUSE_ACCOUNTS = new Map();
}

function getAccountOrKey(req) {
  const authHeader = req.headers.authorization || '';
  const apiKey = authHeader.replace(/^Bearer\s+/i, '').trim() || req.body?.apiKey || req.query?.apiKey;

  if (apiKey && global.__MUSE_ACCOUNTS.has(apiKey)) {
    return { apiKey, account: global.__MUSE_ACCOUNTS.get(apiKey) };
  }
  if (global.__MUSE_ACCOUNTS.size > 0) {
    const acc = global.__MUSE_ACCOUNTS.values().next().value;
    return { apiKey: acc.apiKey, account: acc };
  }
  return { apiKey: apiKey || 'sk-muse-guest-studio', account: null };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-muse-token');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { apiKey, account } = getAccountOrKey(req);

    const {
      idea = 'Chàng rể lái xe ôm công nghệ bị cả dòng họ vợ sỉ nhục trong tiệc mừng thọ, thực chất là người thừa kế duy nhất của đế chế nghìn tỷ.',
      title = '',
      genre = 'Tổng tài ngầm / Bí mật thân phận / Báo thù',
      durationMinutes = 5,
      clipSeconds = 15,
      narratorAccent = 'Nam Bắc Bộ 45 tuổi (Trầm ấm, uy quyền)',
      ending = 'Nhân quả xứng đáng (Gieo gió gặt bão)',
      audioMode = 'A'
    } = req.body || {};

    const totalClips = Math.max(3, Math.min(40, Math.ceil((durationMinutes * 60) / clipSeconds)));
    console.log(`[Drama Engine] Producing "${title || idea.slice(0, 30)}..." (${account ? 'library key' : 'guest/request key'})`);

    const storyboard = await generateStoryboard({ idea, genre, totalClips, clipSeconds, ending });
    const productionTitle = title || storyboard.title || deriveTitleFromIdea(idea);

    // 1. Build the scene list from the storyboard written for this idea
    const scenes = [];
    const prompts = [];

    const storySummary = `Bộ phim "${productionTitle}" dựa trên ý tưởng: ${idea}. Kịch bản gồm ${totalClips} phân cảnh, mỗi phân cảnh ${clipSeconds} giây, kết thúc theo hướng: ${ending}.`;

    let fullStoryMarkdown = `# ${productionTitle}\n\n`;
    fullStoryMarkdown += `**Thể loại:** ${genre} | **Thời lượng:** ${durationMinutes} phút (${totalClips} phân cảnh, ${clipSeconds}s/clip)\n`;
    fullStoryMarkdown += `**Giọng dẫn chuyện:** ${narratorAccent} | **Nguồn kịch bản:** ${storyboard.source === 'ai' ? 'AI viết theo ý tưởng' : 'dựng từ ý tưởng (AI không phản hồi)'}\n\n`;
    fullStoryMarkdown += `## Tóm tắt cốt truyện:\n${storySummary}\n\n`;
    fullStoryMarkdown += `## Bảng phân vai giọng đọc (Voice Registry):\n`;
    fullStoryMarkdown += `- **NARRATOR_001:** Người dẫn chuyện (${narratorAccent})\n`;
    fullStoryMarkdown += `- **VOICE_001:** Nhân vật chính (Kiên nghị, trầm tĩnh, chịu nhẫn nhịn)\n`;
    fullStoryMarkdown += `- **VOICE_002:** Nhân vật phản diện (Hống hách, khinh người, gia trưởng)\n`;
    fullStoryMarkdown += `- **VOICE_003:** Người thân / Mẹ vợ (Sắc sảo, toan tính)\n\n`;
    fullStoryMarkdown += `## Phân cảnh kịch bản chi tiết & Chuỗi Prompt Muse AI:\n\n`;

    for (let i = 1; i <= totalClips; i++) {
      const numStr = String(i).padStart(3, '0');
      let act = 1;
      let sceneName = '';
      let visualEn = '';
      let narrationVi = '';
      let dialogueVi = '';
      let charName = 'MINH';
      let cameraMotion = 'cinematic slow push-in, 35mm lens';
      let lightingDesc = 'moody dramatic chiaroscuro lighting';

      const planned = storyboard.scenes[i - 1];
      sceneName = planned.sceneName;
      visualEn = planned.visualEn;
      narrationVi = planned.narrationVi;
      dialogueVi = planned.dialogueVi;
      charName = planned.charName || 'NHÂN VẬT CHÍNH';
      cameraMotion = planned.cameraMotion || cameraMotion;
      lightingDesc = planned.lightingDesc || lightingDesc;
      act = planned.act || (i <= totalClips * 0.33 ? 1 : i <= totalClips * 0.75 ? 2 : 3);

      // Muse AI formatted prompt
      const promptLine = `PROMPT ${numStr} | SCENE: ${sceneName} | VISUAL: ${visualEn} | ACTION: slow deliberate movement | CAMERA: ${cameraMotion} | LIGHTING: ${lightingDesc} | AUDIO MODE=${audioMode} | NARRATOR VOICE LOCK: NARRATOR_001 ${narratorAccent} | 00:00-00:08 NARRATION OWNER=NARRATOR_001 TEXT="${narrationVi}" | 00:08-00:13 CHARACTER_DIALOGUE OWNER=VOICE_001 NAME=${charName} TEXT="${dialogueVi}" | AMBIENCE: subtle dramatic strings and rain | SPEAKER FIREWALL: active | IVS: independent | NEGATIVE: no on-screen speech, no visible mouth movement, no lip-sync, no morphing, no floating objects, no extra limbs, no subtitles.`;

      prompts.push(promptLine);

      // Storyboard Image Prompt for Image Generation API
      const imagePrompt = `Cinematic still from Vietnamese drama film, ${visualEn}, 35mm anamorphic lens, shot on Arri Alexa, cinematic lighting, 8k resolution, highly detailed, photorealistic`;

      // Real Photorealistic AI Image URL (High-definition 1280x720, Arri Alexa 35mm cinematic still)
      const cleanVisual = normalizePrompt(visualEn);
      const realisticPrompt = encodeURIComponent(`cinematic dramatic still, ${cleanVisual}, masterpiece, highly detailed, photorealistic 8k, award winning film cinematography, 35mm photograph, shot on Arri Alexa`);
      const seed = (i * 7919 + 101) % 999999;
      const realAiUrl = `https://image.pollinations.ai/prompt/${realisticPrompt}?width=1280&height=720&nologo=true&seed=${seed}`;
      const localProxyUrl = `/api/drama/image?scene=${i}&prompt=${encodeURIComponent(visualEn)}&title=${encodeURIComponent(sceneName)}`;

      scenes.push({
        clipNumber: i,
        act: act,
        sceneName: sceneName,
        visualPrompt: visualEn,
        imagePrompt: imagePrompt,
        narration: narrationVi,
        dialogueOwner: charName,
        dialogue: dialogueVi,
        rawPrompt: promptLine,
        imageUrl: realAiUrl,
        aiImageUrl: realAiUrl,
        fallbackUrl: localProxyUrl
      });

      fullStoryMarkdown += `### Phân cảnh ${i} (${sceneName})\n`;
      fullStoryMarkdown += `- **Hình ảnh (Visual):** ${visualEn}\n`;
      fullStoryMarkdown += `- **MC Lời bình:** "${narrationVi}"\n`;
      fullStoryMarkdown += `- **Thoại [${charName}]:** "${dialogueVi}"\n`;
      fullStoryMarkdown += `- **Prompt Muse:** \`${promptLine}\`\n\n`;
    }

    // 2. Build exact SubRip .SRT format
    const srtContent = buildSrtSubtitles(scenes, clipSeconds);

    // Deduct quota if account exists
    if (account && account.quota) {
      account.quota.used += 1500;
      account.quota.remaining = Math.max(0, account.quota.total - account.quota.used);
    }

    return res.status(200).json({
      success: true,
      title: productionTitle,
      metadata: {
        genre,
        durationMinutes,
        clipSeconds,
        totalClips,
        narratorAccent,
        ending,
        apiKeyUsed: apiKey
      },
      storyMarkdown: fullStoryMarkdown,
      prompts: prompts,
      scenes: scenes,
      srtContent: srtContent,
      stats: {
        totalPrompts: prompts.length,
        totalScenes: scenes.length,
        estimatedDurationSec: totalClips * clipSeconds,
        generatedAt: new Date().toISOString()
      }
    });

  } catch (error) {
    console.error('[Drama Engine Error]', error);
    return res.status(500).json({
      success: false,
      error: `Lỗi trong quá trình tạo phim Drama: ${error.message}`
    });
  }
};

function deriveTitleFromIdea(idea) {
  const clean = normalizePrompt(idea);
  if (!clean) return 'Phim Ngắn Muse';
  const sentence = clean.split(/[.!?]/)[0].trim();
  const short = sentence.length > 72 ? `${sentence.slice(0, 69).trimEnd()}…` : sentence;
  return short.charAt(0).toUpperCase() + short.slice(1);
}

const PHASE_LABELS = ['Mở đầu', 'Diễn biến', 'Cao trào', 'Hồi kết'];

// Scenes written from the user's own idea when the AI writer is unreachable.
// No default plot: every line carries the idea the user typed.
function buildIdeaScenes({ idea, totalClips, ending }) {
  const shortIdea = normalizePrompt(idea, 90);
  const visuals = [
    `Establishing cinematic shot of ${shortIdea}, setting the scene, Vietnamese drama, 35mm anamorphic`,
    `Closer shot developing ${shortIdea}, rising tension, natural light, cinematic`,
    `Dramatic close-up at the peak of ${shortIdea}, strong emotion, chiaroscuro lighting`,
    `Wide closing shot of ${shortIdea}, resolution, atmospheric light`
  ];
  const narrations = [
    `Câu chuyện bắt đầu: ${shortIdea}.`,
    `Diễn biến: ${shortIdea} — mọi thứ dần căng thẳng hơn.`,
    `Cao trào: đúng lúc ${shortIdea}, mọi chuyện vỡ lẽ.`,
    `Hồi kết: ${shortIdea} khép lại với kết thúc ${ending || 'lắng đọng'}.`
  ];

  return Array.from({ length: totalClips }, (_, index) => {
    const phaseIndex = Math.min(PHASE_LABELS.length - 1, Math.floor((index * PHASE_LABELS.length) / totalClips));
    return {
      sceneName: `${PHASE_LABELS[phaseIndex]}: ${shortIdea}`,
      visualEn: visuals[phaseIndex],
      narrationVi: narrations[phaseIndex],
      dialogueVi: phaseIndex === 2 ? 'Mọi chuyện đã đi quá xa rồi!' : 'Chúng ta phải quyết định ngay bây giờ.',
      charName: 'NHÂN VẬT CHÍNH',
      act: phaseIndex + 1
    };
  });
}

function coerceScene(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const visualEn = normalizePrompt(raw.visualEn || raw.visual || '', 500);
  const narrationVi = normalizePrompt(raw.narrationVi || raw.narration || '', 500);
  if (!visualEn || !narrationVi) return null;
  return {
    sceneName: normalizePrompt(raw.sceneName || `Phân cảnh ${index + 1}`, 120),
    visualEn,
    narrationVi,
    dialogueVi: normalizePrompt(raw.dialogueVi || raw.dialogue || '', 300),
    charName: normalizePrompt(raw.charName || 'NHÂN VẬT CHÍNH', 60).toUpperCase(),
    act: Number(raw.act) || Math.min(3, Math.floor(index / 2) + 1)
  };
}

async function requestStoryboard({ idea, genre, totalClips, clipSeconds, ending }) {
  const instruction = `You are a Vietnamese short-drama screenwriter. Write exactly ${totalClips} scenes (${clipSeconds}s each) for this idea: "${idea}". Genre: ${genre}. Ending: ${ending}. Return ONLY JSON: {"title":"...","scenes":[{"sceneName":"...","visualEn":"English visual description","narrationVi":"Vietnamese narration","dialogueVi":"Vietnamese line","charName":"NAME"}]}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const response = await fetch(`https://text.pollinations.ai/${encodeURIComponent(instruction)}?model=openai`, {
      signal: controller.signal,
      headers: { Accept: 'text/plain' }
    });
    if (!response.ok) return null;
    const text = await response.text();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    const parsed = JSON.parse(text.slice(start, end + 1));
    const scenes = (Array.isArray(parsed.scenes) ? parsed.scenes : []).map(coerceScene).filter(Boolean);
    if (!scenes.length) return null;
    return { title: normalizePrompt(parsed.title || '', 80), scenes };
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function generateStoryboard({ idea, genre, totalClips, clipSeconds, ending }) {
  const ai = await requestStoryboard({ idea, genre, totalClips, clipSeconds, ending });
  if (ai && ai.scenes.length) {
    const scenes = ai.scenes.slice(0, totalClips);
    while (scenes.length < totalClips) {
      const extra = buildIdeaScenes({ idea, totalClips: totalClips - scenes.length, ending });
      scenes.push(...extra);
    }
    return { title: ai.title || deriveTitleFromIdea(idea), scenes, source: 'ai' };
  }
  return { title: deriveTitleFromIdea(idea), scenes: buildIdeaScenes({ idea, totalClips, ending }), source: 'fallback' };
}

function buildSrtSubtitles(scenes, clipSeconds = 15) {
  let srt = '';
  let counter = 1;

  function formatTime(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const ms = Math.floor((seconds % 1) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  }

  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i];
    const clipStart = i * clipSeconds;

    if (scene.narration) {
      const startStr = formatTime(clipStart + 1.2);
      const endStr = formatTime(clipStart + 8.2);
      srt += `${counter++}\n${startStr} --> ${endStr}\n${scene.narration}\n\n`;
    }

    if (scene.dialogue) {
      const startStr = formatTime(clipStart + 9.0);
      const endStr = formatTime(clipStart + 14.0);
      srt += `${counter++}\n${startStr} --> ${endStr}\n[${scene.dialogueOwner}]: "${scene.dialogue}"\n\n`;
    }
  }

  return srt;
}

module.exports.generateStoryboard = generateStoryboard;
module.exports.buildIdeaScenes = buildIdeaScenes;
module.exports.deriveTitleFromIdea = deriveTitleFromIdea;
module.exports.coerceScene = coerceScene;
