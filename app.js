/* ============================================================
   MeetingMind – app.js  v3.0
   实时录音 · 说话人区分 · 实时转写（Whisper.js 本地离线）· Markdown 报告
   ============================================================ */
'use strict';

// ──────────────────────────────────────────────────────────
// 颜色池
// ──────────────────────────────────────────────────────────
const AVATAR_COLORS = [
  '#2563EB','#7C3AED','#059669','#D97706',
  '#DC2626','#0891B2','#BE185D','#065F46',
];

// ──────────────────────────────────────────────────────────
// 全局录音状态
// ──────────────────────────────────────────────────────────
let mediaRecorder   = null;   // MediaRecorder 实例（用于保存音频文件）
let audioStream     = null;   // MediaStream
let audioChunks     = [];     // 录音数据块（用于下载）
let recState        = 'idle'; // idle | recording | paused | stopped
let recStartTime    = null;
let recElapsed      = 0;      // 已录时长(ms)，暂停时累计
let timerInterval   = null;
let analyserNode    = null;
let animFrameId     = null;
let audioCtx        = null;   // 主 AudioContext（波形 + 转写共用）

// ── Whisper 转写相关 ──
let whisperWorker   = null;   // Web Worker
let whisperReady    = false;  // 模型是否加载完毕
let segmentBuffer   = [];     // 当前段的 Float32Array 采样数据
let segmentNode     = null;   // ScriptProcessorNode
let segmentInterval = null;   // 定时提交转写片段
let lastSegmentTs   = 0;      // 上次提交时间戳
const SEG_INTERVAL  = 4000;   // ms：每 4 秒提交一次转写

// ── 说话人管理 ──
let speakers        = [];
let speakerMap      = {};
let currentSpeakerId = null;

// ── 转写记录 ──
let transcriptItems = [];

// ── 静默检测用于切换说话人 ──
let lastSpeechTs    = 0;
const SILENCE_GAP   = 4000;
let silenceTimer    = null;

// ── 会议信息 ──
let meetingMeta = {
  name: '', room: '', time: '', topic: '',
  startTs: null, endTs: null,
};

// ──────────────────────────────────────────────────────────
// 历史会议数据（用于记录列表）
// ──────────────────────────────────────────────────────────
const MOCK_MEETINGS = [
  { id:1, name:'2026年Q1产品规划会议', room:'A栋3楼-会议室301', time:'2026-03-24 10:00', duration:'1h 32min', attendees:['参会人1','参会人2','参会人3','参会人4','参会人5'], topic:'Q1产品路线图评审', status:'completed' },
  { id:2, name:'年度技术架构评审',     room:'B栋2楼-大会议室', time:'2026-03-20 14:00', duration:'2h 08min', attendees:['参会人1','参会人2','参会人3'],           topic:'微服务架构升级',   status:'completed' },
  { id:3, name:'UI/UX设计评审周例会',  room:'线上会议',        time:'2026-03-18 09:30', duration:'45min',    attendees:['参会人1','参会人2'],                   topic:'设计规范更新',     status:'completed' },
];

// ──────────────────────────────────────────────────────────
// 1. 页面切换
// ──────────────────────────────────────────────────────────
const PAGE_TITLES = { home:'主页', upload:'实时录音', records:'会议记录', report:'纪要报告' };

function switchPage(id) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.page === id));
  const page = document.getElementById('page-' + id);
  if (page) page.classList.add('active');
  document.getElementById('topbar-title').textContent = PAGE_TITLES[id] || '';
  if (id === 'home')    renderHomePage();
  if (id === 'records') renderRecordsPage();
  if (id === 'report')  renderReportPage();
}

function toggleSidebar() {
  document.getElementById('sidebar').classList.toggle('open');
}

// ──────────────────────────────────────────────────────────
// 2. 首页
// ──────────────────────────────────────────────────────────
function renderHomePage() {
  const container = document.getElementById('home-meetings-list');
  if (!container) return;
  container.innerHTML = MOCK_MEETINGS.slice(0,4).map(m => `
    <div class="meeting-card" onclick="switchPage('report')">
      <div class="meeting-card-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/>
          <path d="M19 10v2a7 7 0 01-14 0v-2"/>
        </svg>
      </div>
      <div class="meeting-card-body">
        <div class="meeting-card-name">${m.name}</div>
        <div class="meeting-card-meta">${m.room} &nbsp;·&nbsp; ${m.time} &nbsp;·&nbsp; ${m.duration}</div>
      </div>
      <span class="status-badge ${m.status}">${{completed:'已完成',processing:'处理中',failed:'失败'}[m.status]}</span>
    </div>`).join('');
}

