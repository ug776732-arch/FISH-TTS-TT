import { BrowserAudioStore, synthesizeBrowser } from './browser-audio.mjs';
import { DEFAULTS, extract, resolveVoice, normalizeSpeakerName, parseSpeakerAndForm, findVoiceKey, pickAutoVoice, selectLanguage, upgradeWorldbook, blocks, dialogueRecords, segmentFromBlock, isBlocked, buildCharacterFormWorldbookEntry } from './core.mjs';
import { SpeechQueue } from './player.mjs';
import { SynthesisQueue } from './synthesis.mjs';
import { installInline } from './inline.mjs';
import { installPromptRegex } from './prompt-regex.mjs';
import { defaultVoicePreview, voicePreview, voicePreviewText } from './preview.mjs';

const ctx = () => SillyTavern.getContext();
const KEY = 'fish_dialogue_v1';
const settings = ctx().extensionSettings[KEY] = { ...structuredClone(DEFAULTS), ...ctx().extensionSettings[KEY] };
if (settings.schemaVersion !== 110) {
    settings.fallback = false;
    settings.schemaVersion = 110;
    ctx().saveSettingsDebounced();
}
settings.voicePresets ||= {};
settings.currentVoicePreset ||= '';
settings.voiceLibrary ||= [];
for (const e of settings.voiceLibrary) { if (e && typeof e === 'object') { e.sub ||= ''; e.desc ||= ''; e.personality ||= ''; } }
settings.voicePreviewMode ||= 'greeting';
settings.llm = { url: '', key: '', model: '', temperature: 0.7, timeoutSec: 60, stream: false, excludeParams: '', systemPrefix: '', ...(settings.llm && typeof settings.llm === 'object' ? settings.llm : {}) };
settings.aiPersonality = (settings.aiPersonality && typeof settings.aiPersonality === 'object') ? settings.aiPersonality : {};
settings.voicePreviewTexts = { ...DEFAULTS.voicePreviewTexts, ...(settings.voicePreviewTexts || {}) };
settings.browserLibraryId ||= crypto.randomUUID();
ctx().saveSettingsDebounced();
const browserStore = new BrowserAudioStore(settings.browserLibraryId);
let apiKey = settings.savedApiKey || ''; // Saved only on explicit user action.
const audio = new Audio(); audio.preload = 'auto';
const logs = [], seen = new Map();
const voiceWarned = new Map();
let worldModule;
let inline, libraryEntries = [];
const voicePickers = new Set();
let librarySyncTimer = 0;
const autoVoiceMissed = new Set();
let autoVoiceEmptyLogged = false;
let autoBindTimer = 0;
const fishFab = document.createElement('button');
fishFab.id = 'fish-dialogue-fab';
fishFab.type = 'button';
fishFab.title = 'Fish 对话音声';
fishFab.setAttribute('aria-label', '打开 Fish 对话音声面板');
fishFab.innerHTML = `<svg viewBox="0 0 64 64" width="28" height="28" aria-hidden="true"><path fill="currentColor" d="M6 33c7-11 18-17 30-17 8 0 13 3 17 8l9-8c1 6-1 12-6 16 2 8-2 15-9 19-6 4-14 5-22 3-8-1-15-5-18-10 6 2 11 1 15-2-7-2-13-5-16-9z"/><circle cx="41" cy="26" r="3.2" fill="#ffffff" opacity=".9"/></svg>`;
const fishDock = document.createElement('aside');
fishDock.id = 'fish-dialogue';
fishDock.className = 'fa-dock';
fishDock.setAttribute('aria-hidden', 'true');
fishDock.innerHTML = `
<div class="fa-dock-head">
  <div class="fa-dock-title">
    <span class="fa-dock-logo"><svg viewBox="0 0 64 64" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M6 33c7-11 18-17 30-17 8 0 13 3 17 8l9-8c1 6-1 12-6 16 2 8-2 15-9 19-6 4-14 5-22 3-8-1-15-5-18-10 6 2 11 1 15-2-7-2-13-5-16-9z"/><circle cx="41" cy="26" r="3.2" fill="#ffffff" opacity=".9"/></svg></span>
    <div><b>Fish 对话音声</b><small id="fa-status">就绪</small></div>
  </div>
  <div class="fa-dock-actions">
    <span class="fa-dock-version">v2.0.2</span>
    <button class="fa-icon-btn" id="fa-dock-close" type="button" title="收起" aria-label="收起面板">✕</button>
  </div>
</div>
<nav class="fa-tabs" role="tablist">
  <button class="fa-tab active" data-fa-tab="play" type="button">合成</button>
  <button class="fa-tab" data-fa-tab="voices" type="button">音色库</button>
  <button class="fa-tab" data-fa-tab="presets" type="button">预设</button>
  <button class="fa-tab" data-fa-tab="settings" type="button">连接</button>
  <button class="fa-tab" data-fa-tab="more" type="button">更多</button>
</nav>
<div class="fa-dock-body">

<section class="fa-pane active" data-fa-pane="play">
  <div class="fa-card">
    <label class="checkbox_label"><input id="fa-auto" type="checkbox"> 新回复自动配音</label>
    <small class="fa-muted">按顺序生成对白并保存到本地，不自动播放。</small>
    <div class="fa-row fa-row-tight">
      <button id="fa-latest" type="button">生成最新回复语音</button>
      <input id="fa-message" type="number" min="0" placeholder="聊天序号（留空=最新）" class="text_pole fa-inline-input">
    </div>
    <div class="fa-progress-wrap">
      <div id="fa-progress-summary" role="status">尚无合成任务</div>
      <progress id="fa-progress-bar" max="1" value="0"></progress>
      <div class="fa-row"><button id="fa-cancel-generation" type="button">取消合成队列</button></div>
      <div id="fa-progress-list"></div>
    </div>
  </div>
  <div class="fa-card">
    <h3>快速设置</h3>
    <label>默认音色 ID
      <div class="fa-row fa-row-tight">
        <input id="fa-default" class="text_pole" style="flex:1">
        <button id="fa-preview-default" type="button">试听</button>
      </div>
    </label>
    <label>音色库搜索
      <input id="fa-voice-search" class="text_pole" placeholder="按名称 / 小类 / 描述筛选">
    </label>
    <div id="fa-quick-voices" class="fa-quick-voices"></div>
  </div>
</section>

<section class="fa-pane" data-fa-pane="voices">
  <div class="fa-card">
    <h3>快速保存音色</h3>
    <small class="fa-muted">粘贴音色 ID 或 fish.audio 分享链接，自动查询名称与描述并加入音色库。</small>
    <div class="fa-row fa-row-tight">
      <input id="fa-voice-id-quick" class="text_pole" style="flex:1" placeholder="音色 ID / 分享链接">
      <button id="fa-voice-id-save" type="button">保存</button>
    </div>
    <div class="fa-row fa-row-tight">
      <button id="fa-library-add" type="button">＋ 手动添加</button>
      <button id="fa-library-export" type="button">导出</button>
      <button id="fa-library-import" type="button">导入</button>
      <input id="fa-library-import-file" type="file" accept="application/json,.json" hidden>
    </div>
    <details class="fa-details"><summary>批量粘贴（主类标题行可选，如 中文 / 日语 / 英语）</summary>
      <textarea id="fa-library-batch" class="text_pole" rows="4" placeholder="中文&#10;61a1b3eee6cb41c78a0b1bb9c4500ce4 名字"></textarea>
      <button id="fa-library-batch-apply" type="button">解析并加入</button>
    </details>
    <div id="fa-library-rows" class="fa-lib-list"></div>
  </div>
  <div class="fa-card">
    <h3>试听设置</h3>
    <label>试听模式
      <select id="fa-voice-preview-mode"><option value="greeting">主类语言问候</option><option value="onomatopoeia">拟声词</option></select>
    </label>
    <details class="fa-details"><summary>试听文字</summary>
      <label>中文 <input id="fa-preview-text-zh" class="text_pole"></label>
      <label>日语 <input id="fa-preview-text-ja" class="text_pole"></label>
      <label>英语 <input id="fa-preview-text-en" class="text_pole"></label>
      <label>拟声词 <input id="fa-preview-text-ono" class="text_pole"></label>
    </details>
  </div>
</section>

<section class="fa-pane" data-fa-pane="presets">
  <div class="fa-card">
    <h3>音声预设</h3>
    <label>预设名称 <input id="fa-preset-name" class="text_pole" placeholder="例如：日常角色包"></label>
    <label>选择预设 <select id="fa-preset-select"><option value="">选择预设…</option></select></label>
    <div class="fa-row fa-row-tight">
      <button id="fa-preset-apply" type="button">应用</button>
      <button id="fa-preset-save" type="button">保存为预设</button>
      <button id="fa-preset-rename" type="button">重命名</button>
      <button id="fa-preset-delete" type="button">删除</button>
    </div>
    <div class="fa-row fa-row-tight">
      <button id="fa-preset-export" type="button">导出预设</button>
      <button id="fa-preset-import" type="button">导入预设</button>
      <input id="fa-preset-import-file" type="file" accept="application/json,.json" hidden>
    </div>
    <small class="fa-muted">预设只含默认音色与角色绑定；连接、语言与屏蔽名单不随预设变化。</small>
  </div>
  <div class="fa-card">
    <h3>角色音色</h3>
    <label class="checkbox_label"><input id="fa-auto-voice" type="checkbox"> 自动为未绑定角色匹配音色</label>
    <label class="checkbox_label"><input id="fa-block-enabled" type="checkbox"> 启用角色屏蔽</label>
    <label>屏蔽角色（每行一个）<textarea id="fa-block-names" class="text_pole" rows="2"></textarea></label>
    <div class="fa-row fa-row-tight">
      <button id="fa-ai-assign" type="button" class="primary">AI 分析人物并分配音色</button>
      <button id="fa-ai-label" type="button">AI 补全音色标签</button>
      <button id="fa-ai-analyze-all" type="button">AI 分析全部角色</button>
    </div>
    <label class="checkbox_label"><input id="fa-ai-auto" type="checkbox"> 自动分析新对话中的未绑定角色（调用内置 LLM）</label>
    <small class="fa-muted">AI 会读取角色卡（年龄/性别/性格/人设）与角色绑定的世界书，分析人物性格后从音色库挑选最合适的音色，并把分析结果写进角色档案。</small>
    <div id="fa-ai-result" class="fa-muted"></div>
    <div id="fa-voices"></div>
    <div class="fa-row fa-row-tight">
      <button id="fa-add" type="button">＋ 添加角色</button>
      <button id="fa-save-voices" type="button">保存绑定</button>
      <button id="fa-reload-voices" type="button">重新加载</button>
    </div>
  </div>
</section>

<section class="fa-pane" data-fa-pane="settings">
  <div class="fa-card">
    <h3>连接设置</h3>
    <label>Base URL <input id="fa-base" class="text_pole" placeholder="http://127.0.0.1:8765"></label>
    <label>API Key <input id="fa-key" class="text_pole" type="password" autocomplete="off"></label>
    <button id="fa-key-save" type="button">保存 API KEY</button>
    <small class="fa-muted">保存到账户设置；留空保存可清除。</small>
    <label>语音引擎
      <div class="fa-row fa-row-tight">
        <select id="fa-model" class="text_pole" style="flex:1"></select>
        <button id="fa-model-refresh" type="button">刷新</button>
      </div>
      <small class="fa-muted" id="fa-model-hint">模型列表来自服务端 /v1/models</small>
    </label>
    <label class="checkbox_label"><input id="fa-direct-fetch" type="checkbox"> 前端直连 / 本地代理</label>
    <small class="fa-muted">原生酒馆依赖 enableCorsProxy；本地 fish2api 或 TauriTavern 请勾选直连。</small>
  </div>
  <div class="fa-card">
    <h3>内置 LLM（自动分配音色）</h3>
    <label>API 地址 <input id="fa-llm-url" class="text_pole" placeholder="https://api.openai.com/v1 或完整 /chat/completions"></label>
    <label>API Key <input id="fa-llm-key" class="text_pole" type="password" autocomplete="off"></label>
    <label>模型
      <div class="fa-row fa-row-tight">
        <select id="fa-llm-model" class="text_pole" style="flex:1"></select>
        <button id="fa-llm-model-refresh" type="button">刷新模型</button>
      </div>
      <small class="fa-muted" id="fa-llm-model-hint">模型列表自动从该地址的 /v1/models 获取（不消耗生成额度）</small>
    </label>
    <div class="fa-row fa-row-tight">
      <button id="fa-llm-save" type="button">保存 LLM 配置</button>
      <button id="fa-llm-test" type="button">测试连接</button>
    </div>
    <small class="fa-muted">独立于酒馆主模型：插件通过酒馆后端代理请求这个 OpenAI 兼容地址，Key 只存在插件设置里。</small>
    <details class="fa-details"><summary>高级选项</summary>
      <label>温度 <input id="fa-llm-temp" type="number" min="0" max="2" step="0.1" value="0.7" class="text_pole"></label>
      <label>超时（秒）<input id="fa-llm-timeout" type="number" min="5" max="300" step="5" value="60" class="text_pole"></label>
      <label class="checkbox_label"><input id="fa-llm-stream" type="checkbox"> 流式请求（SSE）</label>
      <label>剔除参数（逗号分隔，如 response_format,stream）<input id="fa-llm-exclude" class="text_pole"></label>
      <label>系统提示词前缀（可选）<input id="fa-llm-sysprefix" class="text_pole" placeholder="留空即可"></label>
    </details>
    <div id="fa-llm-status" class="fa-muted"></div>
  </div>
  <div class="fa-card">
    <h3>世界书</h3>
    <label>专用世界书名称 <input id="fa-book" class="text_pole"></label>
    <label>输出语言
      <select id="fa-language">
        <option value="orig">原文（关闭配音世界书）</option>
        <option value="zh">中文</option>
        <option value="en">英语</option>
        <option value="ja">日语</option>
      </select>
    </label>
    <div class="fa-row fa-row-tight">
      <button id="fa-apply-language" type="button">应用语言</button>
      <button id="fa-install-book" type="button">安装 / 挂载</button>
      <button id="fa-upgrade-book" type="button">升级世界书</button>
      <button id="fa-add-regex" type="button">添加正则</button>
    </div>
    <label class="checkbox_label"><input id="fa-fallback" type="checkbox"> 无标记时兼容普通双引号</label>
  </div>
</section>

<section class="fa-pane" data-fa-pane="more">
  <div class="fa-card">
    <h3>已保存语音</h3>
    <label>最大保留数量（1–10000）<input id="fa-limit" type="number" min="1" max="10000" value="200" class="text_pole"></label>
    <div class="fa-row fa-row-tight">
      <button id="fa-limit-save" type="button">保存数量并清理</button>
      <button id="fa-library-refresh" type="button">刷新列表</button>
    </div>
    <small class="fa-muted" id="fa-library-path">保存在当前浏览器中；清除网站数据会删除音频。</small>
    <div id="fa-library-list"></div>
  </div>
  <div class="fa-card">
    <h3>日志</h3>
    <div class="fa-row fa-row-tight">
      <button id="fa-log-export" type="button">导出日志</button>
      <button id="fa-log-clear" type="button">清空日志</button>
    </div>
    <pre id="fa-logs"></pre>
  </div>
</section>

</div>
<footer class="fa-dock-foot"><span id="fa-dock-foot-note">Fish 对话音声 · 本地保存音频</span></footer>
`;
document.body.append(fishFab, fishDock);
for (const button of fishDock.querySelectorAll('button')) button.classList.add('menu_button');
const faRoot = document.getElementById('fish-dialogue');
function fishSetOpen(open) {
    fishDock.classList.toggle('open', open);
    fishDock.setAttribute('aria-hidden', open ? 'false' : 'true');
    fishFab.classList.toggle('hidden-fab', open);
    if (open) fishDock.querySelector('.fa-dock-body').scrollTop = fishDock.querySelector('.fa-dock-body').scrollTop;
}
// ---- 可拖动：悬浮球与面板，位置存 localStorage ----
const FA_POS_KEY = 'fish_dialogue_ui_pos_v1';
function faLoadPos() { try { return JSON.parse(localStorage.getItem(FA_POS_KEY) || '{}'); } catch (e) { return {}; } }
function faSavePos(pos) { try { localStorage.setItem(FA_POS_KEY, JSON.stringify(pos)); } catch (e) {} }
function faClamp(x, y, w, h) {
    const maxX = Math.max(0, window.innerWidth - w), maxY = Math.max(0, window.innerHeight - h);
    return [Math.min(Math.max(0, x), maxX), Math.min(Math.max(0, y), maxY)];
}
function faMakeDraggable(el, handle, onMove) {
    let drag = null;
    const stop = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop); window.removeEventListener('pointercancel', stop); };
    const move = e => {
        if (!drag) return;
        drag.moved = true;
        const r = el.getBoundingClientRect();
        const [x, y] = faClamp(e.clientX - drag.dx, e.clientY - drag.dy, r.width, r.height);
        el.style.left = x + 'px'; el.style.top = y + 'px'; el.style.right = 'auto'; el.style.bottom = 'auto';
    };
    const up = e => {
        if (!drag) return;
        const moved = drag.moved; drag = null; stop();
        if (moved) { onMove?.(parseFloat(el.style.left) || 0, parseFloat(el.style.top) || 0); el.dataset.justDragged = '1'; setTimeout(() => delete el.dataset.justDragged, 50); }
    };
    handle.addEventListener('pointerdown', e => {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        if (handle !== el && e.target.closest('button, input, select, textarea, a')) return;
        const r = el.getBoundingClientRect();
        drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, moved: false };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        e.preventDefault();
    });
    handle.addEventListener('click', e => { if (el.dataset.justDragged) { e.stopPropagation(); e.preventDefault(); } }, true);
}
function faApplySavedPositions() {
    const pos = faLoadPos();
    if (pos.fab) {
        const [x, y] = faClamp(pos.fab[0], pos.fab[1], fishFab.offsetWidth || 44, fishFab.offsetHeight || 44);
        fishFab.style.left = x + 'px'; fishFab.style.top = y + 'px'; fishFab.style.right = 'auto'; fishFab.style.bottom = 'auto';
    }
    if (pos.dock) {
        const r = fishDock.getBoundingClientRect();
        const [x, y] = faClamp(pos.dock[0], pos.dock[1], r.width || 360, r.height || 520);
        fishDock.style.left = x + 'px'; fishDock.style.top = y + 'px'; fishDock.style.right = 'auto'; fishDock.style.bottom = 'auto';
    }
}
faMakeDraggable(fishFab, fishFab, (x, y) => { const p = faLoadPos(); p.fab = [x, y]; faSavePos(p); });
faMakeDraggable(fishDock, fishDock.querySelector('.fa-dock-head'), (x, y) => { const p = faLoadPos(); p.dock = [x, y]; faSavePos(p); });
fishFab.addEventListener('click', (e) => {
    if (fishFab.dataset.justDragged) return;
    fishSetOpen(!fishDock.classList.contains('open'));
});
fishDock.querySelector('#fa-dock-close').addEventListener('click', () => fishSetOpen(false));
window.addEventListener('resize', () => faApplySavedPositions());
faApplySavedPositions();
fishDock.querySelectorAll('.fa-tab').forEach(tab => tab.addEventListener('click', () => {
    fishDock.querySelectorAll('.fa-tab').forEach(t => t.classList.toggle('active', t === tab));
    fishDock.querySelectorAll('.fa-pane').forEach(p => p.classList.toggle('active', p.dataset.faPane === tab.dataset.faTab));
    fishDock.querySelector('.fa-dock-body').scrollTop = 0;
}));

