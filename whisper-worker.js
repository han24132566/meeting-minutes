/**
 * whisper-worker.js
 * Whisper.js 转写 Worker（ES Module，@xenova/transformers）
 * 完全本地推理，不依赖任何外部 API
 */
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2';

// 使用浏览器缓存，避免重复下载模型
env.allowLocalModels = false;
env.useBrowserCache  = true;

let transcriber = null;

async function loadModel() {
  self.postMessage({ type: 'status', msg: '正在加载 Whisper 语音识别模型（首次约需 1-2 分钟，后续秒开）…' });
  try {
    transcriber = await pipeline(
      'automatic-speech-recognition',
      'Xenova/whisper-tiny',
      {
        quantized: true,
        progress_callback: (p) => {
          if (p.status === 'downloading') {
            const pct = p.total ? Math.round((p.loaded / p.total) * 100) : 0;
            self.postMessage({ type: 'progress', pct, file: p.file || '' });
          }
        },
      }
    );
    self.postMessage({ type: 'ready' });
  } catch (e) {
    self.postMessage({ type: 'error', msg: '模型加载失败: ' + e.message });
  }
}

loadModel();

self.onmessage = async (ev) => {
  const { type, audio, sampleRate, id } = ev.data;
  if (type !== 'transcribe') return;

  if (!transcriber) {
    self.postMessage({ type: 'result', id, text: '' });
    return;
  }

  try {
    // 重采样到 16kHz（Whisper 要求）
    const resampled = resample(audio, sampleRate, 16000);

    const out = await transcriber(resampled, {
      language: 'chinese',
      task: 'transcribe',
      return_timestamps: false,
    });

    const text = (out.text || '').trim();
    self.postMessage({ type: 'result', id, text });
  } catch (e) {
    console.warn('Whisper transcribe error:', e);
    self.postMessage({ type: 'result', id, text: '' });
  }
};

/** 线性插值重采样 */
function resample(buf, fromRate, toRate) {
  if (fromRate === toRate) return buf;
  const ratio  = fromRate / toRate;
  const outLen = Math.round(buf.length / ratio);
  const out    = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * ratio;
    const lo     = Math.floor(srcIdx);
    const hi     = Math.min(lo + 1, buf.length - 1);
    const t      = srcIdx - lo;
    out[i]       = buf[lo] * (1 - t) + buf[hi] * t;
  }
  return out;
}