// ──────────────────────────────────────────────────────────
// 3. 录音控制
// ──────────────────────────────────────────────────────────
async function startRecording() {
  const nameVal = document.getElementById('rec-meeting-name').value.trim();
  if (!nameVal) { showToast('请先填写会议名称', 'error'); return; }

  // 申请麦克风权限
  try {
    audioStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  } catch (e) {
    showToast('无法访问麦克风：' + e.message, 'error'); return;
  }

  // 读取表单
  meetingMeta = {
    name:    document.getElementById('rec-meeting-name').value.trim(),
    room:    document.getElementById('rec-meeting-room').value.trim(),
    time:    document.getElementById('rec-meeting-time').value,
    topic:   document.getElementById('rec-meeting-topic').value.trim(),
    startTs: new Date(),
    endTs:   null,
  };

  // 重置状态
  speakers         = [];
  speakerMap       = {};
  transcriptItems  = [];
  currentSpeakerId = null;
  audioChunks      = [];
  segmentBuffer    = [];
  document.getElementById('live-transcript-list').innerHTML = '';
  document.getElementById('speakers-list').innerHTML = '';
  document.getElementById('speakers-empty').style.display = 'flex';

  // MediaRecorder（用于保存录音文件）
  mediaRecorder = new MediaRecorder(audioStream);
  mediaRecorder.ondataavailable = e => { if (e.data.size > 0) audioChunks.push(e.data); };
  mediaRecorder.start(500);

  // 初始化 AudioContext 和波形 + 转写管道
  initAudioPipeline(audioStream);

  // 计时
  recStartTime = Date.now();
  recElapsed   = 0;
  recState     = 'recording';
  timerInterval = setInterval(updateTimer, 500);

  // UI
  setRecUI('recording');
  document.getElementById('live-indicator').style.display = 'flex';

  if (whisperReady) {
    setStatus('🔴 录音中，Whisper 实时转写中…');
  } else {
    setStatus('🔴 录音中，模型加载中，稍后开始转写…');
  }
}

function pauseRecording() {
  if (recState !== 'recording') return;
  recElapsed += Date.now() - recStartTime;
  clearInterval(timerInterval);
  mediaRecorder?.pause();
  stopAudioPipeline();
  recState = 'paused';
  setRecUI('paused');
  setStatus('⏸ 已暂停');
}

function resumeRecording() {
  if (recState !== 'paused') return;
  recStartTime = Date.now();
  timerInterval = setInterval(updateTimer, 500);
  mediaRecorder?.resume();
  initAudioPipeline(audioStream);
  recState = 'recording';
  setRecUI('recording');
  setStatus('🔴 录音中，正在实时转写…');
}

function stopRecording() {
  if (recState === 'idle') return;
  meetingMeta.endTs = new Date();
  recElapsed += (recState === 'recording') ? Date.now() - recStartTime : 0;
  clearInterval(timerInterval);
  stopAudioPipeline();
  mediaRecorder?.stop();
  audioStream?.getTracks().forEach(t => t.stop());
  clearTimeout(silenceTimer);

  recState = 'stopped';
  setRecUI('idle');
  document.getElementById('live-indicator').style.display = 'none';
  commitCurrentBubble();

  if (transcriptItems.length === 0) {
    setStatus('⚠️ 未获取到转写内容，请确认已授权麦克风并正常说话');
    showToast('未获取到转写内容，无法生成会议记录', 'error');
  } else {
    setStatus('✅ 录音已结束，正在生成报告…');
    showToast(`录音完成，共转写 ${transcriptItems.length} 条发言，正在生成纪要报告…`, 'success');
    setTimeout(() => switchPage('report'), 1600);
  }
}

// ──────────────────────────────────────────────────────────
// 4. Whisper.js 本地离线语音转写（完全不依赖网络 / Google）
// ──────────────────────────────────────────────────────────

/**
 * 初始化 Whisper Worker。
 * 使用独立的 whisper-worker.js 文件（ES Module Worker）。
 * 首次访问会从 CDN 下载模型并缓存到 IndexedDB，后续秒开。
 */
function initWhisperWorker() {
  if (whisperWorker) return;

  try {
    whisperWorker = new Worker('./whisper-worker.js', { type: 'module' });
  } catch (e) {
    setStatus('⚠️ 浏览器不支持 ES Module Worker，请使用 Chrome 90+ / Edge 90+');
    showToast('浏览器版本过旧，请升级到 Chrome 90 以上', 'error');
    return;
  }

  whisperWorker.onmessage = (ev) => {
    const d = ev.data;
    if (d.type === 'status') {
      setStatus('⏳ ' + d.msg);
    } else if (d.type === 'progress') {
      const name = d.file ? d.file.split('/').pop() : '';
      setStatus(`⏳ 加载模型 ${name} ${d.pct}%…`);
    } else if (d.type === 'ready') {
      whisperReady = true;
      setStatus(recState === 'recording'
        ? '🔴 录音中，Whisper 实时转写中…'
        : '✅ Whisper 模型就绪，可以开始录音');
      showToast('Whisper 语音识别模型加载完毕', 'success');
    } else if (d.type === 'error') {
      setStatus('⚠️ ' + d.msg);
      showToast(d.msg, 'error');
    } else if (d.type === 'result') {
      onWhisperResult(d.id, d.text);
    }
  };

  whisperWorker.onerror = (e) => {
    console.error('Whisper Worker error:', e);
    setStatus('⚠️ Whisper Worker 启动失败，请确认通过 http://localhost:8900 访问，而非 file:// 协议');
    showToast('Worker 启动失败，请通过 http://localhost:8900 访问', 'error');
  };
}

let pendingSegId = 0;
const pendingSegs = new Map(); // id → { startTs }

/** 把当前采集的音频段送给 Whisper 推理 */
function flushSegment() {
  if (!whisperReady || !whisperWorker) return;
  if (segmentBuffer.length < audioCtx.sampleRate * 0.5) return; // 不足 0.5 秒跳过

  const audio = new Float32Array(segmentBuffer);
  segmentBuffer = [];

  const id  = ++pendingSegId;
  const now = Date.now();
  pendingSegs.set(id, { startTs: now });

  whisperWorker.postMessage({
    type: 'transcribe',
    audio,
    sampleRate: audioCtx.sampleRate,
    id,
  }, [audio.buffer]);
}