const $ = id => id === 'audio' ? audio : faRoot.querySelector('#fa-' + id);
function save() { ctx().saveSettingsDebounced(); }
function log(level, text) {
    let safe = String(text);
    for (const key of [apiKey, settings.savedApiKey, settings.llm?.key]) if (key) safe = safe.replaceAll(key, '[REDACTED]');
    safe = safe.replace(/sk-fish-[A-Za-z0-9_-]+/g,'[REDACTED]');
    logs.push(`${new Date().toISOString()} ${level} ${safe}`);
    if (logs.length > 300) logs.shift();
    $('logs').textContent = logs.join('\n');
    if (level === 'ERROR' || level === 'WARN') $('status').textContent = safe;
    if (level === 'ERROR') showError(safe);
}
let lastError = '', lastErrorAt = 0;
let faToastEl = null, faToastTimer = 0;
function showToast(message, kind = 'info') {
    if (!faToastEl) {
        faToastEl = document.createElement('div');
        faToastEl.className = 'fa-toast';
        document.body.append(faToastEl);
    }
    faToastEl.textContent = String(message || '');
    faToastEl.dataset.kind = kind;
    faToastEl.classList.add('show');
    clearTimeout(faToastTimer);
    faToastTimer = setTimeout(() => faToastEl.classList.remove('show'), kind === 'error' ? 6000 : 3500);
}
function showError(message) {
    if (message === lastError && Date.now() - lastErrorAt < 4000) return;
    lastError = message; lastErrorAt = Date.now();
    showToast('Fish 对话音声：' + message, 'error');
    if (typeof fishDock !== 'undefined' && fishDock && !fishDock.classList.contains('open')) fishFab.classList.add('has-error');
    setTimeout(() => fishFab && fishFab.classList.remove('has-error'), 8000);
}
function askConfirm(message) {
    // 非阻塞：不再弹模态对话框，改为轻提示并默认继续。
    showToast(message, 'info');
    return Promise.resolve(true);
}function click(id, fn) {
    $(id).addEventListener('click', async () => {
        $(id).disabled = true;
        try { await fn(); } catch (e) { log('ERROR', e.message); }
        finally { $(id).disabled = false; }
    });
}
async function api(action,input={},signal,update) {
    if(action==='tts')return synthesizeBrowser(input,apiKey,browserStore,signal,update);
    if(action==='library')return browserStore.list();
    if(action==='library/limit')return browserStore.setLimit(input.maxFiles);
    if(action==='audio'){
        const blob=await browserStore.read(input.id);
        if(!blob)throw Error('音频已清理；请点击对应对白重新生成');
        return blob;
    }
    throw Error('不支持的本地操作');
}
const generator = new SynthesisQueue({synthesize:synthesizeRaw, changed:renderProgress});
function renderProgress() {
    const tasks = generator.tasks;
    for(const task of tasks) if(task.status==='failed' && !task.errorReported){task.errorReported=true;log('ERROR',task.error);}
    const counts = {ready:0,failed:0,canceled:0};
    for(const t of tasks) if(t.status in counts) counts[t.status]++;
    $('progress-summary').textContent = tasks.length ? '已就绪 '+counts.ready+' / '+tasks.length+' · 失败 '+counts.failed+' · 取消 '+counts.canceled+(generator.memoryPaused?' · 缓冲已满，播放后继续合成':'') : '尚无合成任务';
    $('progress-bar').max=Math.max(1,tasks.length); $('progress-bar').value=counts.ready+counts.failed+counts.canceled;
    const rows=tasks.slice(-100).map(t=>{
        const row=document.createElement('div');row.className='fa-job';
        const title=document.createElement('span');title.textContent=(t.item.speaker||'默认')+' · 第 '+((t.item.block||0)+1)+' 段';
        const state=document.createElement('small');
        const labels={queued:'等待请求',requesting:'等待 API 响应',receiving:'接收音频',saving:'保存音频',ready:t.cacheSource==='disk'?'本地命中':'音频就绪',failed:'失败',canceled:'已取消'};
        const elapsed=t.startedAt?Math.max(0,Math.round(((t.finishedAt||Date.now())-t.startedAt)/1000)):0;
        const bytes=t.receivedBytes ? ' · '+(t.receivedBytes/1024).toFixed(1)+' KB'+(t.totalBytes?' / '+(t.totalBytes/1024).toFixed(1)+' KB':'（总大小未知）'):'';
        state.textContent=labels[t.status]+' · '+elapsed+' 秒'+bytes+(t.error?' · '+t.error:'');
        row.append(title,state);return row;
    });
    $('progress-list').replaceChildren(...rows);inline?.schedule();
}
function stopAll() { generator.cancel(); queue.stop(); }
click('cancel-generation',()=>generator.cancel());
const progressTimer=setInterval(()=>{if(generator.running)renderProgress();},1000);
const queue = new SpeechQueue({
    audio: $('audio'), log,
    changed(q) {
        $('status').textContent = q.error || (q.running ? `角色：${q.current?.speaker || '默认'} · 剩余 ${q.items.length} 句${q.paused ? ' · 已暂停' : ''}` : '就绪 / 队列结束');
        $('preview-default').textContent=q.running && q.current?.preview && q.current.previewContext === 'default'?'停止试听':'试听默认音色';
        inline?.schedule();
    },
    async synthesize(item, signal) {
        if (isBlocked(item.speaker, settings)) throw new Error('该角色已屏蔽');
        if (item.libraryId) return api('audio', {id:item.libraryId}, signal);
        item.task ||= generator.submit(item);
        return generator.take(item.task, signal);
    },
});
click('preview-default',()=>{
    if(queue.running && queue.current?.preview && queue.current.previewContext === 'default'){queue.stop();return;}
    const item=defaultVoicePreview(settings);queue.stop();queue.enqueue([item]);
});
async function synthesizeRaw(item, signal, update) {
        if (isBlocked(item.speaker, settings)) throw new Error('该角色已屏蔽，不会向 API 发送对白');
        
        // Message identities are persisted only when audio is requested, not during rendering.
        if (item.messageRef) {
            const c = ctx();
            if (!c.chat.includes(item.messageRef)) throw new Error('消息已切换，取消生成');
            const needsSave = !c.chatMetadata.fish_dialogue_chat_id || !item.messageRef.extra?.fish_dialogue?.id;
            c.chatMetadata.fish_dialogue_chat_id ||= (globalThis.crypto?.randomUUID?.() || c.uuidv4());
            item.messageRef.extra ||= {};
            item.messageRef.extra.fish_dialogue ||= {};
            item.messageRef.extra.fish_dialogue.id ||= (globalThis.crypto?.randomUUID?.() || c.uuidv4());
            item.messageRef.extra.fish_dialogue.language ||= item.language;
            const revision = await digest(item.messageRef.mes);
            item.link = { chat: c.chatMetadata.fish_dialogue_chat_id, message: item.messageRef.extra.fish_dialogue.id, revision, block: item.block };
            if (needsSave) await c.saveChat();
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        }
        const payload = { text: item.text, speaker: item.speaker, language: item.language, voice: item.voice,
            model: item.model, baseUrl: item.baseUrl, directFetch: item.directFetch, link: item.link, persist: true, jobId: globalThis.crypto?.randomUUID?.() || ctx().uuidv4() };
        // Disk is authoritative for retention; local cache is not used to recreate a deleted file.
        const start = performance.now();
        log('INFO', `读取或合成：音色 ${item.voice || '(未设置)'} · ${item.model}，${Array.from(item.text).length} 字符`);
        const blob = await api('tts', payload, signal, update);
        update({cacheSource:payload.cacheSource});
        item.assetId = payload.assetId;
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        log('INFO', `${payload.cacheSource === 'disk' ? '本地音频命中' : '合成并保存完成'}：${Math.round(performance.now() - start)} ms，${blob.size} 字节`);
        return blob;
}

