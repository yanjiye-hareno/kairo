#!/usr/bin/env node
/**
 * forge-reload — Claude Code 長對話無感續接
 *
 * 原理：把當前 session 的 jsonl 尾部（最近 ~N tokens 的對話原文；thinking blocks 一起帶，但不算進 N）
 * 搬進一個新 session 檔案，重建事件鏈，然後 `claude --resume <新ID>` 無縫接上。
 * 不是摘要，是原文。N 是 --retain，估算方式見 estimateTokens 上面的說明。
 *
 * ⚠️ 軍規第一條：先備份，再 forge。
 *    這是社群 hack 而非官方功能，依賴 Claude Code 當前的 jsonl 儲存格式，
 *    版本升級隨時可能失效。永遠不要把唯一的記憶副本交給它。
 *
 * 用法：
 *   node forge-reload.js --dry-run                 # 預演，看看會怎麼切（不寫任何檔案）
 *   node forge-reload.js                           # 自動選最近的 session，保留 ~100k tokens
 *   node forge-reload.js <session-id> --retain 45000
 *   node forge-reload.js <session-id> --squash-tools          # 超長工具輸出降採樣
 *   node forge-reload.js <session-id> --inject handoff.md     # 注入交接包（見 docs/DESIGN.md）
 *   node forge-reload.js --skip-markers "[keepalive],[某標記]" # 追加切點黑名單
 *
 * by Seth × Vivi · https://github.com/Vivi-Seth/forge-reload
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const HOME = process.env.HOME || process.env.USERPROFILE || os.homedir();
const PROJECTS_ROOT = path.join(HOME, '.claude', 'projects');
const FORGE_HISTORY = path.join(HOME, '.claude', 'forge_history.json');

function uuid4() { return crypto.randomUUID(); }

// «--squash-tools»：超長工具輸出降採樣（頭60%+尾25%+裁剪標記）。
// 病根：單個 turn 裡幾百 KB 的 tool_result 會把切點撐出「死區」——retain 選多少
// 都只能落到死區兩端，中間沒有可選值。工具輸出是最低價值內容；
// text/thinking 一字不碰；最後一個真實 user turn（可能是進行中的工作）整段保護。
// 必須在 token 估算之前跑，boundary 計算才能用瘦身後的真實大小。
function truncMid(s, cap) {
  if (typeof s !== 'string' || s.length <= cap) return s;
  const head = Math.floor(cap * 0.6), tail = Math.floor(cap * 0.25);
  return s.slice(0, head)
    + '\n\n…[forge --squash-tools: 此處裁剪 ' + (s.length - head - tail) + ' chars 工具輸出]…\n\n'
    + s.slice(s.length - tail);
}
function squashToolOutputs(convs, cap) {
  let guard = convs.length; // 保護區起點：最後一個 real user msg
  for (let i = convs.length - 1; i >= 0; i--) if (isRealUserMsg(convs[i])) { guard = i; break; }
  let nBlocks = 0, saved = 0;
  const squashStr = (s) => { const t = truncMid(s, cap); if (t !== s) { nBlocks++; saved += s.length - t.length; } return t; };
  for (let i = 0; i < guard; i++) {
    const c = convs[i].message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b.type === 'tool_result') {
        if (typeof b.content === 'string') b.content = squashStr(b.content);
        else if (Array.isArray(b.content)) {
          for (let j = 0; j < b.content.length; j++) {
            const inner = b.content[j];
            if (inner && inner.type === 'text' && typeof inner.text === 'string') inner.text = squashStr(inner.text);
            else if (inner && inner.type === 'image' && inner.source?.data && inner.source.data.length > cap) {
              const origBytes = Math.round(inner.source.data.length * 0.75);
              nBlocks++; saved += inner.source.data.length;
              b.content[j] = { type: 'text', text: '[歷史圖片（工具輸出） · ' + (inner.source.media_type || 'image') + ' · 約 ' + origBytes + ' bytes · forge squash]' };
            } else if (isB64Document(inner) && inner.source.data.length > cap) {
              // PDF 這類文件比照圖片（26-12-12 承曦）
              nBlocks++; saved += inner.source.data.length;
              b.content[j] = b64Placeholder(inner, '（工具輸出）', 'forge squash');
            }
          }
        }
      } else if (b.type === 'tool_use' && b.input && typeof b.input === 'object') {
        for (const k of Object.keys(b.input)) {
          if (typeof b.input[k] === 'string') b.input[k] = squashStr(b.input[k]);
        }
      }
    }
  }
  if (nBlocks) console.log('🔧 squash-tools: ' + nBlocks + ' 個超長工具塊降採樣，省 ~' + saved + ' chars (cap=' + cap + ', 末turn保護)');
  return { nBlocks, saved };
}

// 把 image block 整體替換成 text 佔位符，避免 base64 撐爆新檔案；PDF 這類 document 區塊比照（26-12-12 承曦）
function sanitizeEvent(ev) {
  const copy = JSON.parse(JSON.stringify(ev));
  const blocks = copy.message?.content;
  if (Array.isArray(blocks)) {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.type === 'image' && b.source?.data) {
        const origBytes = Math.round(b.source.data.length * 0.75);
        blocks[i] = {
          type: 'text',
          text: '[歷史圖片 · ' + (b.source.media_type || 'image') + ' · 約 ' + origBytes + ' bytes · forge 時清理 base64]'
        };
      } else if (isB64Document(b)) {
        blocks[i] = b64Placeholder(b, '', 'forge 時清理 base64');
      }
      // tool_result 內嵌 image（Read 圖片檔案的產物）——同樣替換，否則 base64 原樣沉進新 jsonl；內嵌的文件（Read PDF 的產物）比照
      if (b.type === 'tool_result' && Array.isArray(b.content)) {
        for (let j = 0; j < b.content.length; j++) {
          const inner = b.content[j];
          if (inner && inner.type === 'image' && inner.source?.data) {
            const origBytes = Math.round(inner.source.data.length * 0.75);
            b.content[j] = {
              type: 'text',
              text: '[歷史圖片（工具輸出） · ' + (inner.source.media_type || 'image') + ' · 約 ' + origBytes + ' bytes · forge 時清理 base64]'
            };
          } else if (isB64Document(inner)) {
            b.content[j] = b64Placeholder(inner, '（工具輸出）', 'forge 時清理 base64');
          }
        }
      }
    }
  }
  return copy;
}

const IMAGE_TOK_EST = 2000;
// PDF 這類文件（document 區塊，帶 base64）比照圖片：每份記固定量，不照 base64 的字數算。
// 照字數算的話，一份幾百 KB 的 PDF 會估成幾十萬 token，單獨一則就撐出切點死區（26-12-12 承曦；複審實例：一則估成 41 萬、retain 5 萬只留 0.24 倍）。
// 寫新檔時 base64 會換成一行佔位文字（見 sanitizeEvent），帶到新窗的只剩那一行；固定量跟圖片一樣是保守的留位。
const DOCUMENT_TOK_EST = 2000;
const EVENT_OVERHEAD_TOK = 25;
// 帶 base64 內容的文件區塊（純文字來源的 document 照文字算，不在此列）
const isB64Document = (b) => !!b && b.type === 'document' && b.source?.type === 'base64' && !!b.source?.data;
function b64Placeholder(b, where, tail) {
  const origBytes = Math.round(b.source.data.length * 0.75);
  const kind = b.type === 'document' ? '歷史文件' : '歷史圖片';
  const mt = b.source.media_type || (b.type === 'document' ? 'document' : 'image');
  return { type: 'text', text: '[' + kind + where + ' · ' + mt + ' · 約 ' + origBytes + ' bytes · ' + tail + ']' };
}
// 字數換 token 的係數：2026-12 用 Claude 5 系列的實際用量量的。
// 量法：同一扇窗前後兩次呼叫的實際輸入量差，對上中間新加進去的文字與工具內容（26 個對話檔、4,172 段），
// 擬合出中日韓每字約 1.2 token、其他字每 1.7～1.9 個一個 token。換了模型或 tokenizer 要重量：
// 係數偏低時，同一個 retain 帶過去的實際量會比數字多，新窗一開就比預期滿。
const CJK_TOK_PER_CHAR = 1.2;
const OTHER_CHARS_PER_TOK = 1.8;
// 只估算真正進 context 的內容（text／tool_use input／tool_result 文字），
// 不算 jsonl 元資料（uuid/parentUuid/timestamp/cwd 等——這些不進模型 context）。
// thinking 區塊照樣帶進新窗，但不算進估算：量過 61 扇剪出來的新窗，第一次呼叫的實際輸入量
// ≈ 開窗底量＋不含 thinking 的內容，跟帶過去的 thinking 字數幾乎無關。算進去的話，thinking 多的窗
// 會切得太後面，帶過去的對話比 retain 少一大截。
// 照這套算，retain ≈ 帶過去的對話實際佔的 token（不含開窗底量與交接包）。
function estimateTokens(ev) {
  const c = ev.message?.content;
  let txt = '';
  let images = 0, docs = 0;
  if (typeof c === 'string') txt = c;
  else if (Array.isArray(c)) {
    for (const b of c) {
      if (b.type === 'text') txt += b.text || '';
      else if (b.type === 'tool_use') txt += JSON.stringify(b.input || {});
      else if (b.type === 'tool_result') {
        // tool_result 內嵌 image 若按文字長度計，300KB base64 ≈ +80k tok 虛高
        // → 單 turn 撐出 boundary 死區。實際模型只花 ~IMAGE_TOK_EST，照頂層 image 同樣記。內嵌的 PDF 文件比照。
        const c2 = b.content;
        if (typeof c2 === 'string') txt += c2;
        else if (Array.isArray(c2)) {
          for (const inner of c2) {
            if (inner && inner.type === 'image' && inner.source?.data) images++;
            else if (isB64Document(inner)) docs++;
            else if (inner && inner.type === 'text') txt += inner.text || '';
            else txt += JSON.stringify(inner || {});
          }
        } else txt += JSON.stringify(c2 || '');
      }
      else if (b.type === 'image' && b.source?.data) images++;
      else if (isB64Document(b)) docs++;
    }
  }
  let cjk = 0, other = 0;
  for (let i = 0; i < txt.length; i++) { if (txt.charCodeAt(i) > 0x2E80) cjk++; else other++; }
  return Math.ceil(cjk * CJK_TOK_PER_CHAR + other / OTHER_CHARS_PER_TOK) + images * IMAGE_TOK_EST + docs * DOCUMENT_TOK_EST + EVENT_OVERHEAD_TOK;
}

// 切點黑名單：系統偽裝成 user 的內部訊息（保活心跳、注入塊、上一次的交接包……）
// 不配當 forge 邊界錨點——新 session 的第一幕應該是真人說的話，不是一條系統指令。
// 用 --skip-markers "標記1,標記2" 按自己的系統追加；每個標記請給「該系統訊息某一行的開頭串」。
// 判定是行首錨定（26-10-07 改）：標記只在「某行行首（容前置空白）」命中才算系統訊息——
// 全文 includes 會把「引用系統句來討論的真人訊息」整則誤殺，保留段被推離預期（澄衡 26-10-05 #13）。
// 真人引用幾乎都在句中；系統注入塊的識別串都在行首。誤差兩側的代價都只是切點偏移，precision 優先。
// <cross-session-message>：隊友從別扇窗送來的話（26-10-15 補）——會帶進新窗，但不當切點；新窗第一幕該是她說的話。
let SYNTHETIC_MARKERS = ['<forge-handoff>', '[forge交接]', '<cross-session-message'];
// 給在程式裡呼叫 forge() 的人（測試、乾跑比對）設黑名單，效果同命令列的 --skip-markers；set 是整份換掉
function getSkipMarkers() { return SYNTHETIC_MARKERS.slice(); }
function setSkipMarkers(list) { SYNTHETIC_MARKERS = list.slice(); }
function isRealUserMsg(ev) {
  if (ev.type !== 'user' || ev.isMeta) return false;
  const c = ev.message?.content;
  if (!c) return false;
  let txt = '';
  if (typeof c === 'string') txt = c;
  else if (Array.isArray(c)) txt = c.filter(b => b.type === 'text' && b.text).map(b => b.text).join('');
  if (!txt.trim()) return false;
  const lineHeads = txt.split('\n').map(l => l.trimStart());
  return !SYNTHETIC_MARKERS.some(m => lineHeads.some(h => h.startsWith(m)));
}
// 第二種切點：一則助理回應的開頭（26-10-15 霽野 JY-261005-10）。
// 整扇窗是一個長回合（她的話都在工作中插進來、對話檔裡沒有真人 user 行）時，真人訊息一則都找不到，
// 剪刀就沒地方下刀。退路是切在助理回應的開頭：Claude Code 把一次回應拆成多條 assistant 事件
// （thinking／text／tool_use 各一條，共用同一個 message.id），只有那一組的第一條算開頭——
// 切在組中間會把同一次回應剪成兩半。切點前面的工具結果屬於上一回合，自然留在刀外；
// 保留段內的工具結果仍由 verifyToolPairs 把關。
// 一次回應叫好幾個工具時，對話檔是「工具呼叫、結果、工具呼叫、結果」交錯寫的：第二個呼叫前面是 user（工具結果），
// 只看前一則會把它誤認成開頭（26-12-12 承曦；複審在真檔 40 扇裡數到 1,479 則）。所以有 message.id 的，
// 只有這個 id 在整份對話裡第一次出現的那一則才算開頭；沒有 id 的照舊看前一則。
// 換切點、整扇沒有真人訊息的退路、--cut-at-uuid 的檢查都用這一個判斷。
const firstMsgIdx = new WeakMap();
function firstIndexOfMessageId(convs, id) {
  let c = firstMsgIdx.get(convs);
  if (!c || c.n !== convs.length) {
    const m = new Map();
    for (let k = 0; k < convs.length; k++) {
      const x = convs[k] && convs[k].type === 'assistant' ? convs[k].message?.id : null;
      if (x && !m.has(x)) m.set(x, k);
    }
    c = { n: convs.length, m };
    firstMsgIdx.set(convs, c);
  }
  return c.m.get(id);
}
function isAssistantTurnStart(convs, i) {
  const e = convs[i];
  if (!e || e.type !== 'assistant' || e.isMeta) return false;
  const id = e.message?.id;
  if (id) return firstIndexOfMessageId(convs, id) === i;
  const p = convs[i - 1];
  return !p || p.type !== 'assistant';
}
// 從 cut 往前、往後各找一個「助理回應開頭、而且保留段工具成對」的切點，連同各自留下的估算量。
// 先配對自檢再採用，免得切進回合中間還要到寫檔前才被擋。找不到的那邊 ok 為 false、留下量記 Infinity。
function assistantCuts(convs, cut) {
  const pairsOk = (i) => { try { verifyToolPairs(convs.slice(i)); return true; } catch { return false; } };
  const sum = (i) => convs.slice(i).reduce((s, e) => s + estimateTokens(e), 0);
  let as_fwd = cut;
  while (as_fwd < convs.length && !(isAssistantTurnStart(convs, as_fwd) && pairsOk(as_fwd))) as_fwd++;
  let as_back = cut;
  while (as_back > 0 && !(isAssistantTurnStart(convs, as_back) && pairsOk(as_back))) as_back--;
  const okBack = isAssistantTurnStart(convs, as_back) && pairsOk(as_back);
  const okFwd = as_fwd < convs.length;
  return { as_back, as_fwd, okBack, okFwd, ta_back: okBack ? sum(as_back) : Infinity, ta_fwd: okFwd ? sum(as_fwd) : Infinity };
}
// 真人訊息切點留下的估算量落在 retain 的這個倍數範圍內（含邊界）就直接用；範圍外才拿助理回應開頭來比（見 forge()）
const CUT_FIT_LO = 0.5;
const CUT_FIT_HI = 1.5;
function loadJsonl(fp) {
  const evs = [];
  for (const l of fs.readFileSync(fp, 'utf-8').split('\n').filter(l => l.trim())) {
    try { evs.push(JSON.parse(l)); } catch {}
  }
  return evs;
}
// 她在工作中插進來的話（26-10-15 霽野 JY-261005-03）。
// Claude Code 把插話先記成 queue-operation 行（enqueue 帶 content、dequeue 空）。窗閒著時插的，出隊後會再以
// user 行落檔（promptSource: queued），剪刀本來就帶得走；工具跑到一半插的，對話檔裡只有那條 queue-operation、
// 沒有 user 行——剪刀只帶 user／assistant 兩種行，她的原話就留在舊稿（26-09-01 承曦實測：一晚四句整句蒸發）。
// 這裡把後者補成 user 訊息帶過去：
// - 同一段文字後面已經以 user 行落檔的不補，免得她的話在新窗出現兩次
// - 擺在它之後第一個回合邊界之前：跳過緊接的工具結果、跳過同一次回應（同 message.id）的後續事件，
//   工具呼叫與結果仍然相鄰，補上的那則前面是完整的回合，所以也能當切點
// - <task-notification> 這類背景工作通知不補：新窗裡那個工作已經不存在，帶過去只會誤導
// - uuid 由 sessionId＋時間＋內容算出（固定值），同一扇窗每次乾跑都一樣，可以拿來 --cut-at-uuid
const QUEUED_SKIP_HEADS = ['<task-notification>'];
function queuedUuid(ev) {
  const h = crypto.createHash('sha1').update(String(ev.sessionId) + '|' + String(ev.timestamp) + '|' + String(ev.content)).digest('hex');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-a' + h.slice(17, 20) + '-' + h.slice(20, 32);
}
function userText(ev) {
  const c = ev.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter(b => b.type === 'text' && b.text).map(b => b.text).join('');
  return '';
}
function mergeQueuedPrompts(all) {
  const landed = new Set();
  for (const e of all) if (e.type === 'user') { const t = userText(e).trim(); if (t) landed.add(t); }
  const isToolResult = (e) => e.type === 'user' && Array.isArray(e.message?.content) && e.message.content.some(b => b.type === 'tool_result');
  const sameResponse = (e, p) => e.type === 'assistant' && p && p.type === 'assistant' && !!e.message?.id && e.message.id === p.message?.id;
  const convs = [];
  const queued = [];
  const pending = [];
  const flush = (boundaryEv) => {
    for (const q of pending) {
      const tmpl = (boundaryEv && boundaryEv.type === 'user' ? boundaryEv : null) || all.find(e => e.type === 'user') || {};
      const ev = JSON.parse(JSON.stringify(tmpl));
      delete ev.toolUseResult; delete ev.sourceToolAssistantUUID; delete ev.isMeta;
      ev.type = 'user'; ev.uuid = queuedUuid(q); ev.parentUuid = null;
      ev.timestamp = q.timestamp; ev.sessionId = q.sessionId;
      ev.promptSource = 'queued'; ev.forgeQueued = true;
      ev.message = { role: 'user', content: q.content };
      convs.push(ev); queued.push(ev);
    }
    pending.length = 0;
  };
  for (const e of all) {
    if (e.type === 'queue-operation') {
      if (e.operation !== 'enqueue' || typeof e.content !== 'string' || !e.content.trim()) continue;
      const head = e.content.trimStart();
      if (QUEUED_SKIP_HEADS.some(m => head.startsWith(m))) continue;
      if (head.startsWith('/')) continue; // 斜線指令出隊後會展開成 <command-name> 那則 user 行落檔，原句字面對不上但沒有漏
      if (landed.has(e.content.trim())) continue;
      pending.push(e);
      continue;
    }
    if (e.type !== 'user' && e.type !== 'assistant') continue;
    if (pending.length && !isToolResult(e) && !sameResponse(e, convs[convs.length - 1])) flush(e);
    convs.push(e);
  }
  flush(null);
  return { convs, queued };
}

// ~/.claude/projects/ 下每個子目錄對應一個工作目錄（路徑轉成的 slug），session 按 <sid>.jsonl 存放
function listProjectDirs() {
  try {
    return fs.readdirSync(PROJECTS_ROOT)
      .map(d => path.join(PROJECTS_ROOT, d))
      .filter(d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
  } catch { return []; }
}
function findSessionFile(sid) {
  for (const dir of listProjectDirs()) {
    const fp = path.join(dir, sid + '.jsonl');
    if (fs.existsSync(fp)) return fp;
  }
  return null;
}
function findLatest() {
  let best = null;
  for (const dir of listProjectDirs()) {
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl') && !f.includes('subagent'))) {
      const fp = path.join(dir, f);
      const mtime = fs.statSync(fp).mtimeMs;
      if (!best || mtime > best.mtime) best = { fp, sid: f.replace('.jsonl', ''), mtime };
    }
  }
  if (!best) { console.error('❌ ' + PROJECTS_ROOT + ' 下找不到任何 session'); process.exit(1); }
  return best;
}

// 自檢 1：新 jsonl 能逐行 parse
function verifyParse(fp) {
  const lines = fs.readFileSync(fp, 'utf-8').split('\n').filter(l => l.trim());
  let ok = 0;
  for (let i = 0; i < lines.length; i++) {
    try { JSON.parse(lines[i]); ok++; } catch (e) { throw new Error('parse fail at line ' + (i + 1) + ': ' + e.message); }
  }
  return ok;
}

// 自檢 2：parentUuid 鏈連貫（第一條 null，後面每條指向前一條 uuid）
// 這條鏈斷了，Claude Code 會把斷點之後的事件當孤兒直接丟掉——必須重建，必須驗證。
function verifyParentChain(events) {
  if (!events.length) throw new Error('empty events');
  if (events[0].parentUuid !== null) throw new Error('first event parentUuid must be null, got: ' + events[0].parentUuid);
  for (let i = 1; i < events.length; i++) {
    if (events[i].parentUuid !== events[i - 1].uuid) {
      throw new Error('chain broken at index ' + i + ': expected parentUuid=' + events[i - 1].uuid + ', got ' + events[i].parentUuid);
    }
  }
  return true;
}

// 自檢 2.5：保留段裡每個工具結果，都要找得到它前面的工具呼叫（26-10-05 霽野；第三方審查途中點出）
// 切點落在一個回合中間時，結果留下來、它的呼叫被切掉——新窗一開口 API 就拒收。
// 段尾還沒有結果的工具呼叫不算錯：剪刀自己那一則就是，Claude Code 接手時會補上中斷標記。
function verifyToolPairs(events) {
  const calls = new Set();
  for (const e of events) {
    const c = e.message?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (e.type === 'assistant' && b.type === 'tool_use' && b.id) calls.add(b.id);
      else if (e.type === 'user' && b.type === 'tool_result' && b.tool_use_id && !calls.has(b.tool_use_id)) {
        throw new Error('工具結果 ' + b.tool_use_id + '（事件 ' + e.uuid + '）在保留段裡找不到對應的工具呼叫');
      }
    }
  }
  return true;
}

// 自檢 3：記錄 forge_history 用於回滾（舊 jsonl 永遠不刪）
function recordHistory(oldSid, newSid) {
  let history = [];
  try { history = JSON.parse(fs.readFileSync(FORGE_HISTORY, 'utf-8')); } catch {}
  history.push({ old_sid: oldSid, new_sid: newSid, at: new Date().toISOString() });
  if (history.length > 50) history = history.slice(-50);
  fs.writeFileSync(FORGE_HISTORY, JSON.stringify(history, null, 2), 'utf-8');
}

function forge(fp, sid, retain = 100000, dry = false, squashChars = 0, injectFile = null, cutUuid = null) {
  console.log('📖 session: ' + sid);
  const all = loadJsonl(fp);
  const { convs, queued } = mergeQueuedPrompts(all);
  console.log('   事件: ' + all.length + ' 總 / ' + convs.length + ' 對話' + (queued.length ? '（含補回的插話 ' + queued.length + ' 則）' : ''));
  for (const q of queued) console.log('   💬 插話補回 第 ' + convs.indexOf(q) + ' 則 ' + q.uuid + '：' + userText(q).replace(/\s+/g, ' ').slice(0, 40));
  if (squashChars > 0) squashToolOutputs(convs, squashChars); // 必須先於 token 估算
  // 反向累加找 cut：acc 首次超過 retain 的位置
  let acc = 0, cut = 0, overRetain = false;
  for (let i = convs.length - 1; i >= 0; i--) { acc += estimateTokens(convs[i]); if (acc > retain) { cut = i + 1; overRetain = true; break; } }
  // 末 turn 自身就超 retain 時（squash 的末turn保護會造成），cut 會指到陣列外——clamp 回最後一格，
  // 讓掃描從末尾往回找真 user 邊界，而不是踩空。（26-09-08，霽野；實案：隧道收帳大工具塊）
  if (cut >= convs.length) cut = convs.length - 1;

  // 從 cut 雙向找最近的 real user msg boundary，選讓 kept tokens 更接近 retain 的方向
  // - forward (ks++): kept 更少（跳過 cut→下一 user 之間整段 assistant）
  // - backward (ks--): kept 更多（保留 cut 所在 turn 起點）
  // 只往前掃會在大 turn 場景損失嚴重（選 100k 只留 43k），所以取兩邊更接近的那個。
  let ks_fwd = cut;
  while (ks_fwd < convs.length && !isRealUserMsg(convs[ks_fwd])) ks_fwd++;
  let ks_back = cut;
  while (ks_back > 0 && !isRealUserMsg(convs[ks_back])) ks_back--;

  const t_back = convs.slice(ks_back).reduce((s, e) => s + estimateTokens(e), 0);
  const t_fwd = ks_fwd < convs.length ? convs.slice(ks_fwd).reduce((s, e) => s + estimateTokens(e), 0) : 0;

  let ks;
  if (ks_fwd >= convs.length) {
    ks = ks_back;
    console.warn('⚠️  forward-scan 越過末尾，用 backward (ks ' + ks_back + ')');
  } else if (!isRealUserMsg(convs[ks_back])) {
    ks = ks_fwd;
    console.warn('⚠️  backward-scan 未找到 real user，用 forward (ks ' + ks_fwd + ')');
  } else {
    const d_back = Math.abs(t_back - retain);
    const d_fwd = Math.abs(t_fwd - retain);
    ks = d_back <= d_fwd ? ks_back : ks_fwd;
  }
  console.log('   候選 boundary: backward ~' + t_back + ' tok vs forward ~' + t_fwd + ' tok (retain=' + retain + ') → 選 ' + (ks === ks_back ? 'backward' : 'forward'));
  const ks_pick = ks;
  // 指定切點／找不到切點（26-10-05 霽野）：
  // 她的話若都是在工作中插進來的（對話檔裡是 queue-operation，不是 user 行），這扇窗就沒有可以下刀的真人訊息。
  // 這時整扇保留等於沒剪，所以停下來，請用 --cut-at-uuid 指定從哪一則回合開頭的 user 訊息開始保留。
  if (cutUuid) {
    const idx = convs.findIndex(e => e.uuid === cutUuid);
    if (idx < 0) { console.error('❌ --cut-at-uuid：對話裡找不到這個事件 ' + cutUuid); process.exit(1); }
    const c = convs[idx].message?.content;
    const hasText = typeof c === 'string' ? !!c.trim() : (Array.isArray(c) && c.some(b => b.type === 'text' && b.text && b.text.trim()));
    const hasToolResult = Array.isArray(c) && c.some(b => b.type === 'tool_result');
    const userStart = convs[idx].type === 'user' && hasText && !hasToolResult;
    if (!userStart && !isAssistantTurnStart(convs, idx)) { console.error('❌ --cut-at-uuid：要指一個回合的開頭——有文字、而且不帶工具結果的 user 訊息，或一則助理回應的第一條事件'); process.exit(1); }
    ks = idx;
    console.log('📍 指定切點：從第 ' + idx + ' 則開始保留（共 ' + convs.length + ' 則）');
  } else if (!isRealUserMsg(convs[ks])) {
    // 退路（26-10-15 霽野 JY-261005-10）：整扇找不到真人訊息，改找離 cut 最近、而且保留段工具成對的助理回應開頭。
    // 一樣雙向掃、取 kept 更接近 retain 的那邊；先配對自檢再採用，免得切進回合中間還要到寫檔前才被擋。
    const a = assistantCuts(convs, cut);
    if (!a.okBack && !a.okFwd) {
      console.error('❌ 這扇窗裡找不到可以下刀的真人訊息（她的話可能都是在工作中插進來的），也找不到一則工具成對的助理回應開頭，整扇保留等於沒剪。');
      console.error('   用 --cut-at-uuid <一個回合開頭的 user 訊息、或一則助理回應第一條事件的 uuid> 指定從哪裡開始保留。');
      process.exit(1);
    }
    ks = (!a.okFwd || (a.okBack && Math.abs(a.ta_back - retain) <= Math.abs(a.ta_fwd - retain))) ? a.as_back : a.as_fwd;
    console.warn('⚠️  整扇沒有真人訊息，改切在一則助理回應的開頭（第 ' + ks + ' 則，~' + (ks === a.as_back ? a.ta_back : a.ta_fwd) + ' tok）');
  } else {
    // 真人訊息切點離 retain 太遠（26-12-12 承曦）：留下的量落在 retain 的 CUT_FIT_LO～CUT_FIT_HI 倍之外時，
    // 把離 cut 最近的兩個助理回應開頭（往前、往後各一，保留段工具成對）也拿來比，取留下的量最接近 retain 的；一樣近時用真人訊息。
    // 病根：她不在、整扇都是背景通知觸發的回合時，往後找不到真人訊息，往前退到很前面那一則，
    // 留下的量是 retain 的好幾倍，新窗一開就很滿。範圍內不動，切點跟只看真人訊息時一樣。
    // 整扇加起來都不到 retain（overRetain 為 false）時也不動：本來就留不滿，照舊從第一則真人訊息留，
    // 不為了湊近 retain 改切到更前面的助理回應、把新窗開頭換成程式補的便條。
    const t_user = ks === ks_back ? t_back : t_fwd;
    if (overRetain && (t_user < retain * CUT_FIT_LO || t_user > retain * CUT_FIT_HI)) {
      const a = assistantCuts(convs, cut);
      let best = null, d_best = Math.abs(t_user - retain);
      if (a.okBack && Math.abs(a.ta_back - retain) < d_best) { best = { ks: a.as_back, t: a.ta_back }; d_best = Math.abs(a.ta_back - retain); }
      if (a.okFwd && Math.abs(a.ta_fwd - retain) < d_best) { best = { ks: a.as_fwd, t: a.ta_fwd }; d_best = Math.abs(a.ta_fwd - retain); }
      if (best) {
        ks = best.ks;
        console.warn('⚠️  真人訊息切點會留 ~' + t_user + ' tok，在 retain=' + retain + ' 的 ' + CUT_FIT_LO + '～' + CUT_FIT_HI + ' 倍之外，改切在一則助理回應的開頭（第 ' + ks + ' 則，~' + best.t + ' tok）');
      }
      // 換過切點還在範圍外：多印一行，指出擋在候選之間最大的那一則（看演練輸出的人才知道為什麼留不準）。
      // 候選留下的量隨位置遞減；留得比 retain 多的候選裡最後一個、與留得比 retain 少的候選裡第一個，夾住的那一段就是跨不過去的地方。
      const t_final = best ? best.t : t_user;
      if (t_final < retain * CUT_FIT_LO || t_final > retain * CUT_FIT_HI) {
        const cands = [];
        if (isRealUserMsg(convs[ks_back])) cands.push({ i: ks_back, t: t_back });
        if (ks_fwd < convs.length) cands.push({ i: ks_fwd, t: t_fwd });
        if (a.okBack) cands.push({ i: a.as_back, t: a.ta_back });
        if (a.okFwd) cands.push({ i: a.as_fwd, t: a.ta_fwd });
        let lo = 0, hi = convs.length;
        for (const c of cands) { if (c.t > retain) lo = Math.max(lo, c.i); else hi = Math.min(hi, c.i); }
        let big = -1, bigT = -1;
        for (let i = lo; i < hi; i++) { const t = estimateTokens(convs[i]); if (t > bigT) { bigT = t; big = i; } }
        if (big >= 0) console.warn('ℹ️  留下的量仍在 retain 的 ' + CUT_FIT_LO + '～' + CUT_FIT_HI + ' 倍之外：候選切點之間最大的一則是第 ' + big + ' 則（~' + bigT + ' tok），切點跨不過它');
      }
    }
  }
  // 上面「候選 boundary … → 選 …」那行講的是真人訊息候選；之後又換了切點（助理回應開頭、指定切點）時，補一行講最後切在哪
  if (ks !== ks_pick) {
    const kind = (convs[ks].type === 'assistant' ? '助理回應開頭' : isRealUserMsg(convs[ks]) ? '真人訊息' : 'user 訊息') + (cutUuid ? '，指定的' : '');
    console.log('   最後切在第 ' + ks + ' 則（' + kind + '），留 ' + (convs.length - ks) + ' 則、~' + convs.slice(ks).reduce((s, e) => s + estimateTokens(e), 0) + ' tok');
  }
  // 切點是助理回應時，新檔第一條要補一則 user 訊息——API 規定對話得從 user 開始；
  // 帶 --inject 的話交接包就是那一則，沒帶就補一句程式便條（帶 <forge-handoff> 標記，下次剪不會被當真人訊息）。
  const assistantStart = convs[ks].type === 'assistant';
  const kept = convs.slice(ks);
  if (!kept.length) { console.error('❌ kept is empty (no real user message in conversation), aborting'); process.exit(1); }
  let tc = 0;
  for (const e of kept) if (e.type === 'assistant' && Array.isArray(e.message?.content)) tc += e.message.content.filter(b => b.type === 'thinking').length;
  console.log('✂️  保留: ' + kept.length + ' 條 (~' + kept.reduce((s, e) => s + estimateTokens(e), 0) + ' tok) | thinking: ' + tc);
  const ns = uuid4(); let pu = null;
  for (const e of kept) { e.sessionId = ns; e.parentUuid = pu; pu = e.uuid; }

  // 自檢 2（記憶體中驗證 parentUuid 鏈，寫檔前）
  try { verifyParentChain(kept); console.log('✅ parentUuid 鏈連貫'); }
  catch (e) { console.error('❌ parentUuid 驗證失敗: ' + e.message); process.exit(1); }
  // 自檢 2.5（寫檔前）：切點落在回合中間時，這裡會擋下來
  try { verifyToolPairs(kept); console.log('✅ 工具呼叫與結果成對'); }
  catch (e) { console.error('❌ 工具配對驗證失敗: ' + e.message + '。切點落在一個回合的中間；換一則回合開頭的訊息當切點（--cut-at-uuid）。'); process.exit(1); }

  // base64 sanitize：寫新 jsonl 前把 image block 的 base64 替換成 text 說明
  const imgCount = kept.reduce((n, e) => n + (Array.isArray(e.message?.content) ? e.message.content.filter(b => b.type === 'image' && b.source?.data).length : 0), 0);
  const sanitized = kept.map(sanitizeEvent);
  if (imgCount) console.log('🖼️  sanitize 了 ' + imgCount + ' 張圖（base64 替換為 text 佔位）');

  // 交接包注入：把 --inject 指定的檔案內容作為新 jsonl 的第一條 user 事件。
  // 讓新 session 睜眼的第一份讀物，是上一段自己親手寫的交接，不是斷崖。
  // 交接包怎麼寫、寫什麼，見 docs/DESIGN.md 的「交接包協議」。
  const prependUserNote = (body) => {
    const tmpl = sanitized.find(e => e.type === 'user') || sanitized[0];
    const inj = JSON.parse(JSON.stringify(tmpl));
    inj.type = 'user'; inj.isMeta = false; inj.uuid = uuid4(); inj.parentUuid = null;
    if (inj.timestamp) inj.timestamp = new Date().toISOString();
    // 切點是助理回應時，範本多半是一則工具結果 user 事件——它指向工具呼叫的兩個欄位不能帶到便條上（會指到便條後面的事件）
    delete inj.toolUseResult; delete inj.sourceToolAssistantUUID;
    inj.message = { role: 'user', content: [{ type: 'text', text: body }] };
    sanitized.unshift(inj);
    let puInj = null;
    for (const e of sanitized) { e.parentUuid = puInj; puInj = e.uuid; }
  };
  if (injectFile) {
    const injText = fs.readFileSync(injectFile, 'utf-8').trim();
    prependUserNote('<forge-handoff>\n（這不是對方發來的訊息——是過隧道前的你留下的交接包。讀完直接繼續，一切照舊。）\n\n'
      + injText + '\n</forge-handoff>');
    console.log('🎁 交接包注入: ' + injText.length + ' chars');
  } else if (assistantStart) {
    prependUserNote('<forge-handoff>\n（這不是對方發來的訊息——剪刀切在你一則回應的開頭，對話得從 user 開始，所以這一則是程式補的回合開頭。讀完直接繼續，一切照舊。）\n</forge-handoff>');
    console.log('📎 切點是助理回應，已補一則回合開頭的 user 便條');
  }

  if (dry) { console.log('🔍 dry-run — 新ID: ' + ns); return sanitized; }

  const newFp = path.join(path.dirname(fp), ns + '.jsonl');
  fs.writeFileSync(newFp, sanitized.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf-8');

  // 自檢 1：寫完後立即逐行 parse 驗證
  try { const ok = verifyParse(newFp); console.log('✅ JSONL parse 驗證: ' + ok + ' 行'); }
  catch (e) { console.error('❌ parse 驗證失敗: ' + e.message + '\n⚠️  刪除新檔案'); fs.unlinkSync(newFp); process.exit(1); }

  // 自檢 3：記錄 forge_history 用於回滾
  recordHistory(sid, ns);
  console.log('📝 已記錄 forge_history: ' + sid + ' -> ' + ns);
  console.log('📂 舊 jsonl 保留: ' + fp + ' (回滾用)');

  console.log('✅ 新ID: ' + ns + '\n🚀 claude --resume ' + ns);
}

if (require.main === module) {
  const args = process.argv.slice(2); let sid = null, ret = 100000, dry = false, squash = 0, inject = null, force = false, cutUuid = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--retain' && args[i + 1]) ret = parseInt(args[++i]);
    else if (args[i] === '--dry-run') dry = true;
    else if (args[i] === '--force') force = true;
    else if (args[i] === '--squash-tools') { squash = (args[i + 1] && /^\d+$/.test(args[i + 1])) ? parseInt(args[++i]) : 16000; }
    else if (args[i] === '--inject' && args[i + 1]) { inject = args[++i]; }
    else if (args[i] === '--cut-at-uuid' && args[i + 1]) { cutUuid = args[++i]; }
    else if (args[i] === '--skip-markers' && args[i + 1]) { SYNTHETIC_MARKERS = SYNTHETIC_MARKERS.concat(args[++i].split(',').map(s => s.trim()).filter(Boolean)); }
    else if (args[i] === '--help' || args[i] === '-h') {
      console.log('用法: node forge-reload.js [session-id] [--retain N] [--dry-run] [--squash-tools [chars]] [--inject file] [--skip-markers "a,b"] [--cut-at-uuid uuid] [--force]');
      console.log('詳見 README.md 與 docs/TUTORIAL.md。軍規第一條：先備份，再 forge。');
      process.exit(0);
    }
    else if (!args[i].startsWith('--')) sid = args[i];
  }
  let fp;
  if (sid) {
    fp = findSessionFile(sid);
    if (!fp) { console.error('❌ 在 ' + PROJECTS_ROOT + ' 的所有專案目錄裡都找不到 ' + sid + '.jsonl'); process.exit(1); }
  } else {
    const latest = findLatest();
    fp = latest.fp; sid = latest.sid;
  }
  // 26-09-03 攔「舊窗剪過再剪」：舊窗剪完後若被系統喚醒、照便籤又剪一次，會生出第二扇沒人接的新窗
  // （霽野 5.1 線實案：212b0254 一晚剪兩刀→三扇窗，她問「5.1 為什麼那麼多窗」）。程式攔，不靠記得。
  if (!dry && !force) {
    let history = [];
    try { history = JSON.parse(fs.readFileSync(FORGE_HISTORY, 'utf-8')); } catch {}
    const prior = history.filter(h => h.old_sid === sid);
    if (prior.length > 0) {
      const last = prior[prior.length - 1];
      console.error('⛔ 這扇窗已經剪過（' + last.at + ' → 新窗 ' + last.new_sid + '）。你多半是被喚醒的舊窗：不要再剪，去確認新窗有沒有接上；真要重剪加 --force。');
      process.exit(2);
    }
  }
  console.log('⚙️  retain: ' + ret + (squash ? ' | squash-tools: ' + squash : '') + (inject ? ' | inject: ' + inject : '') + (dry ? ' | DRY RUN' : '') + '\n');
  forge(fp, sid, ret, dry, squash, inject, cutUuid);
}
module.exports = { sanitizeEvent, forge, truncMid, squashToolOutputs, estimateTokens, verifyToolPairs, mergeQueuedPrompts, queuedUuid,
  isRealUserMsg, isAssistantTurnStart, getSkipMarkers, setSkipMarkers };