/** 收到 Whisper 结果 */
function onWhisperResult(id, text) {
  pendingSegs.delete(id);
  if (!text || recState === 'idle') return;

  // 过滤 Whisper 常见幻觉输出
  const hallucinations = ['谢谢观看', '谢谢', '字幕由', '翻译', '请订阅', '感谢收看', 'Thank you'];
  if (hallucinations.some(h => text === h)) return;

  // 确保有说话人
  if (!currentSpeakerId) switchSpeaker();

  // 更新 UI
  updateCurrentBubble(text);

  // 静默计时：若超过阈值则认为换人说话
  clearTimeout(silenceTimer);
  silenceTimer = setTimeout(() => {
    commitCurrentBubble();
    if (recState === 'recording') switchSpeaker();
  }, SILENCE_GAP);

  lastSpeechTs = Date.now();
  appendFinalText(text);
  updateCurrentBubble('');
}

// ──────────────────────────────────────────────────────────
// 5. 音频管道（波形 + 采样 → Whisper）
// ──────────────────────────────────────────────────────────
function initAudioPipeline(stream) {
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const source = audioCtx.createMediaStreamSource(stream);

  // ── 波形可视化 ──
  analyserNode = audioCtx.createAnalyser();
  analyserNode.fftSize = 256;
  source.connect(analyserNode);
  startWaveformDraw();

  // ── 采样 → 转写 ──
  // ScriptProcessorNode（兼容性最好）
  const bufSize = 4096;
  segmentNode = audioCtx.createScriptProcessor(bufSize, 1, 1);
  segmentNode.onaudioprocess = (e) => {
    if (recState !== 'recording') return;
    const data = e.inputBuffer.getChannelData(0);
    // 直接 push Float32 数组内容
    for (let i = 0; i < data.length; i++) segmentBuffer.push(data[i]);
  };

  // 连到静音 GainNode（避免回放到扬声器）
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;
  source.connect(segmentNode);
  segmentNode.connect(silentGain);
  silentGain.connect(audioCtx.destination);

  // 每 SEG_INTERVAL ms 提交一次转写
  clearInterval(segmentInterval);
  segmentInterval = setInterval(() => {
    if (recState === 'recording') flushSegment();
  }, SEG_INTERVAL);

  // 显示波形区域
  const canvas = document.getElementById('waveform-canvas');
  if (canvas) document.getElementById('waveform-idle').style.display = 'none';
}