function source() {
    const chat = ctx().chat;
    const val = $('message').value;
    const id = val === '' ? chat.findLastIndex(m => !m.is_user && !m.is_system) : Number(val);
    const message = chat[id];
    if (!Number.isInteger(id) || !message || message.is_user || message.is_system) throw new Error('没有可播放的 AI 消息');
    return { id, message };
}
async function digest(text) {
    if (globalThis.crypto?.subtle) return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(x => x.toString(16).padStart(2, '0')).join('');
    // LAN HTTP can lack WebCrypto. This is only a revision hint; the server hashes exact speech and identity.
    let a = 2166136261, b = 5381;
    for (const ch of String(text)) { a = Math.imul(a ^ ch.codePointAt(0), 16777619); b = Math.imul(b, 33) ^ ch.codePointAt(0); }
    return `local-${(a >>> 0).toString(16)}-${(b >>> 0).toString(16)}-${text.length}`;
}
function parsed(text, speaker, language = settings.language) {
    const result = extract(text, { ...settings, language, speaker });
    result.warnings.forEach(w => log('WARN', w));
    log('INFO', `提取到 ${result.segments.length} 段 ${settings.language} 对话`);
    const allowed = result.segments.filter(s => !isBlocked(s.speaker, settings));
    if (allowed.length !== result.segments.length) log('INFO', `角色屏蔽：跳过 ${result.segments.length - allowed.length} 段，不发送 API`);
    return allowed;
}
function warnUnboundVoice(speaker) {
    const name = String(speaker || '').trim();
    if (!name) return;
    const key = normalizeSpeakerName(name);
    if (voiceWarned.has(key)) return;
    if (voiceWarned.size > 200) voiceWarned.clear();
    voiceWarned.set(key, true);
    log('WARN', `角色【${name}】未匹配到专属音色，将使用默认音色`);
}
function hasBoundVoice(speaker) {
    const name = String(speaker || '').trim();
    if (!name) return true;
    const matched = resolveVoice({ speaker: name, language: settings.language, text: '' }, settings).matched;
    return matched === 'exact' || matched === 'base' || matched === 'form';
}
function buildVoiceProfile(speaker) {
    const { baseSpeaker, form } = parseSpeakerAndForm(speaker);
    const name = baseSpeaker || String(speaker || '').trim();
    const characters = ctx().characters || [];
    const character = characters.find(x => x && normalizeSpeakerName(x.name) === normalizeSpeakerName(name));
    const parts = [];
    if (character) {
        for (const key of ['description', 'personality', 'scenario', 'creator_notes', 'system_prompt', 'post_history_instructions']) {
            const value = character[key];
            if (typeof value === 'string' && value.trim()) parts.push(value.trim());
        }
    }
    if (form) parts.push(form);
    return { name, form, text: parts.join(' ') };
}
function rowSetVoice(voices, key, voiceId) {
    const current = voices[key];
    if (typeof current === 'string') {
        if (current.trim()) return false;
        voices[key] = voiceId;
        return true;
    }
    const row = current && typeof current === 'object' ? { ...current, default: current.default || '' } : { default: '' };
    if (String(row.default || '').trim()) return false;
    row.default = voiceId;
    voices[key] = row;
    return true;
}
function fillAutoVoiceBinding(speaker, voiceId) {
    const voices = settings.voices || (settings.voices = {});
    const raw = String(speaker || '').trim();
    const { baseSpeaker, form } = parseSpeakerAndForm(raw);
    const key = baseSpeaker || raw;
    const exactKey = form ? findVoiceKey(raw, voices) : undefined;
    if (exactKey !== undefined) return rowSetVoice(voices, exactKey, voiceId);
    const baseKey = findVoiceKey(key, voices);
    if (baseKey !== undefined) return rowSetVoice(voices, baseKey, voiceId);
    voices[key] = voiceId;
    return true;
}
function applyAutoBindToUi(speaker, voiceId) {
    const { baseSpeaker } = parseSpeakerAndForm(speaker);
    const candidates = [...new Set([String(speaker || '').trim(), baseSpeaker])].filter(Boolean);
    for (const candidate of candidates) {
        const target = normalizeSpeakerName(candidate);
        for (const card of $('voices').children) {
            const first = card.querySelector('.fa-voice-header input');
            if (!first || normalizeSpeakerName(first.value.trim()) !== target) continue;
            const inputs = card.querySelectorAll('.fa-voice-header input');
            if (inputs[1]) inputs[1].value = voiceId;
            return;
        }
    }
    addVoice(baseSpeaker || String(speaker || '').trim(), voiceId);
}
function tryAutoBindVoice(speaker) {
    if (!settings.autoVoice) return false;
    const raw = String(speaker || '').trim();
    if (!raw) return false;
    const canonical = normalizeSpeakerName(raw);
    if (autoVoiceMissed.has(canonical)) return false;
    if (hasBoundVoice(raw)) return false;
    const library = (settings.voiceLibrary || []).filter(e => String(e?.id || '').trim());
    if (!library.length) {
        if (!autoVoiceEmptyLogged) {
            autoVoiceEmptyLogged = true;
            log('WARN', '自动音色已开启，但音色库为空，暂不补配。');
        }
        return false;
    }
    const language = settings.language === 'orig' ? 'zh' : settings.language;
    const profile = buildVoiceProfile(raw);
    const best = pickAutoVoice(profile, library, language, 6);
    if (!best) {
        autoVoiceMissed.add(canonical);
        log('WARN', `自动音色：角色【${raw}】未在音色库找到足够匹配，暂不绑定`);
        return false;
    }
    if (!fillAutoVoiceBinding(raw, best.entry.id)) return false;
    applyAutoBindToUi(raw, best.entry.id);
    autoVoiceMissed.delete(canonical);
    voiceWarned.delete(canonical);
    log('INFO', `自动音色：已为角色【${raw}】绑定【${formatLibraryLabel(best.entry)}】`);
    return true;
}
function autoBindSegments(segments) {
    let changed = false;
    for (const segment of segments || []) {
        if (segment?.speaker && tryAutoBindVoice(segment.speaker)) changed = true;
    }
    if (changed) syncVoices({ stop: false });
}
function chatSpeakers() {
    const names = new Set();
    for (const message of ctx().chat || []) {
        if (!message || message.is_system) continue;
        const records = dialogueRecords(message.mes || '', { ...settings, speaker: message.name || ctx().name2 });
        for (const record of records) {
            if (message.is_user && record.protocol === 'plain') continue;
            if (record.speaker) names.add(String(record.speaker).trim());
        }
    }
    return [...names].filter(Boolean);
}
function runAutoBind() {
    if (!settings.autoVoice) return;
    if (!(settings.voiceLibrary || []).some(e => String(e?.id || '').trim())) {
        if (!autoVoiceEmptyLogged) {
            autoVoiceEmptyLogged = true;
            log('WARN', '自动音色已开启，但音色库为空，暂不补配。');
        }
        return;
    }
    autoBindSegments(chatSpeakers().map(speaker => ({ speaker })));
}
function scheduleAutoBind(delay = 150) {
    if (!settings.autoVoice) return;
    clearTimeout(autoBindTimer);
    autoBindTimer = setTimeout(() => { autoBindTimer = 0; runAutoBind(); }, delay);
}
function enqueue(segments, replace = false, eager = false) {
    const allowed = segments.filter(s => !isBlocked(s.speaker, settings));
    autoBindSegments(allowed);
    const items = allowed.map(s => {
        const resolved = resolveVoice(s, settings);
        if (resolved.matched === 'default' || resolved.matched === 'none') warnUnboundVoice(s.speaker);
        return { ...s, voice: resolved.voice, model: settings.model, baseUrl: settings.baseUrl, directFetch: settings.directFetch };
    });
    if (items.some(x => !x.voice)) throw new Error('有角色未绑定音色，且没有默认音色；请先填写音色 ID');
    if (!items.length) return;
    if (queue.items.length + items.length > 100 && !replace) throw new Error('等待队列超过 100 句，请先播放或停止');
    if (replace) queue.stop();
    if (eager) for (const item of items) item.task = generator.submit(item);
    queue.enqueue(items);
}
function bind(id, name, checkbox = false) {
    $(id)[checkbox ? 'checked' : 'value'] = settings[name];
    $(id).addEventListener(checkbox ? 'change' : 'input', () => {
        const value = checkbox ? $(id).checked : $(id).value.trim();
        settings[name] = value; save();
        if (['baseUrl', 'directFetch', 'model', 'defaultVoice'].includes(name)) { stopAll(); if (name === 'defaultVoice') voiceWarned.clear(); }
        if (name === 'auto' && !value) stopAll();
        if (name === 'autoVoice') {
            if (value) { autoVoiceMissed.clear(); autoVoiceEmptyLogged = false; scheduleAutoBind(100); }
            else clearTimeout(autoBindTimer);
        }
        if (name === 'blockEnabled' || name === 'blockedNames' || name === 'fallback') { stopAll(); inline?.schedule(); }
    });
}
bind('auto', 'auto', true); bind('fallback', 'fallback', true);
bind('block-enabled', 'blockEnabled', true); bind('block-names', 'blockedNames');
bind('auto-voice', 'autoVoice', true);
if (typeof settings.model !== 'string' || !settings.model.trim()) { settings.model=DEFAULTS.model; save(); }
bind('direct-fetch', 'directFetch', true); bind('base', 'baseUrl'); bind('model', 'model'); bind('book', 'book'); bind('default', 'defaultVoice');
// ---- 模型下拉：从服务端 /v1/models 或本地 fish2api 获取可用模型 ----
const BUILTIN_MODELS = ['s2.1-pro-free', 's2.1-pro', 's2-pro', 's1', 'drama-3-preview', 'drama-3', 's3-pro'];
function setModelOptions(list, current) {
    const sel = $('model');
    const models = Array.from(new Set([...(list || []), ...BUILTIN_MODELS]));
    if (current && !models.includes(current)) models.unshift(current);
    sel.replaceChildren(...models.map(m => { const o = document.createElement('option'); o.value = m; o.textContent = m; return o; }));
    sel.value = current || DEFAULTS.model;
}
function modelListUrl() {
    const raw = (settings.baseUrl || 'https://api.fish.audio').trim().replace(/\/+$/, '');
    return raw.replace(/\/v1$/, '') + '/v1/models';
}
function modelListCandidates() {
    const list = [modelListUrl()];
    for (const u of ['http://127.0.0.1:8765/v1/models', 'http://localhost:8765/v1/models']) if (!list.includes(u)) list.push(u);
    return list;
}
async function refreshModelList(silent) {
    setModelOptions([], settings.model);
    const key = (apiKey || settings.savedApiKey || '').trim();
    const headers = key ? { Authorization: 'Bearer ' + key } : {};
    let lastErr = null;
    for (const url of modelListCandidates()) {
        try {
            const r = await fetch(url, { headers });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const data = await r.json();
            const list = (data.data || data.models || []).map(x => (typeof x === 'string' ? x : (x.id || x.model || ''))).filter(id => id && !/^fish-/.test(id));
            if (!list.length) throw new Error('没有可用模型');
            setModelOptions(list, settings.model);
            if (!silent) { log('INFO', `模型列表已刷新：${list.length} 个（来源 ${url}）`); $('model-hint').textContent = `模型列表已刷新：${list.length} 个（来源 ${url}）`; }
            return;
        } catch (e) { lastErr = e; }
    }
    if (!silent) { log('WARN', `获取模型列表失败（${lastErr?.message || lastErr}），保留默认列表`); $('model-hint').textContent = '获取模型列表失败，已保留默认列表（可手选内置模型）'; }
}
click('model-refresh', () => refreshModelList(false));
$('base').addEventListener('change', () => { refreshModelList(true); });
refreshModelList(true);
const VOICE_CATEGORY_KEYS = Object.freeze(['zh', 'ja', 'en']);
const VOICE_CATEGORY_LABELS = Object.freeze({ zh: '中文', ja: '日语', en: '英语' });
const VOICE_CATEGORY_BY_LABEL = Object.freeze({ 中文: 'zh', 日语: 'ja', 英语: 'en' });
function normalizeLibraryEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const id = String(entry.id || '').trim();
    const name = String(entry.name || '').trim();
    const category = VOICE_CATEGORY_KEYS.includes(entry.category) ? entry.category : 'zh';
    const sub = String(entry.sub || '').trim();
    const desc = String(entry.desc || '').trim();
    const personality = String(entry.personality || '').trim();
    return id && name ? { id, name, category, sub, desc, personality } : null;
}
function sortVoiceLibrary(list) {
    return [...list].sort((a, b) => (VOICE_CATEGORY_KEYS.indexOf(a.category) - VOICE_CATEGORY_KEYS.indexOf(b.category))
        || a.sub.localeCompare(b.sub, 'zh') || String(a.personality || '').localeCompare(String(b.personality || ''), 'zh') || a.name.localeCompare(b.name, 'zh') || a.id.localeCompare(b.id));
}
function formatLibraryLabel(entry) {
    return entry.sub ? `${entry.name}（${VOICE_CATEGORY_LABELS[entry.category]} / ${entry.sub}）` : `${entry.name}（${VOICE_CATEGORY_LABELS[entry.category]}）`;
}
function attachVoicePicker(input) {
    if (input.dataset.voicePicker === '1') return;
    const wrapper = document.createElement('div'); wrapper.className = 'fa-voice-picker';
    const arrow = document.createElement('span'); arrow.className = 'fa-voice-picker-arrow'; arrow.setAttribute('aria-hidden', 'true'); arrow.textContent = '▾';
    const menu = document.createElement('div'); menu.className = 'fa-voice-lib-menu'; menu.hidden = true;
    input.parentNode.insertBefore(wrapper, input); wrapper.append(input, arrow, menu);
    input.dataset.voicePicker = '1';
    const picker = { input, wrapper, menu, open: false };
    voicePickers.add(picker);
    function renderOptions() {
        menu.replaceChildren();
        const query = input.value.trim().toLocaleLowerCase();
        const grouped = new Map(VOICE_CATEGORY_KEYS.map(key => [key, []]));
        for (const entry of sortVoiceLibrary(settings.voiceLibrary || [])) {
            if (query && !(entry.id.toLocaleLowerCase().includes(query) || entry.name.toLocaleLowerCase().includes(query) || entry.sub.toLocaleLowerCase().includes(query) || (entry.desc || '').toLocaleLowerCase().includes(query))) continue;
            grouped.get(entry.category).push(entry);
        }
        let any = false;
        for (const key of VOICE_CATEGORY_KEYS) {
            const entries = grouped.get(key);
            if (!entries.length) continue;
            any = true;
            const group = document.createElement('div'); group.className = 'fa-voice-lib-group'; group.textContent = VOICE_CATEGORY_LABELS[key];
            menu.append(group);
            for (const entry of entries) {
                const option = document.createElement('div'); option.className = 'fa-voice-lib-option'; option.tabIndex = 0; option.title = entry.desc ? `${entry.id}（${entry.desc}）` : entry.id;
                const label = document.createElement('span'); label.textContent = formatLibraryLabel(entry);
                option.append(label);
                option.addEventListener('mousedown', e => e.preventDefault());
                option.addEventListener('click', () => {
                    input.value = entry.id;
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    picker.open = false; menu.hidden = true; input.blur();
                });
                option.addEventListener('keydown', e => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); option.click(); }
                });
                menu.append(option);
            }
        }
        if (!any) {
            const empty = document.createElement('div'); empty.className = 'fa-voice-lib-empty'; empty.textContent = '没有匹配的音色，可直接输入 ID';
            menu.append(empty);
        }
    }
    function show() {
        if (!(settings.voiceLibrary || []).length) { picker.open = false; menu.hidden = true; return; }
        renderOptions(); picker.open = true; menu.hidden = false;
    }
    function hide() { picker.open = false; menu.hidden = true; }
    input.addEventListener('focus', show);
    input.addEventListener('click', show);
    input.addEventListener('input', () => { if (picker.open) renderOptions(); });
    input.addEventListener('blur', () => setTimeout(() => { if (picker.open) hide(); }, 160));
    wrapper.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); hide(); input.blur(); }
        if (e.key === 'ArrowDown' && !menu.hidden) {
            e.preventDefault();
            const first = menu.querySelector('.fa-voice-lib-option');
            first?.focus();
        }
    });
    menu.addEventListener('keydown', e => {
        const options = [...menu.querySelectorAll('.fa-voice-lib-option')];
        if (!options.length) return;
        const current = options.indexOf(document.activeElement);
        let next = -1;
        if (e.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % options.length;
        else if (e.key === 'ArrowUp') next = current < 0 ? options.length - 1 : (current - 1 + options.length) % options.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = options.length - 1;
        if (next >= 0) { e.preventDefault(); options[next].focus(); }
    });
    picker.refresh = renderOptions;
}
function refreshVoicePickers() {
    for (const picker of [...voicePickers]) {
        if (!picker.wrapper.isConnected) { voicePickers.delete(picker); continue; }
        picker.refresh();
    }
}
function readLibraryRow(row) {
    const id = row.querySelector('.fa-lib-id')?.value.trim() || '';
    const name = row.querySelector('.fa-lib-name')?.value.trim() || '';
    const category = row.querySelector('.fa-lib-category')?.value || 'zh';
    const sub = row.querySelector('.fa-lib-sub')?.value.trim() || '';
    const desc = row.querySelector('.fa-lib-desc')?.value.trim() || '';
    const personality = row.querySelector('.fa-lib-personality')?.value.trim() || '';
    return id && name ? { id, name, category, sub, desc, personality } : null;
}
function addLibraryRow(entry = {}) {
    // 卡片式布局：每个音色一张卡，信息分块直排，不用横向滚动的细条
    const row = document.createElement('div'); row.className = 'fa-lib-row';
    const head = document.createElement('div'); head.className = 'fa-lib-head';

    const categorySelect = document.createElement('select'); categorySelect.className = 'fa-lib-category';
    categorySelect.title = '语言分类';
    for (const key of VOICE_CATEGORY_KEYS) {
        const option = document.createElement('option'); option.value = key; option.textContent = VOICE_CATEGORY_LABELS[key];
        categorySelect.append(option);
    }
    categorySelect.value = VOICE_CATEGORY_KEYS.includes(entry.category) ? entry.category : 'zh';
    const nameInput = document.createElement('input'); nameInput.className = 'text_pole fa-lib-name'; nameInput.placeholder = '名称（如：自用低沉）'; nameInput.value = entry.name || '';
    const subInput = document.createElement('input'); subInput.className = 'text_pole fa-lib-sub'; subInput.placeholder = '小类（如：低沉）'; subInput.value = entry.sub || '';
    const idInput = document.createElement('input'); idInput.className = 'text_pole fa-lib-id'; idInput.placeholder = '音色 ID（32 位）'; idInput.value = entry.id || '';
    const previewBtn = document.createElement('button'); previewBtn.className = 'menu_button'; previewBtn.textContent = '试听'; previewBtn.title = '试听这个音色';
    const defaultBtn = document.createElement('button'); defaultBtn.className = 'menu_button'; defaultBtn.textContent = '设为默认';
    const deleteBtn = document.createElement('button'); deleteBtn.className = 'menu_button'; deleteBtn.textContent = '删除'; deleteBtn.title = '从音色库删除此音色';
    head.append(categorySelect, nameInput, subInput, idInput, previewBtn, defaultBtn, deleteBtn);

    const body = document.createElement('div'); body.className = 'fa-lib-body';
    const descLabel = document.createElement('label'); descLabel.className = 'fa-lib-field';
    const descTitle = document.createElement('span'); descTitle.className = 'fa-lib-label'; descTitle.textContent = '音色介绍 / 描述';
    const descInput = document.createElement('textarea'); descInput.className = 'text_pole fa-lib-desc'; descInput.placeholder = '这个音色听起来怎么样（如：成熟稳重、嗓音低沉略带沙哑）'; descInput.value = entry.desc || ''; descInput.rows = 2;
    descLabel.append(descTitle, descInput);
    const persLabel = document.createElement('label'); persLabel.className = 'fa-lib-field';
    const persTitle = document.createElement('span'); persTitle.className = 'fa-lib-label'; persTitle.textContent = '性格设定（适合什么人物）';
    const personalityInput = document.createElement('textarea'); personalityInput.className = 'text_pole fa-lib-personality'; personalityInput.placeholder = '适合什么性格的人物（如：温柔体贴、外冷内热、适合御姐/沉稳大叔）'; personalityInput.title = '这个音色适合什么性格的人物，AI 分配音色时会参考'; personalityInput.value = entry.personality || ''; personalityInput.rows = 2;
    persLabel.append(persTitle, personalityInput);
    body.append(descLabel, persLabel);

    for (const el of [categorySelect, subInput, nameInput, descInput, personalityInput, idInput]) {
        el.addEventListener('input', scheduleLibrarySync);
        el.addEventListener('change', scheduleLibrarySync);
    }
    previewBtn.onclick = async () => {
        try {
            const itemEntry = readLibraryRow(row);
            if (!itemEntry) throw new Error('请先填写完整的音色 ID 和名称');
            queue.stop();
            queue.enqueue([voicePreview({
                voice: itemEntry.id, language: itemEntry.category,
                text: voicePreviewText(itemEntry.category, settings), previewContext: 'library',
            }, settings)]);
        } catch (e) { log('ERROR', e.message); }
    };
    defaultBtn.onclick = () => {
        const itemEntry = readLibraryRow(row);
        if (!itemEntry) throw new Error('请先填写完整的音色 ID 和名称');
        stopAll();
        settings.defaultVoice = itemEntry.id;
        voiceWarned.clear();
        save();
        $('default').value = itemEntry.id;
        refreshVoicePickers();
        log('INFO', `已把音色库【${formatLibraryLabel(itemEntry)}】设为默认音色`);
    };
    deleteBtn.onclick = () => { row.remove(); syncLibrary(); };
    row.append(head, body);
    $('library-rows').append(row);
    return row;
}
function syncLibrary() {
    const list = [];
    for (const row of $('library-rows').children) {
        const entry = readLibraryRow(row);
        if (entry) list.push(entry);
    }
    settings.voiceLibrary = sortVoiceLibrary(list);
    save();
    refreshVoicePickers();
    autoVoiceMissed.clear(); autoVoiceEmptyLogged = false; scheduleAutoBind(200);
}
function scheduleLibrarySync() {
    clearTimeout(librarySyncTimer);
    librarySyncTimer = setTimeout(() => { librarySyncTimer = 0; syncLibrary(); }, 350);
}
function renderLibrary() {
    clearTimeout(librarySyncTimer); librarySyncTimer = 0;
    $('library-rows').replaceChildren();
    for (const entry of sortVoiceLibrary(settings.voiceLibrary || [])) addLibraryRow(entry);
    refreshVoicePickers();
    try { renderQuickVoices(); } catch (e) {}
}
function parseVoiceLibraryText(text) {
    const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    let category = '', sub = '';
    const entries = [], invalid = [];
    for (const line of lines) {
        const heading = /^(中文|日语|英语)(?:\s*[\/／]\s*(.*))?$/.exec(line);
        if (heading) { category = VOICE_CATEGORY_BY_LABEL[heading[1]]; sub = (heading[2] || '').trim(); continue; }
        const match = /^(\S+)\s+(.+)$/.exec(line);
        const entry = category && match ? normalizeLibraryEntry({ id: match[1], name: match[2], category, sub }) : null;
        if (entry) entries.push(entry);
        else invalid.push(line);
    }
    return { entries, invalid };
}
function mergeVoiceLibrary(incoming) {
    const target = new Map((settings.voiceLibrary || []).map(entry => [entry.id, entry]));
    let added = 0, overwritten = 0;
    for (const entry of incoming) {
        if (target.has(entry.id)) overwritten++;
        else added++;
        target.set(entry.id, entry);
    }
    return { added, overwritten, list: [...target.values()] };
}
async function applyVoiceLibraryMerge(incoming, note = '') {
    if (!incoming.length) throw new Error('没有可加入的有效音色');
    const { added, overwritten, list } = mergeVoiceLibrary(incoming);
    const message = `音色库将新增 ${added} 条、覆盖 ${overwritten} 条${note}，是否继续？`;
    if (!await askConfirm(message)) return false;
    settings.voiceLibrary = sortVoiceLibrary(list);
    save(); renderLibrary();
    return true;
}
attachVoicePicker($('default'));
renderLibrary();
// ---- 音色 ID 快捷保存：输入 ID 或分享链接，写入音色库并可选设为默认 ----
function extractVoiceId(raw) {
    const s = String(raw || '').trim();
    const m = s.match(/fish\.audio\/(?:m|model)\/([0-9a-fA-F]{32})/);
    if (m) return m[1].toLowerCase();
    if (/^[0-9a-fA-F]{32}$/.test(s)) return s.toLowerCase();
    return '';
}
async function fetchVoiceInfo(id) {
    // 依次尝试：本地 fish2api 的 /api/voices/{id}、当前 Base URL 的 /api/voices/{id}、官方 /model/{id}
    const base = (settings.baseUrl || 'https://api.fish.audio').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
    const urls = [];
    for (const b of ['http://127.0.0.1:8765', base]) if (b && !urls.some(u => u.startsWith(b + '/'))) urls.push(b + '/api/voices/' + id, b + '/model/' + id);
    for (const url of urls) {
        try {
            const r = await fetch(url);
            if (!r.ok) continue;
            const data = await r.json();
            const title = String(data?.title || data?.name || data?.data?.title || '').trim();
            const desc = String(data?.description || data?.data?.description || '').trim();
            if (title) return { title, desc };
        } catch (e) { /* 尝试下一个来源 */ }
    }
    return null;
}
async function quickSaveVoiceId() {
    const input = $('voice-id-quick');
    const id = extractVoiceId(input.value);
    if (!id) { log('ERROR', '音色 ID 需要是 32 位十六进制，或 fish.audio 的分享链接'); return; }
    const existing = (settings.voiceLibrary || []).find(e => e.id === id);
    if (existing) {
        log('INFO', `音色 ID 已在库中：${existing.name}`);
        $('default').value = id; settings.defaultVoice = id; save(); voiceWarned.clear(); refreshVoicePickers();
        input.value = '';
        return;
    }
    input.disabled = true;
    $('voice-id-save').disabled = true;
    $('voice-id-quick').placeholder = '正在查询音色名称…';
    let info = null;
    try { info = await fetchVoiceInfo(id); } catch (e) { /* 忽略，走兜底名 */ }
    const name = (info && info.title) ? info.title : ('音色 ' + id.slice(0, 8));
    const entry = normalizeLibraryEntry({ id, name, category: 'zh', sub: '', desc: (info && info.desc) ? info.desc.slice(0, 200) : '' });
    settings.voiceLibrary = sortVoiceLibrary([...(settings.voiceLibrary || []), entry]);
    save(); renderLibrary();
    $('default').value = id; settings.defaultVoice = id; save(); voiceWarned.clear(); refreshVoicePickers();
    input.disabled = false;
    $('voice-id-save').disabled = false;
    input.value = '';
    log('INFO', `已保存音色 ID 并设为默认：${name}${info ? '' : '（未查到名称，已用 ID 前 8 位代替）'}`);
    $('voice-id-quick').placeholder = '已保存并设为默认，可继续粘贴下一个音色 ID';
}
click('voice-id-save', () => quickSaveVoiceId());
// 启动时刷新音色库里占位名称（音色 xxxxxxxx）为真实标题
(async () => {
    let changed = false;
    for (const entry of settings.voiceLibrary || []) {
        if (!/^音色 [0-9a-f]{8}$/i.test(entry.name)) continue;
        const info = await fetchVoiceInfo(entry.id);
        if (info && info.title) { entry.name = info.title; if (!entry.desc) entry.desc = (info.desc || '').slice(0, 200); changed = true; }
    }
    if (changed) { settings.voiceLibrary = sortVoiceLibrary(settings.voiceLibrary); save(); renderLibrary(); refreshVoicePickers(); }
})();
$('voice-id-quick').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); quickSaveVoiceId(); } });
$('voice-preview-mode').value = settings.voicePreviewMode;
$('voice-preview-mode').addEventListener('change', () => {
    settings.voicePreviewMode = $('voice-preview-mode').value;
    save(); stopAll();
});
for (const [key, id] of [['zh', 'preview-text-zh'], ['ja', 'preview-text-ja'], ['en', 'preview-text-en'], ['onomatopoeia', 'preview-text-ono']]) {
    $(id).value = settings.voicePreviewTexts[key] || '';
    $(id).addEventListener('input', () => { settings.voicePreviewTexts[key] = $(id).value; save(); });
}
click('library-add', () => addLibraryRow());
// ---- 左侧悬浮面板：快速音色列表 + 搜索 ----
function renderQuickVoices() {
    const host = $('quick-voices'); if (!host) return;
    const q = ($('voice-search')?.value || '').trim().toLowerCase();
    const list = (settings.voiceLibrary || []).filter(e => !q || e.name.toLowerCase().includes(q) || (e.sub || '').toLowerCase().includes(q) || (e.desc || '').toLowerCase().includes(q) || e.id.toLowerCase().includes(q));
    if (!list.length) { host.innerHTML = '<div class="fa-muted" style="padding:6px 2px">' + (q ? '没有匹配的音色' : '音色库为空，去「音色库」页添加') + '</div>'; return; }
    host.innerHTML = list.map(e => '<div class="fa-quick-voice' + (settings.defaultVoice === e.id ? ' active' : '') + '" data-id="' + e.id + '" data-name="' + (e.name || '').replace(/"/g, '&quot;') + '"><span class="qv-name">' + (e.name || e.id.slice(0, 8)) + '</span><span class="qv-id">' + (e.sub ? e.sub + ' · ' : '') + e.id.slice(0, 8) + '</span></div>').join('');
    host.querySelectorAll('.fa-quick-voice').forEach(el => el.addEventListener('click', () => {
        settings.defaultVoice = el.dataset.id; save(); $('default').value = el.dataset.id; voiceWarned.clear(); refreshVoicePickers(); renderQuickVoices();
        log('INFO', `默认音色切换为：${el.dataset.name || el.dataset.id.slice(0, 8)}`);
    }));
}
$('voice-search')?.addEventListener('input', renderQuickVoices);
click('library-batch-apply', async () => {
    const result = parseVoiceLibraryText($('library-batch').value);
    if (result.invalid.length) log('WARN', `音色库批量解析：${result.invalid.length} 行无法识别或缺少主类标题（${result.invalid.slice(0, 3).join('；')}${result.invalid.length > 3 ? ' 等' : ''}）`);
    if (await applyVoiceLibraryMerge(result.entries, `，另有 ${result.invalid.length} 行无法识别`)) {
        $('library-batch').value = '';
        log('INFO', `音色库批量加入完成：${result.entries.length} 条有效音色`);
    }
});
click('library-export', () => {
    const data = { type: 'fish_dialogue_voice_library', version: 1, voices: sortVoiceLibrary(settings.voiceLibrary || []) };
    download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }), 'fish-dialogue-音色库.json');
    log('INFO', `已导出音色库 ${data.voices.length} 条`);
});
click('library-import', () => $('library-import-file').click());
$('library-import-file').addEventListener('change', async () => {
    try {
        const input = $('library-import-file'); const file = input.files?.[0]; input.value = '';
        if (!file) return;
        let parsed;
        try { parsed = JSON.parse(await file.text()); }
        catch (e) { throw new Error('导入文件不是有效 JSON：' + e.message); }
        const rawList = Array.isArray(parsed) ? parsed : (parsed?.voices || parsed?.library || []);
        if (!Array.isArray(rawList)) throw new Error('导入文件中没有可识别的音色列表');
        const incoming = rawList.map(normalizeLibraryEntry).filter(Boolean);
        const skipped = rawList.length - incoming.length;
        if (skipped) log('WARN', `音色库导入：跳过 ${skipped} 条缺少 ID 或名称的记录`);
        if (await applyVoiceLibraryMerge(incoming, `，另有 ${skipped} 条无效`)) {
            log('INFO', `音色库导入完成：${incoming.length} 条`);
        }
    } catch (e) {
        log('ERROR', e.message || '导入音色库失败');
    }
});
$('language').value = settings.language;
$('key').value=apiKey;
$('key').addEventListener('input', () => { stopAll(); apiKey = $('key').value.trim(); });
click('key-save',()=>{settings.savedApiKey=apiKey;save();log('INFO',apiKey?'API Key 已保存到账户设置':'已清除保存的 API Key');});
click('add-regex',async()=>{await installPromptRegex(ctx());log('INFO','已添加 Talk-Emo 提示词过滤正则；立即生效，刷新后可在酒馆正则列表查看。');$('status').textContent='已添加正则：音声段不再发送给 LLM，聊天原文和播放保留';});
function readRoleCard(card, strict) {
    const header = card.querySelector('.fa-voice-header');
    const inputs = header?.querySelectorAll('input') || [];
    const name = inputs[0]?.value.trim() || '';
    const defVoice = inputs[1]?.value.trim() || '';
    const forms = Object.create(null);
    for (const fRow of card.querySelectorAll('.fa-form-row')) {
        const fName = fRow.querySelector('.fa-form-name')?.value.trim() || '';
        const fVoice = fRow.querySelector('.fa-form-voice')?.value.trim() || '';
        const fDesc = fRow.querySelector('.fa-form-desc')?.value.trim() || '';
        if (!fName && !fVoice && !fDesc) continue;
        if (!fName) {
            if (strict) throw new Error('形态名称不能为空');
            continue;
        }
        if (Object.hasOwn(forms, fName)) {
            if (strict) throw new Error(`角色【${name}】的形态【${fName}】重复`);
            continue;
        }
        forms[fName] = { voice: fVoice, desc: fDesc };
    }
    if (!name && !defVoice && !Object.keys(forms).length) return null;
    if (!name) {
        if (strict) throw new Error('角色名不能为空');
        return null;
    }
    return { name, defVoice, forms };
}
function collectVoices(strict = false) {
    const voices = Object.create(null);
    for (const card of $('voices').children) {
        const entry = readRoleCard(card, strict);
        if (!entry) continue;
        if (Object.hasOwn(voices, entry.name)) {
            if (strict) throw new Error(`角色名【${entry.name}】重复`);
            continue;
        }
        voices[entry.name] = Object.keys(entry.forms).length ? { default: entry.defVoice, forms: entry.forms } : entry.defVoice;
    }
    return voices;
}
function syncVoices({ strict = false, stop = false } = {}) {
    const voices = collectVoices(strict);
    settings.voices = voices; save(); voiceWarned.clear();
    if (stop) stopAll();
    return voices;
}
let voiceSyncTimer = 0;
function scheduleVoiceSync() {
    clearTimeout(voiceSyncTimer);
    voiceSyncTimer = setTimeout(() => { voiceSyncTimer = 0; syncVoices({ stop: false }); }, 400);
}
function addVoice(name = '', voiceData = '') {
    const card = document.createElement('div'); card.className = 'fa-voice-card';
    const header = document.createElement('div'); header.className = 'fa-voice-header';
    const nameInput = document.createElement('input'); nameInput.className = 'text_pole'; nameInput.placeholder = '角色名（如：爱丽丝）'; nameInput.value = name;
    const defVoice = typeof voiceData === 'string' ? voiceData : (voiceData?.default || '');
    const voiceInput = document.createElement('input'); voiceInput.className = 'text_pole'; voiceInput.placeholder = '默认音色 ID'; voiceInput.value = defVoice;
    const removeCard = document.createElement('button'); removeCard.className = 'menu_button'; removeCard.textContent = '删除角色';
    nameInput.addEventListener('input', scheduleVoiceSync);
    voiceInput.addEventListener('input', scheduleVoiceSync);
    removeCard.onclick = () => { card.remove(); syncVoices({ stop: false }); };
    header.append(nameInput, voiceInput, removeCard);
    attachVoicePicker(voiceInput);

    const formsContainer = document.createElement('div'); formsContainer.className = 'fa-forms-container';
    function addFormRow(formName = '', fVoice = '', fDesc = '') {
        const fRow = document.createElement('div'); fRow.className = 'fa-form-row';
        const fNameInput = document.createElement('input'); fNameInput.className = 'text_pole fa-form-name'; fNameInput.placeholder = '形态（如：黑化）'; fNameInput.value = formName;
        const fVoiceInput = document.createElement('input'); fVoiceInput.className = 'text_pole fa-form-voice'; fVoiceInput.placeholder = '该形态音色 ID'; fVoiceInput.value = fVoice;
        const fDescInput = document.createElement('input'); fDescInput.className = 'text_pole fa-form-desc'; fDescInput.placeholder = '触发情境（如：黑化暴走时）'; fDescInput.value = fDesc;
        const delForm = document.createElement('button'); delForm.className = 'menu_button'; delForm.textContent = '×'; delForm.title = '删除此形态';
        fNameInput.addEventListener('input', scheduleVoiceSync);
        fVoiceInput.addEventListener('input', scheduleVoiceSync);
        fDescInput.addEventListener('input', scheduleVoiceSync);
        delForm.onclick = () => { fRow.remove(); syncVoices({ stop: false }); };
        fRow.append(fNameInput, fVoiceInput, fDescInput, delForm);
        attachVoicePicker(fVoiceInput);
        formsContainer.append(fRow);
    }

    if (typeof voiceData === 'object' && voiceData?.forms) {
        for (const [fName, fVal] of Object.entries(voiceData.forms)) {
            const fV = typeof fVal === 'string' ? fVal : (fVal?.voice || '');
            const fD = typeof fVal === 'string' ? '' : (fVal?.desc || '');
            addFormRow(fName, fV, fD);
        }
    }

    const actions = document.createElement('div'); actions.className = 'fa-form-actions';
    const addFormBtn = document.createElement('button'); addFormBtn.className = 'menu_button'; addFormBtn.textContent = '+ 添加特殊形态';
    addFormBtn.onclick = () => addFormRow();
    const exportBookBtn = document.createElement('button'); exportBookBtn.className = 'menu_button'; exportBookBtn.textContent = '导出该角色形态到世界书';
    exportBookBtn.onclick = async () => {
        const charName = nameInput.value.trim();
        if (!charName) throw new Error('请先填写角色名');
        const forms = Object.create(null);
        for (const fRow of formsContainer.querySelectorAll('.fa-form-row')) {
            const fName = fRow.querySelector('.fa-form-name')?.value.trim();
            const fVoice = fRow.querySelector('.fa-form-voice')?.value.trim();
            const fDesc = fRow.querySelector('.fa-form-desc')?.value.trim();
            if (!fName && !fVoice && !fDesc) continue;
            if (!fName) throw new Error('形态名称不能为空');
            forms[fName] = { voice: fVoice, desc: fDesc };
        }
        if (!Object.keys(forms).length) throw new Error('该角色尚未添加任何特殊形态，无需导出');
        const w = await world(), bookName = settings.book;
        if (!w.world_names.includes(bookName)) throw new Error('未找到专用世界书，请先点击【安装 / 挂载世界书】');
        const bookData = await w.loadWorldInfo(bookName);
        const entryData = buildCharacterFormWorldbookEntry(charName, forms, settings.language);
        const existingKey = Object.keys(bookData.entries || {}).find(k => bookData.entries[k].comment === entryData.comment);
        if (existingKey !== undefined) {
            bookData.entries[existingKey] = { ...bookData.entries[existingKey], ...entryData, uid: Number(existingKey) };
        } else {
            let uid = 0;
            while (Object.hasOwn(bookData.entries, uid) || Object.values(bookData.entries).some(e => e.uid === uid)) uid++;
            bookData.entries[uid] = { ...entryData, uid };
        }
        await writeBook(bookName, bookData);
        log('INFO', `已将角色【${charName}】的形态规则同步到世界书【${bookName}】（语言：${settings.language}）`);
        $('status').textContent = `已导出【${charName}】形态规则至世界书`;
    };
    actions.append(addFormBtn, exportBookBtn);

    card.append(header, formsContainer, actions);
    $('voices').append(card);
}
function renderVoices() {
    clearTimeout(voiceSyncTimer); voiceSyncTimer = 0;
    $('voices').replaceChildren();
    for (const [name, voiceData] of Object.entries(settings.voices || {})) addVoice(name, voiceData);
}
renderVoices();

// =====================================================================
// 内置 LLM：独立配置（OpenAI 兼容接口），不经过酒馆主模型 / generateRaw。
// 通过酒馆后端代理 /api/backends/chat-completions/generate（source=openai）转发。
// 用途：① 分析人物性格（写入角色档案）② 为音色库补全性格/标签 ③ 自动分配音色。
// =====================================================================
const FA_LLM_DEFAULT = Object.freeze({ url: '', key: '', model: '', temperature: 0.7, timeoutSec: 60, stream: false, excludeParams: '', systemPrefix: '' });
function faLlmCfg() {
    const raw = settings.llm && typeof settings.llm === 'object' ? settings.llm : {};
    return { ...FA_LLM_DEFAULT, ...raw };
}
function faLlmSaveCfg(patch) {
    settings.llm = { ...faLlmCfg(), ...patch };
    save();
}
function faLlmNormalizeUrl(raw) {
    let url = String(raw || '').trim();
    if (!url) return '';
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    url = url.replace(/[?#].*$/, '');
    while (url.endsWith('/')) url = url.slice(0, -1);
    url = url.replace(/\/chat\/completions$/i, '').replace(/\/completions$/i, '');
    try {
        const u = new URL(url);
        return (u.pathname && u.pathname !== '/') ? url : (u.origin + '/v1');
    } catch (e) { return url; }
}
function faLlmRedact(text) {
    let out = String(text ?? '');
    const key = faLlmCfg().key;
    if (key) out = out.split(key).join('[REDACTED]');
    return out.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[REDACTED]');
}
function faLlmExtractText(data) {
    const ch = data?.choices?.[0];
    const msg = ch?.message || {};
    const spots = [msg.content, ch?.text, data?.content];
    const parts = data?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) spots.push(parts.map(p => p?.text || '').join(''));
    for (const sp of spots) {
        if (typeof sp === 'string' && sp.trim()) return sp.trim();
    }
    return '';
}
async function faLlmConsumeStream(resp) {
    const reader = resp.body?.getReader?.();
    if (!reader) {
        try { return faLlmExtractText(await resp.json()); } catch (e) { throw new Error('响应既不是事件流也不是合法 JSON'); }
    }
    const decoder = new TextDecoder('utf-8');
    let buf = '', dataLines = [], text = '';
    const flush = () => {
        if (!dataLines.length) return;
        const payload = dataLines.join('\n'); dataLines = [];
        const body = payload.trim();
        if (!body || body === '[DONE]') return;
        let json;
        try { json = JSON.parse(body); } catch (e) { return; }
        if (json?.error) throw new Error('LLM 流式错误：' + (json.error.message || JSON.stringify(json.error).slice(0, 200)));
        const d = json?.choices?.[0]?.delta?.content ?? json?.choices?.[0]?.message?.content;
        if (typeof d === 'string') text += d;
    };
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n'); buf = lines.pop();
            for (const line of lines) {
                const t = line.replace(/\r$/, '');
                if (t === '') { flush(); continue; }
                if (t.startsWith(':')) continue;
                if (t.startsWith('data:')) { dataLines.push(t.slice(5).replace(/^\s/, '')); continue; }
                dataLines.push(t);
            }
        }
        buf += decoder.decode();
        if (buf.trim()) { const t = buf.trim(); if (t.startsWith('data:')) dataLines.push(t.slice(5).replace(/^\s/, '')); else dataLines.push(t); }
        flush();
    } finally { try { reader.releaseLock?.(); } catch (e) {} }
    return text;
}
async function faLlmCall(messages, { maxTokens = 1200, purpose = '' } = {}) {
    const cfg = faLlmCfg();
    const url = faLlmNormalizeUrl(cfg.url);
    if (!url) throw new Error('未配置内置 LLM 的 API 地址，请到「连接」页填写');
    if (!String(cfg.model || '').trim()) throw new Error('未配置内置 LLM 模型名，请到「连接」页填写');
    const c = ctx();
    const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : { 'Content-Type': 'application/json' };
    const stream = !!cfg.stream;
    const body = {
        chat_completion_source: 'openai',
        reverse_proxy: url,
        proxy_password: String(cfg.key || '').trim(),
        model: String(cfg.model || '').trim(),
        messages,
        stream,
        max_tokens: Math.max(64, Math.floor(Number(maxTokens) || 1200)),
        temperature: Math.min(2, Math.max(0, Number(cfg.temperature) || 0.7)),
    };
    const exclude = String(cfg.excludeParams || '').split(/[,，\s]+/).map(x => x.trim()).filter(Boolean);
    for (const k of exclude) { if (!['chat_completion_source', 'reverse_proxy', 'proxy_password', 'model', 'messages'].includes(k)) delete body[k]; }
    const timeoutMs = Math.max(5, Math.min(300, Number(cfg.timeoutSec) || 60)) * 1000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch('/api/backends/chat-completions/generate', { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            let msg = '';
            try { const j = JSON.parse(txt); msg = j?.error?.message || j?.message || j?.error || ''; } catch (e) { msg = txt; }
            throw new Error(`HTTP ${res.status}${msg ? '：' + faLlmRedact(String(typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, 200)) : ''}`);
        }
        let content;
        if (stream) content = await faLlmConsumeStream(res);
        else {
            let data;
            try { data = await res.json(); } catch (e) { throw new Error('响应不是合法 JSON（中转站可能返回了错误页）'); }
            if (data?.error) throw new Error('LLM 错误：' + faLlmRedact(String(data.error?.message || JSON.stringify(data.error)).slice(0, 200)));
            content = faLlmExtractText(data);
        }
        if (!String(content || '').trim()) throw new Error('LLM 返回为空（可能是模型把额度用在思考上，或中转站返回了空内容）');
        if (purpose) log('INFO', `内置 LLM 调用成功（${purpose}，${content.length} 字）`);
        return content;
    } catch (e) {
        if (e?.name === 'AbortError') throw new Error(`内置 LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
        throw e;
    } finally { clearTimeout(timer); }
}
function faLlmExtractJson(text) {
    let raw = String(text || '').trim();
    // 去掉 <think>…</think> 等推理段（推理模型常把思考写进正文）
    raw = raw.replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '').trim();
    // 去掉 Markdown 代码围栏
    raw = raw.replace(/^```(?:json|JSON)?\s*/m, '').replace(/```\s*$/m, '').trim();
    if (!raw) throw new Error('LLM 返回内容为空（可能是模型把输出额度用在思考上）');
    const start = raw.search(/[\[{]/);
    if (start < 0) throw new Error('LLM 没有返回 JSON：' + faClip(raw, 160));
    // 从第一个 { 或 [ 开始做括号配对（跳过字符串内的括号）
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = start; i < raw.length; i++) {
        const ch = raw[i];
        if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    const body = end > 0 ? raw.slice(start, end) : raw.slice(start);
    try { return JSON.parse(body); }
    catch (firstErr) {
        // 常见容错：中文引号、尾随逗号、全角逗号
        let fixed = body
            .replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
            .replace(/，/g, ',')
            .replace(/,\s*([}\]])/g, '$1');
        try { return JSON.parse(fixed); }
        catch (secondErr) {
            // 若被截断（depth 未闭合），尝试补齐括号后解析
            if (end < 0) {
                let s = fixed, opens = [], str = false, es = false;
                for (const ch of s) {
                    if (str) { if (es) es = false; else if (ch === '\\') es = true; else if (ch === '"') str = false; continue; }
                    if (ch === '"') str = true;
                    else if (ch === '{' || ch === '[') opens.push(ch);
                    else if (ch === '}' || ch === ']') opens.pop();
                }
                if (str) s += '"';
                while (opens.length) s += opens.pop() === '{' ? '}' : ']';
                try { return JSON.parse(s); } catch (e) {}
            }
            throw new Error('LLM 返回无法解析为 JSON：' + faClip(raw, 200));
        }
    }
}async function faLlmJson(systemPrompt, userPrompt, maxTokens = 1400) {
    const cfg = faLlmCfg();
    const sys = (cfg.systemPrefix ? cfg.systemPrefix.trim() + '\n' : '') + systemPrompt + '\n只输出 JSON，不要任何解释、不要 Markdown 代码块。';
    const raw = await faLlmCall([{ role: 'system', content: sys }, { role: 'user', content: userPrompt }], { maxTokens });
    try { return faLlmExtractJson(raw); }
    catch (e) {
        const clipped = faClip(String(raw || '').replace(/\\s+/g, ' '), 200);
        throw new Error('LLM 返回无法解析为 JSON（' + (e?.message || e) + '）。原始返回：' + clipped);
    }
}
// ---------- 内置 LLM 配置界面 ----------
// ---------- 内置 LLM：自动获取模型列表 ----------
async function faLlmFetchModels() {
    const url = faLlmNormalizeUrl($('llm-url')?.value || faLlmCfg().url);
    const key = ($('llm-key')?.value || faLlmCfg().key || '').trim();
    if (!url) throw new Error('请先填写 API 地址');
    const c = ctx();
    const headers = typeof c.getRequestHeaders === 'function' ? c.getRequestHeaders() : { 'Content-Type': 'application/json' };
    const res = await fetch('/api/backends/chat-completions/status', {
        method: 'POST', headers,
        body: JSON.stringify({ chat_completion_source: 'openai', reverse_proxy: url, proxy_password: key }),
    });
    if (!res.ok) {
        const txt = await res.text().catch(() => '');
        let msg = '';
        try { const j = JSON.parse(txt); msg = j?.error?.message || j?.message || j?.error || ''; } catch (e) { msg = txt; }
        throw new Error(`获取模型列表失败：HTTP ${res.status}${msg ? '：' + faLlmRedact(String(typeof msg === 'string' ? msg : JSON.stringify(msg)).slice(0, 160)) : ''}`);
    }
    let data;
    try { data = await res.json(); } catch (e) { throw new Error('模型列表响应不是合法 JSON'); }
    if (!data || data?.error) throw new Error('获取模型列表失败：地址或 Key 不对（401=Key 无效，404=地址不对，可试试补/去掉结尾的 /v1）');
    const rawList = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));
    const ids = rawList.map(m => (typeof m === 'string' ? m : (m?.id || m?.name || m?.model || ''))).map(x => String(x || '').trim()).filter(Boolean);
    return [...new Set(ids)];
}
function faLlmSetModelOptions(list, current) {
    const sel = $('llm-model'); if (!sel) return;
    const models = [...new Set([...(list || []), ...(current ? [current] : [])])];
    sel.replaceChildren(...models.map(m => { const o = document.createElement('option'); o.value = m; o.textContent = m; return o; }));
    sel.value = current && models.includes(current) ? current : (models[0] || '');
    const hint = $('llm-model-hint');
    if (hint) hint.textContent = models.length ? `模型列表：${models.length} 个（来自 /models 接口）` : '模型列表为空：请先填 API 地址并点「刷新模型」，或检查地址/Key';
}
async function faLlmRefreshModels(silent = false) {
    const hint = $('llm-model-hint');
    if (hint && !silent) hint.textContent = '正在获取模型列表…';
    try {
        const list = await faLlmFetchModels();
        const current = faLlmCfg().model || $('llm-model')?.value || '';
        faLlmSetModelOptions(list, current);
        if (!silent) log('INFO', `内置 LLM 模型列表已刷新：${list.length} 个`);
        return list;
    } catch (e) {
        if (hint) hint.textContent = e?.message || String(e);
        if (!silent) log('WARN', '获取 LLM 模型列表失败：' + (e?.message || e));
        return [];
    }
}
click('llm-model-refresh', () => faLlmRefreshModels(false));
function faLlmRefreshStatus(text) { const el = $('llm-status'); if (el) el.textContent = text || ''; }
function faLlmStatus(text, isErr = false) { faLlmRefreshStatus(text); const el = $('llm-status'); if (el) el.style.color = isErr ? '#fca5a5' : ''; }
function faLlmLoadUi() {
    const cfg = faLlmCfg();
    if ($('llm-url')) $('llm-url').value = cfg.url || '';
    if ($('llm-key')) $('llm-key').value = cfg.key || '';
    if ($('llm-temp')) $('llm-temp').value = cfg.temperature;
    if ($('llm-timeout')) $('llm-timeout').value = cfg.timeoutSec;
    if ($('llm-stream')) $('llm-stream').checked = !!cfg.stream;
    if ($('llm-exclude')) $('llm-exclude').value = cfg.excludeParams || '';
    if ($('llm-sysprefix')) $('llm-sysprefix').value = cfg.systemPrefix || '';
    // 模型下拉：先用已保存的模型占位，再自动从 /models 拉取刷新
    faLlmSetModelOptions(cfg.model ? [cfg.model] : [], cfg.model || '');
    if (cfg.url) faLlmRefreshModels(true);
}
faLlmLoadUi();
$('llm-url')?.addEventListener('change', () => { faLlmRefreshModels(true); });
$('llm-key')?.addEventListener('change', () => { faLlmRefreshModels(true); });
click('llm-save', () => {
    faLlmSaveCfg({
        url: faLlmNormalizeUrl($('llm-url').value),
        key: $('llm-key').value.trim(),
        model: $('llm-model').value.trim(),
        temperature: Math.min(2, Math.max(0, Number($('llm-temp').value) || 0.7)),
        timeoutSec: Math.max(5, Math.min(300, Number($('llm-timeout').value) || 60)),
        stream: !!$('llm-stream').checked,
        excludeParams: $('llm-exclude').value.trim(),
        systemPrefix: $('llm-sysprefix').value.trim(),
    });
    if ($('llm-url')) $('llm-url').value = faLlmNormalizeUrl($('llm-url').value);
    faLlmRefreshStatus('已保存');
    log('INFO', `内置 LLM 配置已保存（${faLlmNormalizeUrl($('llm-url').value)} / ${$('llm-model').value.trim() || '未填模型'}）`);
});
click('llm-test', async () => {
    faLlmRefreshStatus('正在测试…');
    try {
        const out = await faLlmCall([{ role: 'user', content: '只回复两个字：正常' }], { maxTokens: 16, purpose: '连接测试' });
        faLlmStatus('连接正常：' + faClip(out.replace(/\s+/g, ' '), 60));
        log('INFO', '内置 LLM 连接测试成功');
    } catch (e) {
        faLlmStatus('连接失败：' + (e?.message || e), true);
        log('ERROR', '内置 LLM 连接测试失败：' + (e?.message || e));
    }
});
// ---------- 角色与世界书读取 ----------
function faClip(text, max) {
    const s = String(text || '').replace(/\r/g, '').trim();
    return s.length > max ? s.slice(0, max) + '…' : s;
}
function faNormName(raw) { return normalizeSpeakerName(raw); }
async function faCollectWorldEntries() {
    const out = [];
    const addEntries = (entries, bookLabel) => {
        if (!entries) return;
        const list = Array.isArray(entries) ? entries : Object.values(entries);
        for (const e of list) {
            if (!e) continue;
            const content = String(e.content || '').trim();
            if (!content) continue;
            const keys = [...(Array.isArray(e.key) ? e.key : String(e.key || '').split(',')), ...(Array.isArray(e.keysecondary) ? e.keysecondary : String(e.keysecondary || '').split(','))].map(x => String(x).trim()).filter(Boolean);
            out.push({ book: bookLabel || '', comment: String(e.comment || '').trim(), keys, content });
        }
    };
    const c = ctx();
    const seenBooks = new Set();
    const worldNames = [];
    const char = (c.characters || [])[c.characterId] || (c.characters || []).find(x => x && x.name === c.name2);
    if (char) {
        addEntries(char.data?.character_book?.entries, '角色卡内置');
        const w = char.data?.extensions?.world;
        if (w) worldNames.push(w);
    }
    try {
        const globals = c.worldInfoSettings?.world_info?.globalSelect || c.worldInfoSettings?.globalSelect;
        if (Array.isArray(globals)) worldNames.push(...globals);
    } catch (e) {}
    for (const name of [...new Set([settings.book, ...worldNames])]) {
        if (!name || seenBooks.has(name)) continue;
        seenBooks.add(name);
        try {
            const data = typeof c.loadWorldInfo === 'function' ? await c.loadWorldInfo(name) : null;
            if (data) addEntries(data.entries, name);
        } catch (e) { /* 忽略单个世界书读取失败 */ }
    }
    return out;
}
function faCharacterProfile(speaker, worldEntries) {
    const { baseSpeaker, form } = parseSpeakerAndForm(speaker);
    const name = baseSpeaker || String(speaker || '').trim();
    const c = ctx();
    const character = (c.characters || []).find(x => x && faNormName(x.name) === faNormName(name));
    const parts = [];
    if (character) {
        for (const key of ['description', 'personality', 'scenario', 'creator_notes', 'system_prompt', 'post_history_instructions']) {
            const v = character[key];
            if (typeof v === 'string' && v.trim()) parts.push(v.trim());
        }
    }
    const relevant = [];
    const needle = faNormName(name);
    for (const e of worldEntries || []) {
        const cmt = String(e.comment || '');
        if (/^(FA_FORMAT|FA_LANG_|FA_)/.test(cmt)) continue;
        const hay = faNormName([cmt, ...(e.keys || [])].join(' '));
        if (hay.includes(needle) || faNormName(e.content).includes(needle)) relevant.push(faClip(`${cmt ? '【' + cmt + '】' : ''}${e.content}`, 700));
    }
    return {
        name, form,
        text: faClip(parts.join('\n'), 1800) + (relevant.length ? '\n[世界书相关条目]\n' + relevant.slice(0, 6).join('\n') : ''),
        hasInfo: Boolean(character || relevant.length),
    };
}
function faLibrarySummary() {
    return sortVoiceLibrary(settings.voiceLibrary || []).map(e => ({
        id: e.id, name: e.name,
        category: VOICE_CATEGORY_LABELS[e.category] || e.category,
        sub: e.sub || '', desc: e.desc || '', personality: e.personality || '',
    }));
}
function faPendingSpeakers() {
    const names = [];
    const seen = new Set();
    const push = raw => {
        const v = String(raw || '').trim();
        if (!v) return;
        const key = faNormName(v);
        if (seen.has(key) || hasBoundVoice(v)) return;
        seen.add(key); names.push(v);
    };
    for (const speaker of chatSpeakers()) push(speaker);
    for (const ch of ctx().characters || []) if (ch?.name) push(ch.name);
    for (const [name, voice] of Object.entries(settings.voices || {})) if (!voice) push(name);
    return names;
}
// ---------- 人物性格分析 ----------
function faPersonalityStore() { if (!settings.aiPersonality || typeof settings.aiPersonality !== 'object') settings.aiPersonality = {}; return settings.aiPersonality; }
function faApplyAnalysis(item) {
    const store = faPersonalityStore();
    const key = faNormName(item.speaker);
    if (!key) return false;
    store[key] = { gender: String(item.gender || '').trim(), age: String(item.age || '').trim(), personality: String(item.personality || '').trim(), voiceStyle: String(item.voiceStyle || '').trim(), summary: String(item.summary || '').trim(), updatedAt: Date.now() };
    return true;
}
function faUsedVoiceIds(lib) {
    const used = new Map(); // id -> count of roles already bound to it
    for (const [name, voice] of Object.entries(settings.voices || {})) {
        const id = typeof voice === 'string' ? voice : (voice?.default || '');
        if (id) used.set(id, (used.get(id) || 0) + 1);
    }
    const libIds = new Set((lib || []).map(e => e.id));
    return [...used.keys()].filter(id => libIds.has(id));
}
function faAnalysisPrompt(profiles, libSummary, alreadyUsedIds = []) {
    const usedNote = alreadyUsedIds.length
        ? `注意：音色库里这些 id 已被其他角色占用，除非角色设定高度相似，否则不要再次分配给别的角色：${JSON.stringify(alreadyUsedIds)}。`
        : '';
    const sys = '你是配音导演与人物分析师。请仔细阅读每个角色的设定（年龄、性别、性格、人设、身份、世界书条目），先用简洁中文分析其性格，再给出适合的配音风格。性格分析要具体（例如：外冷内热、温柔体贴、活泼开朗、阴郁偏执、成熟稳重、少年感、娇俏御姐等），不要只写笼统形容词。最后为每个角色从音色库中选择最匹配的音色：只能使用给出的音色 id；同一个音色尽量不要分配给两个不同角色，优先给每个角色不同的音色，音色不够时再按性格相似度复用。';
    const user = [
        '【音色库】',
        JSON.stringify(libSummary, null, 0),
        '',
        '【待分析角色】',
        JSON.stringify(profiles.map(p => ({ speaker: p.name, form: p.form || '', info: p.text || '（无设定信息，请按名字和常见设定推断）' })), null, 0),
        '',
        '【输出格式】只输出一个合法 JSON 对象，不要任何解释、不要 Markdown：{"analysis":[{"speaker":"角色名","gender":"男|女|未知","age":"如 25岁 / 少年 / 中年 / 老年","personality":"性格分析（30-80字，含性格关键词）","voiceStyle":"配音风格（15-40字）","summary":"一句话总结（20字内）"}],"assignments":[{"speaker":"角色名","voiceId":"音色库中的 id","voiceName":"音色库中的名称","reason":"简短理由（20字内）"}],"labels":[{"id":"音色id","name":"简短中文名（2-6字）","category":"zh|ja|en","sub":"性格小类（如：温柔/清冷/活泼/御姐/大叔/少年/老年）","desc":"一句话声音特点（30字内）","personality":"适合的人物性格（20-40字）"}]}',
        'analysis 为每个角色各一条；assignments 为每个角色各一条，voiceId 必须是上面音色库中出现过的 id，不能编造；labels 只为音色库中缺少 personality 或 sub 的音色补全。',
        usedNote,
    ].join('\n');
    return { sys, user };
}
function faApplyLabels(labels, lib) {
    const validIds = new Set(lib.map(e => e.id));
    let changed = 0;
    for (const item of Array.isArray(labels) ? labels : []) {
        const id = String(item?.id || '').trim();
        if (!validIds.has(id)) continue;
        const entry = (settings.voiceLibrary || []).find(e => e.id === id);
        if (!entry) continue;
        const name = String(item.name || '').trim();
        const sub = String(item.sub || '').trim();
        const desc = String(item.desc || '').trim();
        const personality = String(item.personality || '').trim();
        const category = VOICE_CATEGORY_KEYS.includes(item.category) ? item.category : entry.category;
        let touched = false;
        if (name && (!entry.name || /^音色 [0-9a-f]{8}$/i.test(entry.name))) { entry.name = name.slice(0, 30); touched = true; }
        if (sub && !entry.sub) { entry.sub = sub.slice(0, 24); touched = true; }
        if (desc && !entry.desc) { entry.desc = desc.slice(0, 120); touched = true; }
        if (personality && !entry.personality) { entry.personality = personality.slice(0, 80); touched = true; }
        if (category !== entry.category) { entry.category = category; touched = true; }
        if (touched) changed++;
    }
    if (changed) { settings.voiceLibrary = sortVoiceLibrary(settings.voiceLibrary || []); save(); renderLibrary(); refreshVoicePickers(); }
    return changed;
}
// 一键：分析 + 分配 + 补标签（手动按钮）
async function faAiAssignVoices() {
    const resultEl = $('ai-result');
    const setResult = (text, isErr = false) => { if (resultEl) { resultEl.textContent = text; resultEl.style.color = isErr ? '#fca5a5' : ''; } };
    const lib = (settings.voiceLibrary || []).filter(e => String(e?.id || '').trim());
    if (!lib.length) { setResult('音色库为空：请先在「音色库」页添加音色。', true); return; }
    const speakers = faPendingSpeakers();
    if (!speakers.length) { setResult('所有角色都已绑定音色；如需重新分配，请先清空对应绑定。'); return; }
    setResult(`正在读取角色信息并请求内置 LLM（${speakers.length} 个角色、${lib.length} 个音色）…`);
    const worldEntries = await faCollectWorldEntries();
    const profiles = speakers.map(s => faCharacterProfile(s, worldEntries));
    const libSummary = faLibrarySummary();
    const usedIds = faUsedVoiceIds(lib);
    const { sys, user } = faAnalysisPrompt(profiles, libSummary, usedIds);
    let parsed;
    try { parsed = await faLlmJson(sys, user, 2200); }
    catch (e) { setResult('内置 LLM 调用失败：' + (e?.message || e), true); log('ERROR', 'AI 分配音色失败：' + (e?.message || e)); return; }
    const validIds = new Set(lib.map(e => e.id));
    let analyzed = 0;
    for (const item of Array.isArray(parsed?.analysis) ? parsed.analysis : []) {
        if (!item?.speaker) continue;
        if (faApplyAnalysis(item)) analyzed++;
    }
    const bySpeaker = new Map(profiles.map(p => [faNormName(p.name), p.name]));
    // 现有绑定里每个音色被多少个角色占用
    const usage = new Map();
    for (const [, voice] of Object.entries(settings.voices || {})) {
        const vid = typeof voice === 'string' ? voice : (voice?.default || '');
        if (vid) usage.set(vid, (usage.get(vid) || 0) + 1);
    }
    const items = Array.isArray(parsed?.assignments) ? parsed.assignments : [];
    let assigned = 0;
    let skippedDuplicate = 0;
    for (const item of items) {
        const speaker = bySpeaker.get(faNormName(item?.speaker));
        if (!speaker) continue;
        const id = String(item?.voiceId || '').trim();
        if (!validIds.has(id) || hasBoundVoice(speaker)) continue;
        // 同一个音色不重复分给不同角色：若该音色已被占用（含本次已分配），跳过，让下面回退逻辑补配
        if ((usage.get(id) || 0) > 0) { skippedDuplicate++; continue; }
        if (!fillAutoVoiceBinding(speaker, id)) continue;
        applyAutoBindToUi(speaker, id);
        usage.set(id, (usage.get(id) || 0) + 1);
        assigned++;
        log('INFO', `AI 分配：角色【${speaker}】→ 音色【${item?.voiceName || id.slice(0, 8)}】${item?.reason ? '（' + item.reason + '）' : ''}`);
    }
    // 回退：只给 AI 明确建议过（在 assignments 里）但被跳过/没分到的角色补配未被占用的音色；没有 AI 建议的角色不主动分配
    const suggested = new Set(items.map(x => faNormName(x?.speaker)).filter(Boolean));
    const language = settings.language === 'orig' ? 'zh' : settings.language;
    for (const p of profiles) {
        const speaker = p.name;
        if (!suggested.has(faNormName(speaker))) continue;
        if (hasBoundVoice(speaker)) continue;
        const free = lib.filter(e => !usage.get(e.id));
        if (!free.length) { log('WARN', `AI 分配：音色库已用尽，角色【${speaker}】没有可用音色`); continue; }
        let best = null;
        try { best = pickAutoVoice(p, free, language, 6); } catch (e) { best = null; }
        const chosen = best?.entry || free[0];
        if (!fillAutoVoiceBinding(speaker, chosen.id)) continue;
        applyAutoBindToUi(speaker, chosen.id);
        usage.set(chosen.id, (usage.get(chosen.id) || 0) + 1);
        assigned++;
        log('INFO', `AI 回退分配：角色【${speaker}】→ 音色【${chosen.name}】${best ? '（词法匹配）' : '（未占用优先）'}`);
    }
    if (skippedDuplicate) log('WARN', `AI 分配：${skippedDuplicate} 个角色被建议了已占用的音色，已改配其他音色`);
    const relabeled = faApplyLabels(parsed?.labels, lib);
    if (assigned) syncVoices({ stop: false });
    save();
    setResult(`完成：分析 ${analyzed} 个角色，分配 ${assigned} 个音色${relabeled ? `，补全 ${relabeled} 个音色标签` : ''}。`);
}
// 仅分析全部角色性格（不分配音色）
async function faAiAnalyzeAll() {
    const resultEl = $('ai-result');
    const setResult = (text, isErr = false) => { if (resultEl) { resultEl.textContent = text; resultEl.style.color = isErr ? '#fca5a5' : ''; } };
    const lib = (settings.voiceLibrary || []).filter(e => String(e?.id || '').trim());
    const speakers = faPendingSpeakers();
    if (!speakers.length) { setResult('没有可分析的角色（所有角色都已绑定音色，或没有角色）。'); return; }
    setResult(`正在分析 ${speakers.length} 个角色的性格…`);
    const worldEntries = await faCollectWorldEntries();
    const profiles = speakers.map(s => faCharacterProfile(s, worldEntries));
    let parsed;
    try { parsed = await faLlmJson('你是人物分析师。请阅读每个角色的设定，用简洁中文分析性格、年龄、性别、适合的配音风格。不要编造。', ['【角色】', JSON.stringify(profiles.map(p => ({ speaker: p.name, form: p.form || '', info: p.text || '（无设定信息）' })), null, 0), '', '输出 JSON：{"analysis":[{"speaker":"角色名","gender":"男|女|未知","age":"年龄/阶段","personality":"性格分析（30-80字）","voiceStyle":"配音风格（15-40字）","summary":"一句话总结"}]}'].join('\n'), 1800); }
    catch (e) { setResult('内置 LLM 调用失败：' + (e?.message || e), true); log('ERROR', 'AI 分析角色失败：' + (e?.message || e)); return; }
    let analyzed = 0;
    for (const item of Array.isArray(parsed?.analysis) ? parsed.analysis : []) {
        if (!item?.speaker) continue;
        if (faApplyAnalysis(item)) analyzed++;
    }
    save();
    const lines = (parsed?.analysis || []).slice(0, 6).map(a => `${a.speaker}：${a.summary || a.personality || ''}`).join('；');
    setResult(`完成：分析了 ${analyzed} 个角色。${lines ? '（' + faClip(lines, 120) + '）' : ''}`);
}
async function faAiLabelVoices() {
    const resultEl = $('ai-result');
    const setResult = (text, isErr = false) => { if (resultEl) { resultEl.textContent = text; resultEl.style.color = isErr ? '#fca5a5' : ''; } };
    const lib = (settings.voiceLibrary || []).filter(e => String(e?.id || '').trim());
    if (!lib.length) { setResult('音色库为空，请先添加音色。', true); return; }
    setResult(`正在请求内置 LLM 为 ${lib.length} 个音色补全分类、标签与性格设定…`);
    const sys = '你是配音导演和声音设计师。根据音色名称与描述，为每个音色判断：简短中文名（2-6字）、语言分类（zh/ja/en）、性格小类（如：温柔/清冷/活泼/御姐/大叔/少年/老年）、一句话声音特点（30字内）、适合的人物性格（20-40字，如：适合温柔体贴的女性角色 / 适合沉稳内敛的中年男性）。';
    const user = ['音色列表：', JSON.stringify(lib.map(e => ({ id: e.id, name: e.name, category: e.category, sub: e.sub || '', desc: e.desc || '', personality: e.personality || '' })), null, 0), '', '输出 JSON：{"labels":[{"id":"音色id","name":"简短中文名","category":"zh|ja|en","sub":"性格小类","desc":"一句话声音特点（30字内）","personality":"适合的人物性格（20-40字）"}]}'].join('\n');
    let parsed;
    try { parsed = await faLlmJson(sys, user, 1600); }
    catch (e) { setResult('内置 LLM 调用失败：' + (e?.message || e), true); log('ERROR', 'AI 补全音色标签失败：' + (e?.message || e)); return; }
    const labels = Array.isArray(parsed?.labels) ? parsed.labels : [];
    let changed = 0;
    for (const item of labels) {
        const id = String(item?.id || '').trim();
        const entry = (settings.voiceLibrary || []).find(e => e.id === id);
        if (!entry) continue;
        const name = String(item.name || '').trim(), sub = String(item.sub || '').trim(), desc = String(item.desc || '').trim(), personality = String(item.personality || '').trim();
        const category = VOICE_CATEGORY_KEYS.includes(item.category) ? item.category : entry.category;
        let touched = false;
        if (name && (!entry.name || /^音色 [0-9a-f]{8}$/i.test(entry.name))) { entry.name = name.slice(0, 30); touched = true; }
        if (sub && !entry.sub) { entry.sub = sub.slice(0, 24); touched = true; }
        if (desc && !entry.desc) { entry.desc = desc.slice(0, 120); touched = true; }
        if (personality && !entry.personality) { entry.personality = personality.slice(0, 80); touched = true; }
        if (category !== entry.category) { entry.category = category; touched = true; }
        if (touched) changed++;
    }
    if (changed) { settings.voiceLibrary = sortVoiceLibrary(settings.voiceLibrary || []); save(); renderLibrary(); refreshVoicePickers(); }
    setResult(`完成：已更新 ${changed} 个音色的分类/标签/性格设定。`);
}
click('ai-assign', () => faAiAssignVoices());
click('ai-analyze-all', () => faAiAnalyzeAll());
click('ai-label', () => faAiLabelVoices());
// 自动分析：新对话/新角色出现时，若开启则用内置 LLM 为未绑定角色分配（只处理未绑定且未分析过的角色）
let faAiAutoRunning = false;
let faAiAutoTimer = 0;
const faAiAutoSeen = new Set();
async function faAiAutoRun() {
    if (!settings.aiAuto || faAiAutoRunning) return;
    if (!faLlmCfg().url || !faLlmCfg().model) return;
    if (!(settings.voiceLibrary || []).some(e => String(e?.id || '').trim())) return;
    const names = faPendingSpeakers().filter(n => !faAiAutoSeen.has(faNormName(n)));
    if (!names.length) return;
    faAiAutoRunning = true;
    for (const n of names) faAiAutoSeen.add(faNormName(n));
    try {
        await faAiAssignVoices();
        log('INFO', `自动 AI 分析完成（${names.length} 个角色）`);
    } catch (e) { log('WARN', '自动 AI 分析失败：' + (e?.message || e)); }
    finally { faAiAutoRunning = false; }
}
function faAiAutoSchedule(delay = 800) {
    if (!settings.aiAuto) return;
    clearTimeout(faAiAutoTimer);
    faAiAutoTimer = setTimeout(() => { faAiAutoTimer = 0; faAiAutoRun().catch(() => {}); }, delay);
}
bind('ai-auto', 'aiAuto', true);
click('add', () => addVoice());
click('save-voices', () => { syncVoices({ strict: true, stop: true }); log('INFO', '角色绑定已保存'); });
click('reload-voices', () => {
    renderVoices();
    log('INFO', `已从设置重新加载 ${Object.keys(settings.voices || {}).length} 个角色绑定`);
});
function renderPresetSelect(selectedName = settings.currentVoicePreset || '') {
    const select = $('preset-select'); select.replaceChildren();
    const blank = document.createElement('option'); blank.value = ''; blank.textContent = '选择预设…'; select.append(blank);
    for (const name of Object.keys(settings.voicePresets || {}).sort((a, b) => a.localeCompare(b))) {
        const option = document.createElement('option'); option.value = name; option.textContent = name; select.append(option);
    }
    select.value = Object.hasOwn(settings.voicePresets, selectedName) ? selectedName : '';
    if (select.value) $('preset-name').value = select.value;
}
$('preset-select').addEventListener('change', () => {
    const name = $('preset-select').value;
    $('preset-name').value = name || '';
});
function safeFilename(name) {
    return String(name || '').trim().replace(/[\\/:*?"<>|]/g, '-').replace(/[.\s]+$/g, '') || 'preset';
}
function normalizePreset(source, fallbackName = '') {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
    const name = String(source.name || fallbackName || '').trim();
    if (!name) return null;
    const voices = source.voices && typeof source.voices === 'object' && !Array.isArray(source.voices) ? source.voices : {};
    return { name, defaultVoice: typeof source.defaultVoice === 'string' ? source.defaultVoice.trim() : '', voices, updatedAt: Number(source.updatedAt) || Date.now() };
}
function setVoicePreset(name, preset) {
    Object.defineProperty(settings.voicePresets, name, { value: preset, enumerable: true, writable: true, configurable: true });
}
renderPresetSelect();
click('preset-save', () => {
    const name = $('preset-name').value.trim();
    if (!name) throw new Error('请先填写预设名称');
    const voices = collectVoices(true);
    const existed = Object.hasOwn(settings.voicePresets, name);
    setVoicePreset(name, { name, defaultVoice: $('default').value.trim(), voices, updatedAt: Date.now() });
    settings.currentVoicePreset = name;
    save(); renderPresetSelect(name);
    log('INFO', `${existed ? '音声预设已覆盖' : '已保存音声预设'}【${name}】：默认音色 + ${Object.keys(voices).length} 个角色绑定`);
});
click('preset-apply', () => {
    const name = $('preset-select').value;
    const preset = settings.voicePresets[name];
    if (!preset) throw new Error('请先选择要应用的音声预设');
    stopAll();
    settings.defaultVoice = preset.defaultVoice || '';
    settings.voices = structuredClone(preset.voices || {});
    settings.currentVoicePreset = name;
    voiceWarned.clear();
    save();
    $('default').value = settings.defaultVoice;
    renderVoices(); renderPresetSelect(name); inline?.schedule();
    log('INFO', `已应用音声预设【${name}】：默认音色 + ${Object.keys(settings.voices).length} 个角色绑定`);
});
click('preset-rename', () => {
    const old = $('preset-select').value;
    if (!old) throw new Error('请先选择要重命名的音声预设');
    const name = $('preset-name').value.trim();
    if (!name) throw new Error('请填写新的预设名称');
    if (name !== old && Object.hasOwn(settings.voicePresets, name)) throw new Error(`已有同名预设：${name}`);
    const preset = settings.voicePresets[old];
    delete settings.voicePresets[old];
    preset.name = name; setVoicePreset(name, preset);
    if (settings.currentVoicePreset === old) settings.currentVoicePreset = name;
    save(); renderPresetSelect(name);
    log('INFO', `音声预设已重命名为【${name}】`);
});
click('preset-delete', async () => {
    const name = $('preset-select').value;
    if (!name) throw new Error('请先选择要删除的音声预设');
    if (!await askConfirm(`确定删除音声预设【${name}】？当前已应用的角色音色不会被删除。`)) return;
    delete settings.voicePresets[name];
    if (settings.currentVoicePreset === name) settings.currentVoicePreset = '';
    save(); renderPresetSelect('');
    $('preset-name').value = '';
    log('INFO', `已删除音声预设【${name}】`);
});
click('preset-export', () => {
    const selected = $('preset-select').value;
    const entries = settings.voicePresets || {};
    if (selected && Object.hasOwn(entries, selected)) {
        const data = { type: 'fish_dialogue_voice_preset', version: 1, ...structuredClone(entries[selected]) };
        download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }), `fish-dialogue-${safeFilename(selected)}.json`);
        log('INFO', `已导出音声预设【${selected}】`);
        return;
    }
    const names = Object.keys(entries);
    if (!names.length) throw new Error('没有可导出的音声预设');
    const data = { type: 'fish_dialogue_voice_presets', version: 1, presets: structuredClone(entries) };
    download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8' }), 'fish-dialogue-全部音声预设.json');
    log('INFO', `已导出全部 ${names.length} 个音声预设`);
});
click('preset-import', () => $('preset-import-file').click());
$('preset-import-file').addEventListener('change', async () => {
    try {
        const input = $('preset-import-file'); const file = input.files?.[0]; input.value = '';
        if (!file) return;
        let parsed;
        try { parsed = JSON.parse(await file.text()); }
        catch (e) { throw new Error('导入文件不是有效 JSON：' + e.message); }
        const incoming = Object.create(null);
        const add = (source, fallbackName = '') => {
            const preset = normalizePreset(source, fallbackName);
            if (preset) incoming[preset.name] = preset;
        };
        if (Array.isArray(parsed)) {
            for (const item of parsed) add(item);
        } else if (parsed && typeof parsed === 'object') {
            if (parsed.presets && typeof parsed.presets === 'object') {
                for (const [key, value] of Object.entries(parsed.presets)) {
                    if (Array.isArray(value)) for (const item of value) add(item, key);
                    else add(value, key);
                }
            } else if (parsed.voicePresets && typeof parsed.voicePresets === 'object') {
                for (const [key, value] of Object.entries(parsed.voicePresets)) {
                    if (Array.isArray(value)) for (const item of value) add(item, key);
                    else add(value, key);
                }
            } else add(parsed);
        }
        const names = Object.keys(incoming);
        if (!names.length) throw new Error('导入文件中没有可识别的音声预设');
        const conflicts = names.filter(n => Object.hasOwn(settings.voicePresets, n));
        if (conflicts.length && !await askConfirm(`导入将覆盖 ${conflicts.length} 个同名预设（如 ${conflicts.slice(0, 3).join('、')}${conflicts.length > 3 ? ' 等' : ''}），是否继续？`)) return;
        for (const name of names) setVoicePreset(name, incoming[name]);
        save(); renderPresetSelect(settings.currentVoicePreset);
        log('INFO', `已导入 ${names.length} 个音声预设${conflicts.length ? `，覆盖 ${conflicts.length} 个同名预设` : ''}`);
    } catch (e) {
        log('ERROR', e.message || '导入音声预设失败');
    }
});
function generateMessage(message) {
    const id=ctx().chat.indexOf(message);
    const segments=parsed(message.mes,message.name || ctx().name2,message.extra?.fish_dialogue?.language || settings.language);
    autoBindSegments(segments);
    const items=segments.map(s=>{
            const resolved=resolveVoice(s,settings);
            if (resolved.matched === 'default' || resolved.matched === 'none') warnUnboundVoice(s.speaker);
            return {...s,messageRef:message,uiKey:id+':'+s.block,voice:resolved.voice,model:settings.model,baseUrl:settings.baseUrl,directFetch:settings.directFetch};
        });
    if(items.some(x=>!x.voice)) throw new Error('请先填写默认音色或角色音色 ID');
    for(const item of items) generator.submit(item,{retainAudio:false});
}
click('latest',()=>generateMessage(source().message));
$('audio').addEventListener('play',()=>{queue.paused=false;});
async function world() { return worldModule ||= await import('/scripts/world-info.js'); }
async function writeBook(name, data) {
    const w = await world();
    const r = await fetch('/api/worldinfo/edit', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ name, data }) });
    if (!r.ok) throw new Error(`世界书保存失败：HTTP ${r.status}`);
    w.worldInfoCache.set(name, data);
    await ctx().eventSource.emit(ctx().eventTypes.WORLDINFO_UPDATED, name, data);
    w.reloadEditor(name);
}
async function applyLanguage() {
    const w = await world(), name = settings.book;
    if (!w.world_names.includes(name)) throw new Error('请先安装世界书');
    const data = await w.loadWorldInfo(name);
    await writeBook(name, selectLanguage(data, $('language').value));
    stopAll(); settings.language = $('language').value; save();
    inline?.refresh();
    log('INFO', `世界书语言已切换为 ${settings.language}；对后续聊天生成生效`);
}
click('apply-language', applyLanguage);
click('install-book', async () => {
    const w = await world(), name = settings.book;
    if (!name || /[\\/:*?"<>|]/.test(name)) throw new Error('请填写合法世界书名称');
    if (!w.world_names.includes(name)) {
        const r = await fetch(new URL('./Fish-Dialogue.json', import.meta.url));
        if (!r.ok) throw new Error('扩展目录缺少 Fish-Dialogue.json');
        await writeBook(name, selectLanguage(await r.json(), $('language').value));
        await w.updateWorldInfoList();
    } else await applyLanguage();
    const options = [...document.querySelectorAll('#world_info option')];
    const option = options.find(o => o.textContent === name);
    if (!option) throw new Error('世界书已保存，但未找到挂载控件；请手动在世界书页面选择它');
    option.selected = true; window.jQuery('#world_info').trigger('change');
    settings.language = $('language').value; save();
    log('INFO', `已挂载世界书 ${name}；其他世界书保持原有选择`);
});
click('upgrade-book', async () => {
    const w = await world(), name = settings.book;
    if (!w.world_names.includes(name)) throw new Error('请先安装世界书');
    const old = await w.loadWorldInfo(name);
    const r = await fetch(new URL('./Fish-Dialogue.json', import.meta.url));
    if (!r.ok) throw new Error('新版世界书文件缺失');
    const template = await r.json();
    const upgraded = upgradeWorldbook(old, template, $('language').value);
    const backup = `${name}-backup-${Date.now()}`;
    await writeBook(backup, structuredClone(old));
    await writeBook(name, selectLanguage(upgraded, $('language').value));
    await w.updateWorldInfoList();
    stopAll(); settings.language = $('language').value; save(); inline?.refresh();
    log('INFO', `世界书已升级为中文展示 + 隐藏音声格式。旧书备份：${backup}`);
    $('status').textContent = '世界书已升级并备份；请生成一条新回复测试';
});
function download(blob, filename) {
    const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
click('log-export', () => download(new Blob([logs.join('\n')], { type: 'text/plain;charset=utf-8' }), 'fish-dialogue-log.txt'));
click('log-clear', () => { logs.length = 0; $('logs').textContent = ''; });
async function refreshLibrary() {
    const data = await api('library'); libraryEntries = data.entries;
    $('library-path').textContent = `${data.path} · ${data.entries.length} / ${data.maxFiles} 个音频`;
    $('limit').value = data.maxFiles;
    const list = $('library-list'); list.replaceChildren();
    for (const entry of data.entries) {
        const row = document.createElement('div'); row.className = 'fa-library-item';
        const info = document.createElement('span');
        info.textContent = `${entry.speaker} · 第 ${(entry.link?.block || 0) + 1} 段 · ${entry.language} · ${new Date(entry.createdAt).toLocaleString()} · ${Math.round(entry.bytes / 1024)} KB`;
        const down = document.createElement('button'); down.textContent = '下载';
        down.onclick = async () => { try { download(await api('audio', { id: entry.id }), `${entry.id}.mp3`); } catch (e) { log('ERROR', e.message); } };
        const filename = document.createElement('small'); filename.textContent = `${entry.id}.mp3`;
        row.append(info, down, filename); list.append(row);
    }
    if (data.entries.length > 100) { const note = document.createElement('small'); note.textContent = '面板展示全部已保存音频。'; list.append(note); }
    log('INFO', `语音库：${data.entries.length} 个文件，上限 ${data.maxFiles}`);
}
click('library-refresh', refreshLibrary);
click('limit-save', async () => {
    stopAll();
    const result = await api('library/limit', { maxFiles: Number($('limit').value) });
    await refreshLibrary(); log('INFO', `保留上限已保存，清理 ${result.removed} 个最旧音频`);
});

inline = installInline({ context: ctx, settings, log, progress: key => generator.tasks.findLast(t => t.item.uiKey === key), pause: () => queue.pause(), resume: () => queue.resume(),
    current: () => ({ uiKey: queue.current?.uiKey, running: queue.running, paused: queue.paused, phase: queue.phase }),
    async play(id, ordinal) {
        const message = ctx().chat[id];
        const segment = segmentFromBlock(dialogueRecords(message.mes,{...settings,speaker:message.name || ctx().name2})[ordinal], message.extra?.fish_dialogue?.language || settings.language);
        if (!segment || isBlocked(segment.speaker, settings)) return;
        enqueue([{ ...segment, messageRef: message, uiKey: `${id}:${ordinal}` }], true);
    },
});

const c = ctx();
let generationLanguage = settings.language;
if (c.eventTypes.GENERATION_STARTED) c.eventSource.on(c.eventTypes.GENERATION_STARTED, () => { generationLanguage = settings.language; });
c.eventSource.on(c.eventTypes.CHARACTER_MESSAGE_RENDERED, async (id, type) => {
    const message = ctx().chat[id];
    if (!message || message.is_user || message.is_system) return;
    if (type !== 'first_message' && type !== 'quiet' && blocks(message.mes).some(b => b.paired)) {
        message.extra ||= {}; message.extra.fish_dialogue ||= {};
        message.extra.fish_dialogue.language = generationLanguage;
        try { await ctx().saveChat(); } catch { log('WARN', '消息语言元数据保存失败'); }
    }
    inline.schedule();
    scheduleAutoBind(120);
    faAiAutoSchedule(1500);
    if (!settings.auto || type === 'first_message' || type === 'quiet') return;
    const fingerprint = JSON.stringify([message.swipe_id, message.mes, settings.language]);
    if (seen.get(id) === fingerprint) return;
    seen.set(id, fingerprint); if (seen.size > 100) seen.delete(seen.keys().next().value);
    try { generateMessage(message); } catch (e) { log('ERROR', e.message); }
});
for (const event of ['CHAT_CHANGED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED']) {
    if (c.eventTypes[event]) c.eventSource.on(c.eventTypes[event], () => { stopAll(); seen.clear(); inline.schedule(); scheduleAutoBind(200); faAiAutoSchedule(1200); });
}
for (const event of ['MORE_MESSAGES_LOADED', 'CHAT_LOADED', 'APP_READY']) if (c.eventTypes[event]) c.eventSource.on(c.eventTypes[event], () => { inline.schedule(); scheduleAutoBind(200); faAiAutoSchedule(1200); });
$('audio').addEventListener('pause', () => inline.schedule());
window.addEventListener('pagehide', () => { stopAll(); clearInterval(progressTimer); inline.disconnect(); apiKey = ''; });
log('INFO', '2.0.2 已加载；请点“升级世界书”和“添加正则”，启用 Talk-Emo 协议。');