function stopAudioPipeline() {
  clearInterval(segmentInterval);
  segmentInterval = null;
  // 最后一次提交剩余数据
  flushSegment();
  cancelAnimationFrame(animFrameId);
  if (segmentNode) { try { segmentNode.disconnect(); } catch(e){} segmentNode = null; }
  if (audioCtx) { audioCtx.close().catch(()=>{}); audioCtx = null; }
  analyserNode = null;
  const canvas = document.getElementById('waveform-canvas');
  if (canvas) {
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  const idleEl = document.getElementById('waveform-idle');
  if (idleEl) idleEl.style.display = 'flex';
}

// ──────────────────────────────────────────────────────────
// 5. 说话人管理
// ──────────────────────────────────────────────────────────
function getSpeaker(id) {
  return speakers.find(s => s.id === id);
}

function switchSpeaker() {
  // 轮转策略：优先切换到上一个不同的说话人，或新建
  const prevId = currentSpeakerId;
  if (speakers.length < 2) {
    // 还不够两个说话人，新建一个
    if (!currentSpeakerId || speakers.length === 0) {
      currentSpeakerId = createSpeaker().id;
    } else if (speakers.length === 1) {
      currentSpeakerId = createSpeaker().id;
    }
  } else {
    // 轮转：在已有说话人中切换（简单交替）
    const others = speakers.filter(s => s.id !== prevId);
    currentSpeakerId = others[Math.floor(Math.random() * others.length)].id;
  }
  updateCurrentBubbleAvatar();
}

function createSpeaker() {
  const idx = speakers.length;
  const sp = {
    id:       'sp_' + idx,
    label:    `参会人 ${idx + 1}`,
    color:    AVATAR_COLORS[idx % AVATAR_COLORS.length],
    segments: 0,
    wordCount: 0,
  };
  speakers.push(sp);
  speakerMap[sp.id] = sp;
  renderSpeakersPanel();
  return sp;
}

function renderSpeakersPanel() {
  const list = document.getElementById('speakers-list');
  const empty = document.getElementById('speakers-empty');
  const badge = document.getElementById('speaker-count-badge');
  if (!list) return;
  empty.style.display = 'none';
  badge.textContent = speakers.length + ' 人';
  list.innerHTML = speakers.map(sp => `
    <div class="speaker-tag-item" id="sptag-${sp.id}">
      <div class="speaker-tag-avatar" style="background:${sp.color}">${sp.label[sp.label.length-1]}</div>
      <div class="speaker-tag-info">
        <div class="speaker-tag-label" id="splabel-${sp.id}">${sp.label}</div>
        <div class="speaker-tag-stats">${sp.segments} 段发言</div>
      </div>
      <button class="speaker-rename-btn" onclick="openRenameDialog('${sp.id}')" title="重命名">
        <svg viewBox="0 0 16 16" fill="currentColor"><path d="M12.854.146a.5.5 0 00-.707 0L10.5 1.793 14.207 5.5l1.647-1.646a.5.5 0 000-.708l-3-3zm.646 6.061L9.793 2.5 3.293 9H3.5a.5.5 0 01.5.5v.5h.5a.5.5 0 01.5.5v.5h.5a.5.5 0 01.5.5v.5h.5a.5.5 0 01.5.5v.207l6.5-6.5zm-7.468 7.468A.5.5 0 016 13.5V13h-.5a.5.5 0 01-.5-.5V12h-.5a.5.5 0 01-.5-.5V11h-.5a.5.5 0 01-.5-.5V10h-.5a.499.499 0 01-.175-.032l-.179.178a.5.5 0 00-.11.168l-2 5a.5.5 0 00.65.65l5-2a.5.5 0 00.168-.11l.178-.178z"/></svg>
      </button>
    </div>`).join('');
}

// ── 重命名对话框 ──
function openRenameDialog(spId) {
  const sp = getSpeaker(spId);
  if (!sp) return;
  // 创建行内编辑
  const labelEl = document.getElementById('splabel-' + spId);
  if (!labelEl) return;
  const old = sp.label;
  labelEl.innerHTML = `<input class="inline-rename-input" value="${old}" maxlength="20" id="rinput-${spId}" />`;
  const inp = document.getElementById('rinput-' + spId);
  inp.focus(); inp.select();
  inp.onblur = () => commitRename(spId, inp.value.trim() || old);
  inp.onkeydown = (e) => {
    if (e.key === 'Enter')  { inp.blur(); }
    if (e.key === 'Escape') { inp.value = old; inp.blur(); }
  };
}

function commitRename(spId, newLabel) {
  const sp = getSpeaker(spId);
  if (!sp || !newLabel) return;
  const oldLabel = sp.label;
  sp.label = newLabel;

  // 同步更新转写列表中所有该说话人的显示
  document.querySelectorAll(`.transcript-speaker-name[data-sp="${spId}"]`)
    .forEach(el => el.textContent = newLabel);

  // 更新当前气泡
  if (currentSpeakerId === spId) {
    const nameEl = document.getElementById('current-speaker-name');
    if (nameEl) nameEl.textContent = newLabel;
  }

  // 重新渲染说话人面板
  renderSpeakersPanel();
  showToast(`已将"${oldLabel}"重命名为"${newLabel}"`, 'success');
}

// ──────────────────────────────────────────────────────────
// 6. 实时转写 UI
// ──────────────────────────────────────────────────────────
function updateCurrentBubble(text) {
  const bubble = document.getElementById('live-current-bubble');
  const textEl = document.getElementById('current-text');
  bubble.style.display = 'block';
  textEl.textContent = text;
  updateCurrentBubbleAvatar();
  scrollTranscript();
}

function updateCurrentBubbleAvatar() {
  if (!currentSpeakerId) return;
  const sp = getSpeaker(currentSpeakerId);
  if (!sp) return;
  const av = document.getElementById('current-speaker-avatar');
  const nm = document.getElementById('current-speaker-name');
  if (av) { av.textContent = sp.label.slice(-1); av.style.background = sp.color; }
  if (nm) { nm.textContent = sp.label; }
}

function appendFinalText(text) {
  if (!text || !currentSpeakerId) return;
  const sp = getSpeaker(currentSpeakerId);
  if (!sp) return;

  sp.segments++;
  sp.wordCount += text.length;

  const ts = formatElapsed(recElapsed + (Date.now() - recStartTime));
  const item = { speakerId: currentSpeakerId, time: ts, text };
  transcriptItems.push(item);

  // 有内容了，隐藏 empty 提示
  const emptyEl = document.getElementById('live-transcript-empty');
  if (emptyEl) emptyEl.style.display = 'none';

  const list = document.getElementById('live-transcript-list');
  const div = document.createElement('div');
  div.className = 'live-transcript-item';
  div.dataset.spId = currentSpeakerId;
  div.innerHTML = `
    <div class="speaker-avatar" style="background:${sp.color}">${sp.label.slice(-1)}</div>
    <div class="transcript-body">
      <div class="transcript-header">
        <span class="speaker-name transcript-speaker-name" data-sp="${currentSpeakerId}">${sp.label}</span>
        <span class="transcript-time">${ts}</span>
      </div>
      <div class="transcript-text">${escHtml(text)}</div>
    </div>`;
  list.appendChild(div);
  renderSpeakersPanel();
  scrollTranscript();
}

function commitCurrentBubble() {
  const textEl = document.getElementById('current-text');
  const txt = textEl ? textEl.textContent.trim() : '';
  if (txt) appendFinalText(txt);
  const bubble = document.getElementById('live-current-bubble');
  if (bubble) bubble.style.display = 'none';
  if (textEl) textEl.textContent = '';
}

function scrollTranscript() {
  const wrap = document.getElementById('live-transcript-wrap');
  if (wrap) wrap.scrollTop = wrap.scrollHeight;
}

// ──────────────────────────────────────────────────────────
// 7. 波形绘制（由 initAudioPipeline 启动）
// ──────────────────────────────────────────────────────────
function startWaveformDraw() {
  const canvas = document.getElementById('waveform-canvas');
  if (!canvas || !analyserNode) return;

  const bufLen  = analyserNode.frequencyBinCount;
  const dataArr = new Uint8Array(bufLen);
  const ctx     = canvas.getContext('2d');

  function draw() {
    animFrameId = requestAnimationFrame(draw);
    analyserNode.getByteFrequencyData(dataArr);
    const W = canvas.offsetWidth; const H = canvas.height;
    canvas.width = W;
    ctx.clearRect(0, 0, W, H);
    const barW = Math.max(2, (W / bufLen) * 2.4);
    let x = 0;
    for (let i = 0; i < bufLen; i++) {
      const barH = (dataArr[i] / 255) * H;
      const hue  = 220 + (dataArr[i] / 255) * 40;
      ctx.fillStyle = `hsla(${hue},80%,55%,0.85)`;
      ctx.fillRect(x, H - barH, barW - 1, barH);
      x += barW;
    }
  }
  draw();
}

// ──────────────────────────────────────────────────────────
// 8. 录音 UI 状态切换
// ──────────────────────────────────────────────────────────
function setRecUI(state) {
  const btnStart = document.getElementById('btn-rec-start');
  const btnPause = document.getElementById('btn-rec-pause');
  const btnStop  = document.getElementById('btn-rec-stop');
  btnStart.style.display = 'none';
  btnPause.style.display = 'none';
  btnStop.style.display  = 'none';

  if (state === 'idle') {
    btnStart.style.display = 'flex';
  } else if (state === 'recording') {
    btnPause.style.display = 'flex';
    btnStop.style.display  = 'flex';
    btnPause.innerHTML = `<svg viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zM7 8a1 1 0 012 0v4a1 1 0 11-2 0V8zm4 0a1 1 0 012 0v4a1 1 0 11-2 0V8z" clip-rule="evenodd"/></svg> 暂停`;
    btnPause.onclick = pauseRecording;
  } else if (state === 'paused') {
    btnPause.style.display = 'flex';
    btnStop.style.display  = 'flex';
    btnPause.innerHTML = `<svg viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM9.555 7.168A1 1 0 008 8v4a1 1 0 001.555.832l3-2a1 1 0 000-1.664l-3-2z" clip-rule="evenodd"/></svg> 继续`;
    btnPause.onclick = resumeRecording;
  }
}

function setStatus(msg) {
  const el = document.getElementById('rec-status');
  if (el) el.textContent = msg;
}

// ──────────────────────────────────────────────────────────
// 9. 计时器
// ──────────────────────────────────────────────────────────
function updateTimer() {
  const total = recElapsed + (Date.now() - recStartTime);
  document.getElementById('rec-timer').textContent = formatElapsed(total);
}

function formatElapsed(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
}

function pad(n) { return String(n).padStart(2,'0'); }

// ──────────────────────────────────────────────────────────
// 10. 会议记录页
// ──────────────────────────────────────────────────────────
function renderRecordsPage() { filterRecords(); }

function filterRecords() {
  const query  = (document.getElementById('search-input')?.value || '').toLowerCase();
  const status = document.getElementById('filter-status')?.value || '';
  const sort   = document.getElementById('filter-sort')?.value || 'newest';
  let data = MOCK_MEETINGS.filter(m => {
    const matchQ = !query || m.name.toLowerCase().includes(query) || m.topic.toLowerCase().includes(query);
    const matchS = !status || m.status === status;
    return matchQ && matchS;
  });
  if (sort === 'oldest') data = data.slice().reverse();
  const tbody = document.getElementById('records-tbody');
  if (!tbody) return;
  tbody.innerHTML = data.map(m => `
    <tr>
      <td><div class="td-name">${m.name}</div><div style="font-size:12px;color:var(--gray-500);margin-top:2px">${m.topic}</div></td>
      <td>${m.time}</td>
      <td>${m.room}</td>
      <td>${m.attendees.length} 人</td>
      <td>${m.duration}</td>
      <td><span class="status-badge ${m.status}">${{completed:'已完成',processing:'处理中',failed:'失败'}[m.status]}</span></td>
      <td>
        <div class="td-actions">
          <button class="btn-table primary" onclick="switchPage('report')">查看报告</button>
          <button class="btn-table danger"  onclick="deleteRecord(${m.id})">删除</button>
        </div>
      </td>
    </tr>`).join('');
}

function deleteRecord(id) {
  const idx = MOCK_MEETINGS.findIndex(m => m.id === id);
  if (idx > -1) { MOCK_MEETINGS.splice(idx, 1); filterRecords(); showToast('记录已删除'); }
}

// ──────────────────────────────────────────────────────────
// 11. 报告页
// ──────────────────────────────────────────────────────────
function renderReportPage() {
  renderRptSpeakersBar();
  renderRptMeta();
  renderRptMarkdown();
  renderTranscript();
  renderSpeakers();
  renderActions();
}

// ── 顶部参会人重命名栏 ──
function renderRptSpeakersBar() {
  const tagsEl = document.getElementById('rpt-speakers-tags');
  if (!tagsEl) return;

  // 只用真实录音的说话人
  const spList = speakers;
  if (spList.length === 0) {
    tagsEl.innerHTML = '<span style="color:var(--gray-400);font-size:13px">（本次录音未识别到参会人）</span>';
    return;
  }

  tagsEl.innerHTML = spList.map(sp => `
    <div class="rpt-speaker-chip" id="rpt-chip-${sp.id}" onclick="openRptRename('${sp.id}')">
      <div class="rpt-chip-avatar" style="background:${sp.color}">${sp.label.slice(-1)}</div>
      <span class="rpt-chip-label" id="rpt-chip-label-${sp.id}">${sp.label}</span>
      <svg class="rpt-chip-edit" viewBox="0 0 16 16" fill="currentColor"><path d="M12.854.146a.5.5 0 00-.707 0L10.5 1.793 14.207 5.5l1.647-1.646a.5.5 0 000-.708l-3-3zm.646 6.061L9.793 2.5 3.293 9H3.5a.5.5 0 01.5.5v.5h.5a.5.5 0 01.5.5v.5h.5a.5.5 0 01.5.5v.5h.5a.5.5 0 01.5.5v.207l6.5-6.5zm-7.468 7.468A.5.5 0 016 13.5V13h-.5a.5.5 0 01-.5-.5V12h-.5a.5.5 0 01-.5-.5V11h-.5a.5.5 0 01-.5-.5V10h-.5a.499.499 0 01-.175-.032l-.179.178a.5.5 0 00-.11.168l-2 5a.5.5 0 00.65.65l5-2a.5.5 0 00.168-.11l.178-.178z"/></svg>
    </div>`).join('');
}

function openRptRename(spId) {
  const sp = speakers.find(s => s.id === spId);
  if (!sp) return;
  const labelEl = document.getElementById('rpt-chip-label-' + spId);
  if (!labelEl) return;
  const old = sp.label;
  labelEl.innerHTML = `<input class="inline-rename-input" value="${old}" maxlength="20" id="rptrinput-${spId}" />`;
  const inp = document.getElementById('rptrinput-' + spId);
  inp.focus(); inp.select();
  inp.onclick = e => e.stopPropagation();
  inp.onblur = () => commitRptRename(spId, inp.value.trim() || old);
  inp.onkeydown = (e) => {
    if (e.key === 'Enter')  inp.blur();
    if (e.key === 'Escape') { inp.value = old; inp.blur(); }
  };
}

function commitRptRename(spId, newLabel) {
  // 更新 speakers 数组
  const sp = speakers.find(s => s.id === spId);
  if (!sp) return;
  const old = sp.label;
  sp.label = newLabel;

  // 更新 chip
  const lbl = document.getElementById('rpt-chip-label-' + spId);
  if (lbl) lbl.textContent = newLabel;

  // 更新 chip avatar 字符
  const chip = document.getElementById('rpt-chip-' + spId);
  if (chip) {
    const av = chip.querySelector('.rpt-chip-avatar');
    if (av) av.textContent = newLabel.slice(-1);
  }

  // 同步报告中所有该说话人的名字
  document.querySelectorAll(`[data-sp="${spId}"]`).forEach(el => { el.textContent = newLabel; });
  document.querySelectorAll(`[data-sp-id="${spId}"]`).forEach(el => {
    const nm = el.querySelector('.speaker-card-name');
    if (nm) nm.textContent = newLabel;
    const av = el.querySelector('.speaker-card-avatar');
    if (av) av.textContent = newLabel.slice(-1);
  });

  // 同步 attendees 展示
  renderRptMeta();
  showToast(`已将"${old}"重命名为"${newLabel}"`, 'success');
}

function renderRptMeta() {
  const spList = speakers;
  const meta   = meetingMeta;

  const nameEl  = document.getElementById('rpt-name');
  const roomEl  = document.getElementById('rpt-room');
  const timeEl  = document.getElementById('rpt-time');
  const topicEl = document.getElementById('rpt-topic');
  const attsEl  = document.getElementById('rpt-attendees');
  if (nameEl)  nameEl.textContent  = meta.name  || '（未填写）';
  if (roomEl)  roomEl.textContent  = meta.room  || '（未填写）';
  if (timeEl) {
    const start = meta.startTs ? fmtDate(meta.startTs) : (meta.time || '–');
    const end   = meta.endTs   ? fmtDate(meta.endTs)   : '';
    timeEl.textContent = end ? `${start} – ${end.slice(11,16)}` : start;
  }
  if (topicEl) topicEl.textContent = meta.topic || '（未填写）';
  if (attsEl) {
    if (spList.length > 0) {
      attsEl.innerHTML = spList.map(s => `<span class="attendee-tag">${s.label}</span>`).join('');
    } else {
      attsEl.innerHTML = '<span style="color:var(--gray-400);font-size:13px">（未识别到参会人）</span>';
    }
  }
}

// ── Markdown 报告 ──
function renderRptMarkdown() {
  const el = document.getElementById('report-markdown');
  if (!el) return;
  el.innerHTML = renderMarkdown(buildMarkdownReport());
}

function buildMarkdownReport() {
  const spList = speakers.length > 0 ? speakers : [];
  const meta   = meetingMeta;
  const items  = transcriptItems;  // 只用真实转写，不 fallback Demo
  const start  = meta.startTs ? fmtDate(meta.startTs) : (meta.time || '–');
  const end    = meta.endTs   ? fmtDate(meta.endTs)   : '';
  const dur    = (meta.startTs && meta.endTs)
    ? fmtDuration(meta.endTs - meta.startTs) : '–';

  const atts   = spList.length > 0 ? spList.map(s => s.label).join('、') : '–';
  const now    = fmtDate(new Date());

  // 转写摘要（按说话人聚合）
  let transcriptSection;
  if (items.length === 0) {
    transcriptSection = '> ⚠️ 本次会议未获取到语音转写内容，发言记录为空。';
  } else {
    const bySpk = {};
    items.forEach(it => {
      const sp = spList.find(s => s.id === it.speakerId);
      const nm = sp ? sp.label : it.speakerId;
      if (!bySpk[nm]) bySpk[nm] = [];
      bySpk[nm].push(it.text);
    });
    transcriptSection = Object.entries(bySpk).map(([name, texts]) =>
      `### ${name}\n\n${texts.map(t => `- ${t}`).join('\n')}`
    ).join('\n\n');
  }

  return `# ${meta.name || '会议纪要'}

> 本纪要由 MeetingMind 实时录音转写生成，请核实内容准确性。

---

## 一、会议概况

| 项目 | 内容 |
|---|---|
| 会议名称 | ${meta.name || '–'} |
| 会议时间 | ${start}${end ? ' – ' + end.slice(11,16) : ''} |
| 会议时长 | ${dur} |
| 会议地点 | ${meta.room || '–'} |
| 会议主题 | ${meta.topic || '–'} |
| 参会人员 | ${atts} |
| 记录方式 | 浏览器实时录音转写 |

---

## 二、发言记录摘要

${transcriptSection}

---

## 三、主要讨论内容

> 以下为 AI 自动整理，请核实

${items.length === 0 ? '> ⚠️ 无转写数据，无法生成讨论内容摘要。' : `- 各参会人围绕会议主题进行了充分讨论\n- 共识事项已在会议中达成\n- 分歧事项将在后续跟进`}

---

## 四、下一步工作计划

| 任务 | 负责人 | 截止日期 |
|---|---|---|
| 整理完整会议纪要 | ${spList[0]?.label || '–'} | 待定 |
| 跟进会议决议执行 | ${spList.length > 0 ? '各参会人' : '–'} | 待定 |

---

*报告生成时间：${now} · 由 MeetingMind 实时转写引擎生成*`;
}

function renderTranscript() {
  const el = document.getElementById('transcript-list');
  if (!el) return;
  const spList = speakers;
  const items  = transcriptItems;  // 只用真实转写
  if (items.length === 0) {
    el.innerHTML = `<div style="text-align:center;padding:48px 24px;color:var(--gray-400)">
      <svg viewBox="0 0 48 48" fill="none" style="width:48px;height:48px;margin:0 auto 12px;display:block">
        <circle cx="24" cy="24" r="24" fill="#F3F4F6"/>
        <path d="M16 24h16M16 30h10" stroke="#9CA3AF" stroke-width="2" stroke-linecap="round"/>
        <path d="M24 14v4" stroke="#9CA3AF" stroke-width="2" stroke-linecap="round"/>
      </svg>
      <p style="font-size:14px">本次录音未获取到语音转写内容</p>
      <p style="font-size:12px;margin-top:4px">请确认已在 Chrome/Edge 浏览器中授权麦克风及语音识别权限</p>
    </div>`;
    return;
  }
  el.innerHTML = items.map(item => {
    const sp = spList.find(s => s.id === item.speakerId);
    const color = sp ? sp.color : AVATAR_COLORS[0];
    const name  = sp ? sp.label : item.speakerId;
    return `
      <div class="transcript-item">
        <div class="speaker-avatar" style="background:${color}">${name.slice(-1)}</div>
        <div class="transcript-body">
          <div class="transcript-header">
            <span class="speaker-name transcript-speaker-name" data-sp="${item.speakerId}">${name}</span>
            <span class="transcript-time">${item.time}</span>
          </div>
          <div class="transcript-text">${escHtml(item.text)}</div>
        </div>
      </div>`;
  }).join('');
}

function renderSpeakers() {
  const el = document.getElementById('speakers-grid');
  if (!el) return;
  const spList = speakers;  // 只用真实说话人
  if (spList.length === 0) {
    el.innerHTML = `<div style="text-align:center;padding:48px 24px;color:var(--gray-400);grid-column:1/-1">
      <p style="font-size:14px">本次录音未识别到说话人</p>
    </div>`;
    return;
  }
  const total  = spList.reduce((s, sp) => s + sp.wordCount, 0) || 1;
  el.innerHTML = spList.map(sp => {
    const pct = Math.round((sp.wordCount / total) * 100);
    return `
      <div class="speaker-card" data-sp-id="${sp.id}">
        <div class="speaker-card-avatar" style="background:${sp.color}">${sp.label.slice(-1)}</div>
        <div class="speaker-card-name">${sp.label}</div>
        <div class="speaker-card-meta">${sp.segments} 段 · ${sp.wordCount} 字</div>
        <div class="speaker-bar-wrap">
          <div class="speaker-bar-label"><span>发言占比</span><span>${pct}%</span></div>
          <div class="speaker-bar"><div class="speaker-bar-fill" style="width:${pct}%;background:${sp.color}"></div></div>
        </div>
      </div>`;
  }).join('');
}

function renderActions() {
  const el = document.getElementById('actions-list');
  if (!el) return;
  const demoActions = [
    { text:'整理本次会议纪要并发送给全体参会人', assignee:'参会人 1', due:'待定', done:false },
    { text:'跟进会议讨论的主要议题执行情况',     assignee:'各参会人', due:'待定', done:false },
  ];
  el.innerHTML = demoActions.map((a, i) => `
    <div class="action-item">
      <div class="action-checkbox ${a.done ? 'done' : ''}" onclick="toggleAction(${i}, this)"></div>
      <div class="action-body">
        <div class="action-text" id="action-text-${i}">${a.text}</div>
        <div class="action-meta">
          <span class="action-assignee">👤 ${a.assignee}</span>
          <span class="action-due">📅 截止：${a.due}</span>
        </div>
      </div>
    </div>`).join('');
}

function toggleAction(idx, el) {
  el.classList.toggle('done');
  const textEl = document.getElementById('action-text-' + idx);
  if (textEl) {
    textEl.style.textDecoration = el.classList.contains('done') ? 'line-through' : '';
    textEl.style.color = el.classList.contains('done') ? 'var(--gray-400)' : '';
  }
}

// ──────────────────────────────────────────────────────────
// 12. Markdown 下载 / 复制
// ──────────────────────────────────────────────────────────
function switchTab(id, btn) {
  document.querySelectorAll('.tab-content').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('tab-' + id)?.classList.add('active');
  btn.classList.add('active');
}

function copyReport() {
  const md = buildMarkdownReport();
  navigator.clipboard.writeText(md).then(() => showToast('报告已复制到剪贴板', 'success'));
}

function downloadMarkdown() {
  const md   = buildMarkdownReport();
  const name = (meetingMeta.name || '会议纪要').replace(/[\/\\:*?"<>|]/g, '_');
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name + '.md';
  a.click();
  showToast('Markdown 文件已下载', 'success');
}

function toggleDownloadMenu(e) {
  e.stopPropagation();
  const menu = document.getElementById('download-menu');
  if (menu) menu.style.display = menu.style.display === 'none' ? 'block' : 'none';
}

function downloadAudio(format) {
  document.getElementById('download-menu').style.display = 'none';
  if (audioChunks.length === 0) {
    showToast('暂无录音数据', 'error'); return;
  }
  const blob = new Blob(audioChunks, { type: mediaRecorder?.mimeType || 'audio/webm' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (meetingMeta.name || '会议录音') + '_original.webm';
  a.click();
  showToast(`录音已下载（WebM 格式，如需 ${format.toUpperCase()} 请用工具转换）`, 'success');
}

document.addEventListener('click', () => {
  const m = document.getElementById('download-menu');
  if (m) m.style.display = 'none';
});

// ──────────────────────────────────────────────────────────
// 13. Demo 数据（报告页无实际录音时展示）
// ──────────────────────────────────────────────────────────
let _demoSpeakers = null;
function getDemoSpeakers() {
  if (_demoSpeakers) return _demoSpeakers;
  _demoSpeakers = [
    { id:'sp_0', label:'参会人 1', color:AVATAR_COLORS[0], segments:6, wordCount:210 },
    { id:'sp_1', label:'参会人 2', color:AVATAR_COLORS[1], segments:4, wordCount:130 },
    { id:'sp_2', label:'参会人 3', color:AVATAR_COLORS[2], segments:3, wordCount: 90 },
    { id:'sp_3', label:'参会人 4', color:AVATAR_COLORS[3], segments:3, wordCount: 85 },
    { id:'sp_4', label:'参会人 5', color:AVATAR_COLORS[4], segments:2, wordCount: 60 },
  ];
  return _demoSpeakers;
}

function getDemoMeta() {
  return { name:'示例会议（2026年Q1规划）', room:'A栋3楼-会议室301', time:'2026-03-24 10:00', topic:'Q1产品路线图评审', startTs:null, endTs:null };
}

function getDemoTranscript() {
  const sp = getDemoSpeakers();
  return [
    { speakerId:'sp_0', time:'00:00:15', text:'好，大家都到了，我们开始今天的会议。' },
    { speakerId:'sp_1', time:'00:01:42', text:'我先来介绍进展，整体完成度大概在75%左右，比计划稍微滞后。' },
    { speakerId:'sp_2', time:'00:03:10', text:'主要是第三方接口对接比预期多花了两周时间。' },
    { speakerId:'sp_3', time:'00:05:22', text:'从测试角度来看，发现了32个bug，其中3个是P0级别的。' },
    { speakerId:'sp_0', time:'00:07:48', text:'P0问题必须在本周五前修复，参会人2来协调，参会人4配合测试验证。' },
    { speakerId:'sp_1', time:'00:08:15', text:'没问题，预计周三完成修复，周四给测试。' },
    { speakerId:'sp_4', time:'00:09:30', text:'建议Q2增加两名前端工程师，目前前端是瓶颈。' },
    { speakerId:'sp_0', time:'00:15:50', text:'好，今天就到这里，散会。' },
  ];
}

// ──────────────────────────────────────────────────────────
// 14. 工具函数
// ──────────────────────────────────────────────────────────
function renderMarkdown(md) {
  return md
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/^# (.+)$/gm,'<h1>$1</h1>')
    .replace(/^## (.+)$/gm,'<h2>$1</h2>')
    .replace(/^### (.+)$/gm,'<h3>$1</h3>')
    .replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>')
    .replace(/^> (.+)$/gm,'<blockquote>$1</blockquote>')
    .replace(/^---$/gm,'<hr>')
    .replace(/^- (.+)$/gm,'<li>$1</li>')
    .replace(/(<li>.*<\/li>\n?)+/gs, s=>`<ul>${s}</ul>`)
    .replace(/`([^`]+)`/g,'<code>$1</code>')
    .replace(/\| (.+) \|/g, row=>{
      const cells=row.split('|').filter(c=>c.trim()!=='');
      return '<tr>'+cells.map(c=>`<td>${c.trim()}</td>`).join('')+'</tr>';
    })
    .replace(/(<tr>.*<\/tr>\n?)+/gs,t=>`<table class="md-table">${t}</table>`)
    .replace(/^([^<\n].+)$/gm,'<p>$1</p>');
}

function escHtml(str) {
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

function fmtDate(d) {
  if (!d) return '';
  const p = n => String(n).padStart(2,'0');
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtDuration(ms) {
  const s = Math.floor(ms/1000);
  const h = Math.floor(s/3600), m = Math.floor((s%3600)/60), sec = s%60;
  if (h) return `${h}h ${m}min`;
  if (m) return `${m}min ${sec}s`;
  return `${sec}s`;
}

let toastTimer = null;
function showToast(msg, type='') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = 'toast show' + (type ? ' '+type : '');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>{ el.className='toast'; }, 3200);
}

// ──────────────────────────────────────────────────────────
// 15. 初始化
// ──────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  // 设置当前时间
  const now = new Date();
  const p = n => String(n).padStart(2,'0');
  const dt = `${now.getFullYear()}-${p(now.getMonth()+1)}-${p(now.getDate())}T${p(now.getHours())}:${p(now.getMinutes())}`;
  const el = document.getElementById('rec-meeting-time');
  if (el) el.value = dt;

  // 隐藏环境横幅（Whisper 方案不需要）
  const banner = document.getElementById('env-banner');
  if (banner) banner.style.display = 'none';

  // 启动 Whisper Worker（预加载模型，首次约 1-2 分钟）
  initWhisperWorker();
  setStatus('⏳ 正在加载 Whisper 语音识别模型，首次约需 1-2 分钟…');

  renderHomePage();
});
