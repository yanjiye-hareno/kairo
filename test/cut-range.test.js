// 切點離 retain 太遠時的測試：真人訊息切點留下的估算量落在 retain 的 0.5～1.5 倍之外，
// 剪刀要把「助理回應的開頭（保留段工具成對）」也拿來比，取留下的量最接近 retain 的；一樣近時用真人訊息。
// 落在範圍內時，切點要跟原本的選法完全一樣。
// 用法：node test/cut-range.test.js
// 全部走乾跑，而且不寫任何檔——假的對話內容直接餵給讀檔函式，唯讀環境也能跑。
//
// 為什麼要測這個：使用者不在、整扇都是背景通知觸發的回合時，往後找不到真人訊息，
// 往前退到很前面那一則，留下的量會是 retain 的好幾倍，新窗一開就很滿。
const fs = require('fs');
const path = require('path');
const F = require(path.join(__dirname, '..', 'forge-reload.js'));

// 範圍寫死在這裡、不從程式讀：程式裡的常數被改掉時，這支要紅
const LO = 0.5, HI = 1.5;

const T0 = '2026-01-01T00:00:00.000Z';
const user = (uuid, content) => Object.assign({ type: 'user', uuid, sessionId: 's', parentUuid: null, timestamp: T0, message: { role: 'user', content } },
  Array.isArray(content) && content.some(b => b.type === 'tool_result') ? { toolUseResult: {}, sourceToolAssistantUUID: 'a-' + uuid } : {});
const asstm = (uuid, mid, content) => ({ type: 'assistant', uuid, sessionId: 's', parentUuid: null, timestamp: T0, message: { id: mid, role: 'assistant', content } });
const use = (id, input) => ({ type: 'tool_use', id, name: 'Read', input: input || {} });
const res = (id, content) => ({ type: 'tool_result', tool_use_id: id, content: content || 'r' });
const txt = (t) => ({ type: 'text', text: t });
const think = (t) => ({ type: 'thinking', thinking: t });
const NOTE = '<forge-handoff>';
// 系統塞進來、偽裝成 user 的訊息開頭（這幾個要靠 --skip-markers 才認得；<cross-session-message 是預設就認得的）
const EXTRA_MARKERS = ['<task-notification', '⏰ 現在台灣時間', 'SYSTEM NOTIFICATION'];
const SYS_HEADS = ['<task-notification>\n<task-id>x</task-id>', '⏰ 現在台灣時間 2026-01-01 08:00', 'SYSTEM NOTIFICATION: done', '<cross-session-message from="other">'];

// ── 假檔案：路徑以 FX: 開頭的，讀到的是假對話；其他路徑照常讀。寫檔一律丟錯。
const fake = new Map();
const realRead = fs.readFileSync;
const realWrite = fs.writeFileSync;
fs.readFileSync = (p, ...rest) => (fake.has(String(p)) ? fake.get(String(p)) : realRead(p, ...rest));
fs.writeFileSync = (p) => { throw new Error('乾跑不該寫檔：' + p); };
const savedMarkers = F.getSkipMarkers();
F.setSkipMarkers(savedMarkers.concat(EXTRA_MARKERS));

let fxN = 0;
const est = (convs, from) => convs.slice(from).reduce((s, e) => s + F.estimateTokens(e), 0);
const toConvs = (rows) => F.mergeQueuedPrompts(rows.map(r => JSON.parse(JSON.stringify(r)))).convs;
function pairsOk(evs) { try { F.verifyToolPairs(evs); return true; } catch { return false; } }

// 「一次助理回應的開頭」在這支測試裡自己判斷，不借用程式的 isAssistantTurnStart——程式的判斷被改壞時，對照組要跟著不同、測試才會紅。
// Claude Code 一次回應叫好幾個工具時，對話檔是「工具呼叫、結果、工具呼叫、結果」交錯寫的，這幾則共用同一個 message.id；
// 只有這個 id 在整份對話裡第一次出現的那一則才是開頭。沒有 id 的照舊看前一則：前一則不是助理就算開頭。
const firstSeen = new WeakMap();
function firstIdx(convs) {
  let m = firstSeen.get(convs);
  if (!m) { m = new Map(); convs.forEach((e, i) => { const id = e.type === 'assistant' && e.message && e.message.id; if (id && !m.has(id)) m.set(id, i); }); firstSeen.set(convs, m); }
  return m;
}
function turnStart(convs, i) {
  const e = convs[i];
  if (!e || e.type !== 'assistant' || e.isMeta) return false;
  const id = e.message && e.message.id;
  if (id) return firstIdx(convs).get(id) === i;
  const p = convs[i - 1];
  return !p || p.type !== 'assistant';
}
// 切點落在一次回應的中間：同一個 message.id 在切點前後都有
function midResponse(convs, ks) {
  const before = new Set();
  for (let i = 0; i < ks; i++) { const id = convs[i].type === 'assistant' && convs[i].message && convs[i].message.id; if (id) before.add(id); }
  for (let i = ks; i < convs.length; i++) { const id = convs[i].type === 'assistant' && convs[i].message && convs[i].message.id; if (id && before.has(id)) return true; }
  return false;
}
// 走迴廊的腳本從演練輸出抓這兩個數字（對話則數、保留則數）；新加的輸出行不能讓它抓錯
function parsedByCorridor(logs) {
  const all = logs.join('\n');
  const a = all.match(/事件:\s*\d+\s*總\s*\/\s*(\d+)\s*對話/), b = all.match(/保留:\s*(\d+)\s*條/);
  return { conv: a ? Number(a[1]) : -1, kept: b ? Number(b[1]) : -1 };
}

// 乾跑一次。回傳切點在原對話的第幾則（ks）、有沒有補便條、留下的估算量、印了什麼
function runForge(rows, retain, cutUuid) {
  const fp = 'FX:range:' + (fxN++);
  fake.set(fp, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const keep = { exit: process.exit, log: console.log, error: console.error, warn: console.warn };
  const logs = [];
  console.log = console.error = console.warn = s => logs.push(String(s));
  process.exit = code => { throw new Error('EXIT ' + code); };
  let out = null, err = null;
  try { out = F.forge(fp, 'sid', retain, true, 0, null, cutUuid || null); } catch (e) { err = e.message; }
  process.exit = keep.exit; console.log = keep.log; console.error = keep.error; console.warn = keep.warn;
  fake.delete(fp);
  const convs = toConvs(rows);
  const r = { out, err, logs, convs, ks: -1, note: false, kept: 0 };
  if (out && out.length) {
    const ids = new Set(convs.map(e => e.uuid));
    r.note = !ids.has(out[0].uuid);
    const first = r.note ? out[1] : out[0];
    r.ks = first ? convs.findIndex(e => e.uuid === first.uuid) : -1;
    if (r.ks >= 0) r.kept = est(convs, r.ks);
  }
  return r;
}

// 對照組：「改之前的選法＋同一把新尺」。
// 估算的尺這次也換了（係數、thinking 不算），所以不能拿改之前的程式直接比——兩邊的 cut 會落在不同位置。
// 這裡照改之前的真人訊息選法重寫一份（反向累加找 cut → 往前、往後找最近的真人訊息 → 取留下的量較接近 retain 的，一樣近取往前那個），
// 量尺用現在程式匯出的 estimateTokens／isRealUserMsg。範圍內的情況，新版切點要跟它完全一樣。
function refOldPick(convs, retain) {
  const n = convs.length;
  let acc = 0, cut = 0, over = false;
  for (let i = n - 1; i >= 0; i--) { acc += F.estimateTokens(convs[i]); if (acc > retain) { cut = i + 1; over = true; break; } }
  if (cut >= n) cut = n - 1;
  let f = cut; while (f < n && !F.isRealUserMsg(convs[f])) f++;
  let b = cut; while (b > 0 && !F.isRealUserMsg(convs[b])) b--;
  const tb = est(convs, b), tf = f < n ? est(convs, f) : 0;
  let ks;
  if (f >= n) ks = b;
  else if (!F.isRealUserMsg(convs[b])) ks = f;
  else ks = Math.abs(tb - retain) <= Math.abs(tf - retain) ? b : f;
  return { ks, real: F.isRealUserMsg(convs[ks]), t: est(convs, ks), back: b, fwd: f < n ? f : -1, tb, tf, cut, over };
}
// 範圍外的對照組：照規格另寫一份——真人訊息切點（上面選出的那個）、從 cut 往前與往後最近的
// 「助理回應開頭且保留段工具成對」，三個候選取留下的量最接近 retain 的；一樣近時順序是真人訊息、往前、往後。
// 整扇加起來不到 retain、或真人訊息切點在範圍內，就是 refOldPick 的答案。
function refNewPick(convs, retain) {
  const o = refOldPick(convs, retain);
  if (!o.real || !o.over || (o.t >= retain * LO && o.t <= retain * HI)) return { ks: o.ks, kind: 'user' };
  const n = convs.length;
  const ok = (i) => turnStart(convs, i) && pairsOk(convs.slice(i));
  let f = o.cut; while (f < n && !ok(f)) f++;
  let b = o.cut; while (b > 0 && !ok(b)) b--;
  const cands = [{ ks: o.ks, kind: 'user', d: Math.abs(o.t - retain) }];
  if (ok(b)) cands.push({ ks: b, kind: 'back', d: Math.abs(est(convs, b) - retain) });
  if (f < n) cands.push({ ks: f, kind: 'fwd', d: Math.abs(est(convs, f) - retain) });
  return cands.reduce((p, q) => (q.d < p.d ? q : p));
}

let allOk = true, count = 0;
const say = (ok, name, detail) => { count++; allOk = allOk && ok; console.log((ok ? '[過]   ' : '[不過] ') + name + (detail ? '｜' + detail : '')); };

// ── a. 回歸：固定種子造的各種對話
// 亂數（mulberry32，固定種子＝每次跑都一樣）
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const CJK = '的一是不了人我在有他這中大來上個到說們為子和你地出道也時年得就那要下以生會自著去之過家學對可她裡後小麼心多天而能好都然沒日起還發成事只作當想看文無開手用主行方又如前所本見經頭面公同三已老從動兩長知民樣現分將外但身些與高意進把法此實回理美點月明其種聲全工己話兒者向情部正名定女問力機給等幾很業最間新什打便位因重被走電';
const ASCII = 'abcdefghijklmnopqrstuvwxyz ABCDEFGHIJ0123456789{}[]":,./_-';
function genText(r, pc, n) {
  let s = '';
  for (let i = 0; i < n; i++) s += r() < pc ? CJK[Math.floor(r() * CJK.length)] : ASCII[Math.floor(r() * ASCII.length)];
  return s;
}
const size = (r) => Math.floor(10 + Math.pow(r(), 3) * 5000);
function genConv(seed) {
  const r = rng(seed);
  const rows = [];
  let id = 0;
  const pReal = [0.03, 0.15, 0.4, 0.8, 1][Math.floor(r() * 5)];   // 真人訊息的疏密
  const pc = r();                                                  // 中日韓字的比例
  const nTurns = 2 + Math.floor(r() * 25);
  const realFirst = r() < 0.7;                                    // 開頭一則一定是真人訊息
  for (let t = 0; t < nTurns; t++) {
    const isReal = (t === 0 && realFirst) || r() < pReal;
    if (isReal) rows.push(user('u' + (id++), genText(r, pc, size(r))));
    else rows.push(user('s' + (id++), SYS_HEADS[Math.floor(r() * SYS_HEADS.length)] + '\n' + genText(r, pc, size(r) >> 2)));
    if (r() < 0.1) rows.push(Object.assign(user('m' + (id++), genText(r, pc, 30)), { isMeta: true }));
    const steps = 1 + Math.floor(r() * 5);
    for (let s = 0; s < steps; s++) {
      const mid = 'msg' + (id++);
      if (r() < 0.5) rows.push(asstm('a' + (id++), mid, [think(genText(r, pc, size(r)))]));
      if (s === steps - 1) { rows.push(asstm('a' + (id++), mid, [txt(genText(r, pc, size(r) >> 1))])); continue; }
      if (r() < 0.5) rows.push(asstm('a' + (id++), mid, [txt(genText(r, pc, size(r) >> 2))]));
      const ids = [];
      const nUse = r() < 0.4 ? 2 + Math.floor(r() * 2) : 1;
      // 一次回應叫好幾個工具：有時先寫完所有呼叫再寫結果，有時「呼叫、結果、呼叫、結果」交錯寫（Claude Code 真檔常見的形狀，都共用同一個 message.id）
      const inter = nUse > 1 && r() < 0.6;
      for (let k = 0; k < nUse; k++) {
        const tid = 't' + (id++); ids.push(tid);
        rows.push(asstm('a' + (id++), mid, [use(tid, { file_path: genText(r, 0, 40), note: genText(r, pc, size(r) >> 3) })]));
        if (inter) rows.push(user('r' + (id++), [res(tid, genText(r, pc, size(r)))]));
      }
      if (!inter) for (const tid of ids) rows.push(user('r' + (id++), [res(tid, genText(r, pc, size(r)))]));
    }
  }
  return rows;
}
{
  let inRange = 0, outRange = 0, noReal = 0, same = 0, bad = [], improved = 0, interWin = 0, asstCut = 0, asstCutInter = 0;
  const kinds = { user: 0, back: 0, fwd: 0 };
  const N = 240;
  for (let seed = 1; seed <= N; seed++) {
    const rows = genConv(seed);
    const convs = toConvs(rows);
    const total = est(convs, 0);
    // 這份對話有沒有交錯形狀：同一個 message.id 的後續事件前面緊接著工具結果
    const inter = convs.some((e, i) => e.type === 'assistant' && !turnStart(convs, i) && convs[i - 1] && convs[i - 1].type === 'user');
    if (inter) interWin++;
    for (const frac of [0.07, 0.18, 0.33, 0.55, 0.85, 1.3]) {
      const retain = Math.max(200, Math.round(total * frac));
      const ref = refOldPick(convs, retain);
      const got = runForge(rows, retain, null);
      // 不管走哪條路，切點都不能落在一次回應的中間；切在助理回應時，要是那個 message.id 第一次出現的那一則
      if (!got.err && got.ks >= 0) {
        if (midResponse(convs, got.ks)) { bad.push('種子 ' + seed + ' retain ' + retain + '：切在一次回應的中間（第 ' + got.ks + ' 則）'); continue; }
        if (convs[got.ks].type === 'assistant') {
          asstCut++; if (inter) asstCutInter++;
          if (!turnStart(convs, got.ks)) { bad.push('種子 ' + seed + ' retain ' + retain + '：第 ' + got.ks + ' 則不是那個 message.id 第一次出現的那一則'); continue; }
        }
      }
      if (!ref.real) { noReal++; continue; }
      if (got.err || got.ks < 0) { bad.push('種子 ' + seed + ' retain ' + retain + '：' + (got.err || '找不到切點')); continue; }
      if (!pairsOk(got.out) || got.out[0].type !== 'user') { bad.push('種子 ' + seed + ' retain ' + retain + '：工具不成對或第一則不是 user'); continue; }
      if (ref.t >= retain * LO && ref.t <= retain * HI) {
        inRange++;
        if (got.ks === ref.ks && !got.note) same++;
        else bad.push('種子 ' + seed + ' retain ' + retain + '：範圍內，對照組切第 ' + ref.ks + ' 則、新版切第 ' + got.ks + ' 則');
      } else {
        outRange++;
        // 範圍外：新版留下的量至少要跟真人訊息切點一樣接近 retain，而且切點要跟照規格另寫的對照組一樣
        const want = refNewPick(convs, retain);
        kinds[want.kind]++;
        if (Math.abs(got.kept - retain) > Math.abs(ref.t - retain)) bad.push('種子 ' + seed + ' retain ' + retain + '：範圍外，新版留 ' + got.kept + '，比真人訊息切點的 ' + ref.t + ' 還遠');
        else if (got.ks !== want.ks || got.note !== (want.kind !== 'user')) bad.push('種子 ' + seed + ' retain ' + retain + '：範圍外，對照組切第 ' + want.ks + ' 則（' + want.kind + '）、新版切第 ' + got.ks + ' 則');
        else if (got.ks !== ref.ks) improved++;
      }
    }
  }
  say(bad.length === 0 && inRange >= 300 && outRange >= 100 && kinds.back >= 20 && kinds.fwd >= 20 && kinds.user >= 5 && interWin >= 60 && asstCutInter >= 30,
    'a. 回歸：' + N + ' 份造的對話 × 6 個 retain，範圍內的切點跟「舊選法＋新尺」完全一樣、範圍外跟規格對照組一樣、都不切在一次回應的中間',
    '範圍內 ' + inRange + '（一樣 ' + same + '）、範圍外 ' + outRange + '（改切助理回應 ' + improved + '：往前 ' + kinds.back + '、往後 ' + kinds.fwd + '；留在真人訊息 ' + kinds.user + '）、整扇沒真人訊息 ' + noReal
    + '、有交錯形狀的對話 ' + interWin + ' 份、切在助理回應 ' + asstCut + ' 次（其中交錯形狀 ' + asstCutInter + '）' + (bad.length ? '｜' + bad.slice(0, 3).join('；') + (bad.length > 3 ? '…共 ' + bad.length + ' 筆' : '') : ''));
}

// ── b. 她不在的長窗：開頭一則真人訊息，後面都是背景通知觸發的回合
function absentRows(nRounds) {
  const rows = [user('u0', '幫我把這批檔案跑完，我先去忙'), asstm('a0', 'm0', [txt('好，我開始跑。')])];
  for (let i = 1; i <= nRounds; i++) {
    rows.push(user('n' + i, '<task-notification>\n<task-id>job' + i + '</task-id>\n<status>completed</status>\n' + 'x'.repeat(120)));
    rows.push(asstm('a' + i, 'm' + i, [think('想一下下一步 '.repeat(40))]));
    rows.push(asstm('b' + i, 'm' + i, [txt('第 ' + i + ' 批完成，接著看結果。'), use('t' + i, { command: 'node run.js --batch ' + i })]));
    rows.push(user('r' + i, [res('t' + i, '結果 '.repeat(300) + 'ok '.repeat(200))]));
    rows.push(asstm('c' + i, 'mc' + i, [txt('這批沒問題，' + '記錄 '.repeat(80))]));
  }
  return rows;
}
for (const [nRounds, retain] of [[40, 5000], [60, 12000], [30, 3000]]) {
  const rows = absentRows(nRounds);
  const convs = toConvs(rows);
  const ref = refOldPick(convs, retain);
  const got = runForge(rows, retain, null);
  const inR = got.kept >= retain * LO && got.kept <= retain * HI;
  const firstUser = !!got.out && got.out[0].type === 'user';
  const said = got.logs.some(l => l.includes('助理回應') && l.includes(String(retain)) && l.includes(String(ref.t)));
  // 候選那行先印「→ 選 backward／forward」；之後改切在助理回應時，最後要有一行講清楚最後切在哪、留多少、哪一種切點
  const keptN = got.out ? got.out.length - (got.note ? 1 : 0) : -1;
  const iCand = got.logs.findIndex(l => l.includes('候選 boundary'));
  const iFinal = got.logs.findIndex(l => l.includes('最後切在第 ' + got.ks + ' 則') && l.includes('助理回應開頭') && l.includes('留 ' + keptN + ' 則') && l.includes('~' + got.kept + ' tok'));
  const told = iCand >= 0 && iFinal > iCand;
  const p = parsedByCorridor(got.logs);
  const parsed = p.conv === convs.length && p.kept === keptN;
  say(!got.err && inR && firstUser && pairsOk(got.out) && said && told && parsed,
    'b. 她不在的長窗（' + nRounds + ' 個通知回合、retain ' + retain + '）：留下的量落在 0.5～1.5 倍內',
    got.err ? got.err : ('真人訊息切點會留 ' + ref.t + '、新版留 ' + got.kept + '（第 ' + got.ks + ' 則起、' + (got.note ? '補了便條' : '沒補便條') + '）' + (said ? '' : '｜沒印出原因（真人訊息切點會留多少、retain）')
      + (told ? '' : '｜候選那行之後沒有講最後切在哪') + (parsed ? '' : '｜走迴廊抓到的則數不對（對話 ' + p.conv + '、保留 ' + p.kept + '）')));
}

// ── c. 留太少的那一邊：往後的真人訊息只留 retain 的兩成、往前的留三倍，中間有合格的助理回應開頭
{
  const rows = [user('ub', '從這裡開始做大改版' + '說明 '.repeat(400))];
  for (let i = 0; i < 6; i++) {
    rows.push(asstm('ma' + i, 'mm' + i, [think('計畫 '.repeat(50)), txt('動手第 ' + i + ' 步' + '。'.repeat(300))]));
    rows.push(asstm('mb' + i, 'mm' + i, [use('mt' + i, { file_path: 'src/' + i + '.js' })]));
    rows.push(user('mr' + i, [res('mt' + i, '內容 '.repeat(400))]));
  }
  rows.push(user('uf', '好'), asstm('af', 'mf', [txt('收到，' + '結論 '.repeat(250))]));
  const convs = toConvs(rows);
  const X = est(convs, convs.length - 2);              // 往後的真人訊息切點留下的量
  const retain = X * 5;                                // ＝留 retain 的兩成
  const ref = refOldPick(convs, retain);
  const backRatio = ref.tb / retain;
  const got = runForge(rows, retain, null);
  const isAsst = got.ks >= 0 && convs[got.ks].type === 'assistant';
  // 補上的便條：這條路前面其實有真人訊息，只是離太遠——便條不能寫「前面沒有真人訊息」
  const noteText = got.note ? JSON.stringify(got.out[0].message.content) : '';
  const noteOk = noteText.includes(NOTE) && !noteText.includes('前面沒有真人訊息');
  say(ref.real && ref.ks === ref.fwd && ref.t === X && backRatio > 2.5 && backRatio < 3.5 && !got.err && isAsst && got.note && pairsOk(got.out)
      && got.kept >= retain * LO && got.kept <= retain * HI && noteOk,
    'c. 往後只留兩成、往前留三倍：改切在中間的助理回應開頭',
    '往後 ' + X + '、往前 ' + ref.tb + '（' + backRatio.toFixed(2) + ' 倍）、retain ' + retain + ' → 新版第 ' + got.ks + ' 則（' + (isAsst ? '助理回應' : '不是助理回應') + '）留 ' + got.kept
    + (noteOk ? '' : '｜便條寫法不對（兩種情況都要說得通）') + (got.err ? '｜' + got.err : ''));

  // e-1. 一樣的對話帶 --cut-at-uuid：照指定的切
  const g2 = runForge(rows, retain, 'ub');
  say(!g2.err && g2.ks === 0 && !g2.note, 'e. 範圍外也照 --cut-at-uuid 切', '新版第 ' + g2.ks + ' 則' + (g2.err ? '｜' + g2.err : ''));
}

// ── 往前的真人訊息留不到兩倍（1.5～3 倍之間）也算範圍外：改切在助理回應開頭
{
  const rows = [user('u0', '開頭說明 '.repeat(250)), asstm('a0', 'm0', [txt('長回覆 '.repeat(330))])];
  const convs = toConvs(rows);
  const retain = Math.round(est(convs, 1) * 1.1);
  const t = est(convs, 0);
  const got = runForge(rows, retain, null);
  say(t > retain * HI && t < retain * 2 && !got.err && got.ks === 1 && got.note, '真人訊息留 1.5～2 倍：改切在助理回應開頭',
    '真人訊息留 ' + t + '（' + (t / retain).toFixed(2) + ' 倍）、retain ' + retain + ' → 新版第 ' + got.ks + ' 則' + (got.err ? '｜' + got.err : ''));
}

// ── d. 範圍外、但沒有任何合格的助理回應開頭：退回真人訊息切點，不丟錯
{
  // d-1：唯一的助理回應開頭後面有一則找不到呼叫的工具結果，保留段不成對 → 不合格；往後只有最後一則真人訊息。
  // 這個不合格的候選刻意比真人訊息切點更接近 retain：少了工具成對的檢查就會選到它（然後寫檔前被擋下、丟錯）
  const rows = [asstm('a0', 'm0', [txt('大段工作紀錄 '.repeat(780))]), user('r0', [res('tX', 'r')]), user('u1', '在嗎')];
  const c1 = toConvs(rows);
  const closer = Math.abs(est(c1, 0) - 5000) < Math.abs(est(c1, 2) - 5000) && est(c1, 0) > 5000;
  const got = runForge(rows, 5000, null);
  say(closer && !got.err && got.ks === 2 && !got.note, 'd. 範圍外、唯一的助理回應開頭工具不成對（而且比較近）：留在真人訊息',
    '助理回應開頭留 ' + est(c1, 0) + '、真人訊息留 ' + est(c1, 2) + '、retain 5000 → 新版第 ' + got.ks + ' 則' + (got.err ? '｜' + got.err : ''));
  // d-2：整扇沒有助理回應
  const rows2 = [user('u0', '貼一大段 '.repeat(5000)), user('u1', '這是重點')];
  const g2 = runForge(rows2, 5000, null);
  say(!g2.err && g2.ks === 1 && !g2.note, 'd. 範圍外、整扇沒有助理回應：留在真人訊息', '新版第 ' + g2.ks + ' 則' + (g2.err ? '｜' + g2.err : ''));
  // d-3：對話整扇比 retain 小很多（範圍外偏少），助理回應開頭只會留更少：留在真人訊息
  const rows3 = [user('u0', 'hi'), asstm('a0', 'm0', [use('t0')]), user('r0', [res('t0')]), asstm('a1', 'm1', [txt('done')])];
  const g3 = runForge(rows3, 100000, null);
  say(!g3.err && g3.ks === 0 && !g3.note, 'd. 整扇比 retain 小很多：照舊從第一則真人訊息留', '新版第 ' + g3.ks + ' 則' + (g3.err ? '｜' + g3.err : ''));
  // d-4：整扇比 retain 小、最前面是助理回應開頭（留得比真人訊息多、更接近 retain）：也照舊從第一則真人訊息留
  const rows4 = [asstm('a0', 'm0', [use('t0')]), user('r0', [res('t0', '輸出 '.repeat(500))]), user('u1', '接著做'), asstm('a1', 'm1', [txt('好')])];
  const g4 = runForge(rows4, 100000, null);
  say(!g4.err && g4.ks === 2 && !g4.note, 'd. 整扇比 retain 小、最前面是助理回應開頭：不改切到它', '新版第 ' + g4.ks + ' 則' + (g4.err ? '｜' + g4.err : ''));
}

// ── 往後找不到真人訊息時，「往後」那一邊不算候選（不會變成一則都不留）
{
  const rows = [user('u0', '開始'), asstm('a0', 'm0', [txt('長篇 '.repeat(12000))])];
  const got = runForge(rows, 3000, null);
  say(!got.err && got.out && got.out.length >= 1 && got.ks >= 0, '往後找不到真人訊息：不把「一則都不留」當候選', '新版第 ' + got.ks + ' 則、共 ' + (got.out ? got.out.length : 0) + ' 則' + (got.err ? '｜' + got.err : ''));
}

// ── 一樣近時用真人訊息：真人訊息切點跟往前的助理回應開頭離 retain 一樣遠
{
  const rows = [user('ub', '前情 '.repeat(1500)), asstm('ax', 'mx', [txt('中段 '.repeat(1800))]), user('uf', '下一步'), asstm('af', 'mf', [txt('好 '.repeat(100))])];
  const convs = toConvs(rows);
  const X = est(convs, 2), Y = est(convs, 1);          // 真人訊息（往後）留 X、助理回應開頭留 Y
  const retain = (X + Y) / 2;                          // 兩邊離 retain 一樣遠
  const ref = refOldPick(convs, retain);
  const got = runForge(rows, retain, null);
  say(ref.ks === 2 && X < retain * LO && !got.err && got.ks === 2 && !got.note, '一樣近時用真人訊息',
    '真人訊息留 ' + X + '、助理回應留 ' + Y + '、retain ' + retain + ' → 新版第 ' + got.ks + ' 則' + (got.err ? '｜' + got.err : ''));
}

// ── 一樣近時用真人訊息（往後那邊）：往後的助理回應開頭跟真人訊息切點離 retain 一樣遠，往前沒有助理回應開頭
{
  // 真人訊息在第 0 則；第 1、2 則是系統塞的 user 訊息（不當切點）；第 3 則是唯一的助理回應開頭。
  // retain＝(真人訊息留的量＋助理回應留的量)÷2：真人訊息多留的、助理回應少留的一樣多
  let rows = null, X = 0, Y = 0, cut = -1;
  for (let pad = 0; pad < 40; pad++) {
    rows = [user('u0', '開始'), user('s1', '<task-notification>\n' + '背景結果 '.repeat(500)), user('s2', '<task-notification>\n' + 'p'.repeat(pad) + '短'),
      asstm('a3', 'm3', [txt('看完了 '.repeat(120))])];
    const c = toConvs(rows);
    X = est(c, 0); Y = est(c, 3);
    if ((X + Y) % 2 === 0) { const r0 = refOldPick(c, (X + Y) / 2); cut = r0.cut; break; }
  }
  const retain = (X + Y) / 2;
  const got = runForge(rows, retain, null);
  say((X + Y) % 2 === 0 && cut === 2 && X > retain * HI && X - retain === retain - Y && !got.err && got.ks === 0 && !got.note,
    '一樣近時用真人訊息（往後的助理回應開頭）',
    '真人訊息留 ' + X + '、往後的助理回應留 ' + Y + '、retain ' + retain + '、cut 第 ' + cut + ' 則 → 新版第 ' + got.ks + ' 則' + (got.err ? '｜' + got.err : ''));
}

// ── 範圍含邊界：剛好 0.5 倍、剛好 1.5 倍都算範圍內，不換切點（旁邊明明有更接近的助理回應開頭）
{
  // 真人訊息切點在第 0 則；第 1 則是助理回應開頭，留的量更接近 retain
  const mk = (pad) => [user('u0', '開場' + 'p'.repeat(pad) + '說明 '.repeat(600)), asstm('a0', 'm0', [txt('回覆 '.repeat(500))]), asstm('a1', 'm1', [txt('再補 '.repeat(500))])];
  // 上界：retain＝t÷1.5；把 t 調成 3 的倍數，1.5 × retain 才剛好等於 t
  let rows = null, t = 0;
  for (let pad = 0; pad < 20; pad++) { rows = mk(pad); t = est(toConvs(rows), 0); if (t % 3 === 0) break; }
  const rHi = t * 2 / 3;
  const gHi = runForge(rows, rHi, null);
  say(t % 3 === 0 && !gHi.err && gHi.ks === 0 && !gHi.note, '範圍含邊界：剛好 1.5 倍', '真人訊息留 ' + t + '、retain ' + rHi + ' → 新版第 ' + gHi.ks + ' 則' + (gHi.err ? '｜' + gHi.err : ''));
  // 下界：retain＝真人訊息切點留的量 ×2（剛好 0.5 倍）；往前那則助理回應開頭留的量更接近 retain，也不換。
  // 整扇要大於 retain——不然是「整扇不到 retain 不換」那條擋住的，測不到邊界
  const rows2 = [asstm('a0', 'm0', [txt('前段 '.repeat(450))]), user('u1', '接著'), asstm('a1', 'm1', [txt('收尾 '.repeat(300))])];
  const c2 = toConvs(rows2);
  const tu = est(c2, 1);                               // 真人訊息切點（第 1 則）留的量
  const rLo = tu * 2;                                  // 剛好 0.5 倍
  const ta = est(c2, 0);                               // 第 0 則助理回應開頭留的量（＝整扇），比 tu 更接近 rLo
  const gLo = runForge(rows2, rLo, null);
  say(ta > rLo && Math.abs(ta - rLo) < Math.abs(tu - rLo) && !gLo.err && gLo.ks === 1 && !gLo.note, '範圍含邊界：剛好 0.5 倍（整扇大於 retain）',
    '真人訊息留 ' + tu + '、助理回應留 ' + ta + '（整扇）、retain ' + rLo + ' → 新版第 ' + gLo.ks + ' 則' + (gLo.err ? '｜' + gLo.err : ''));
}

// ── e. 整扇沒有真人訊息：照舊切在助理回應開頭（跟原本的退路一樣）
{
  const rows = [];
  for (let i = 0; i < 12; i++) {
    rows.push(asstm('a' + i, 'm' + i, [txt('進度 '.repeat(400)), use('t' + i)]));
    rows.push(user('r' + i, [res('t' + i, '輸出 '.repeat(600))]));
  }
  rows.push(asstm('z', 'mz', [txt('完成')]));
  const convs = toConvs(rows);
  const retain = Math.round(est(convs, 0) * 0.4);
  // 原本的退路：從 cut 往前、往後找助理回應開頭（保留段工具成對），取較接近 retain 的，一樣近取往前
  let acc = 0, cut = 0;
  for (let i = convs.length - 1; i >= 0; i--) { acc += F.estimateTokens(convs[i]); if (acc > retain) { cut = i + 1; break; } }
  const ok = (i) => turnStart(convs, i) && pairsOk(convs.slice(i));
  let f = cut; while (f < convs.length && !ok(f)) f++;
  let b = cut; while (b > 0 && !ok(b)) b--;
  const okB = ok(b), okF = f < convs.length;
  const want = (!okF || (okB && Math.abs(est(convs, b) - retain) <= Math.abs(est(convs, f) - retain))) ? b : f;
  const got = runForge(rows, retain, null);
  say(!got.err && got.ks === want && got.note, 'e. 整扇沒有真人訊息：照原本的退路切', '應切第 ' + want + ' 則、新版第 ' + got.ks + ' 則' + (got.err ? '｜' + got.err : ''));
}

// ── h. 一次回應叫好幾個工具、「呼叫、結果、呼叫、結果」交錯寫：切點不能落在這次回應的中間
// 每個回合：thinking、三個工具呼叫各接一則結果（這七則共用同一個 message.id），再一則收尾文字（新的 message.id）
function interRows(nRounds, withReal) {
  const rows = withReal ? [user('u0', '幫我把這批檔案跑完，我先去忙'), asstm('a0', 'm0', [txt('好，我開始跑。')])] : [];
  for (let i = 1; i <= nRounds; i++) {
    if (withReal) rows.push(user('n' + i, '<task-notification>\n<task-id>job' + i + '</task-id>\n' + 'x'.repeat(80)));
    rows.push(asstm('h' + i, 'm' + i, [think('想一下 '.repeat(30))]));
    for (let k = 0; k < 3; k++) {
      rows.push(asstm('b' + i + '_' + k, 'm' + i, [use('t' + i + '_' + k, { command: 'node step.js ' + i + ' ' + k + ' ' + 'arg '.repeat(40 + 70 * k) })]));
      rows.push(user('r' + i + '_' + k, [res('t' + i + '_' + k, '輸出 '.repeat(60 + 90 * k))]));
    }
    rows.push(asstm('c' + i, 'mc' + i, [txt('第 ' + i + ' 批好了，' + '記錄 '.repeat(30))]));
  }
  return rows;
}
for (const withReal of [true, false]) {
  const rows = interRows(30, withReal);
  const convs = toConvs(rows);
  const total = est(convs, 0);
  let runs = 0, asst = 0, bad = [];
  for (let k = 1; k <= 60; k++) {
    const retain = Math.round(total * k / 100);
    const got = runForge(rows, retain, null);
    runs++;
    if (got.err || got.ks < 0) { bad.push('retain ' + retain + '：' + (got.err || '找不到切點')); continue; }
    if (!pairsOk(got.out) || got.out[0].type !== 'user') { bad.push('retain ' + retain + '：工具不成對或第一則不是 user'); continue; }
    if (midResponse(convs, got.ks)) { bad.push('retain ' + retain + '：切在第 ' + got.ks + ' 則（' + convs[got.ks].uuid + '），是一次回應的中間'); continue; }
    if (convs[got.ks].type === 'assistant') {
      asst++;
      const id = convs[got.ks].message.id;
      if (convs.findIndex(e => e.type === 'assistant' && e.message && e.message.id === id) !== got.ks) bad.push('retain ' + retain + '：第 ' + got.ks + ' 則不是 ' + id + ' 第一次出現的那一則');
    }
  }
  say(bad.length === 0 && asst >= 20,
    'h. 交錯形狀的回應（' + (withReal ? '開頭有真人訊息、換切點那條路' : '整扇沒有真人訊息、原本的退路') + '）：切在助理回應時落在那個 message.id 第一次出現的那一則',
    runs + ' 個 retain、切在助理回應 ' + asst + ' 次' + (bad.length ? '｜' + bad.slice(0, 3).join('；') + (bad.length > 3 ? '…共 ' + bad.length + ' 筆' : '') : ''));
}
{
  // --cut-at-uuid 指到回應中間（第 2 個工具呼叫，它前面緊接著第 1 個工具的結果）：照原本那句錯誤訊息拒絕；指到回應的第一則照切
  const rows = interRows(3, true);
  const g1 = runForge(rows, 100000, 'b2_1');
  const refused = !!g1.err && g1.logs.some(l => l.includes('--cut-at-uuid：要指一個回合的開頭'));
  const g2 = runForge(rows, 100000, 'h2');
  say(refused && !g2.err && g2.note && g2.out[1].uuid === 'h2', 'h. --cut-at-uuid 指到回應中間要拒絕、指到回應第一則照切',
    '指中間：' + (refused ? '拒絕' : '沒拒絕') + '；指第一則：' + (g2.err ? g2.err : '從 ' + (g2.out[1] && g2.out[1].uuid) + ' 起'));
}

// ── m. PDF 這類文件（document 區塊）：估算給固定量，不讓整串 base64 撐住切點；寫新檔時 base64 換成佔位文字
{
  const DOC = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x'.repeat(50000) } };
  const rows = [user('u0', '讀完這份文件，接著跑一輪')];
  for (let i = 1; i <= 12; i++) {
    rows.push(user('n' + i, '<task-notification>\n<task-id>j' + i + '</task-id>'));
    rows.push(asstm('a' + i, 'm' + i, [txt('第 ' + i + ' 步 ' + '進度 '.repeat(150))]));
  }
  rows.push(asstm('ad', 'md', [use('td', { file_path: 'spec.pdf' })]), user('rd', [res('td', [txt('pdf'), DOC])]), asstm('az', 'mz', [txt('讀完了，' + '重點 '.repeat(40))]));
  const retain = 3000;
  const got = runForge(rows, retain, null);
  const inR = got.kept >= retain * LO && got.kept <= retain * HI;
  const clean = !!got.out && !JSON.stringify(got.out).includes('JVBERi0xJVBERi0x');
  say(!got.err && inR && clean && pairsOk(got.out), 'm. 文件不撐住切點、寫新檔時 base64 換成佔位文字',
    got.err ? got.err : ('留 ' + got.kept + '（retain ' + retain + '）、第 ' + got.ks + ' 則起' + (clean ? '' : '｜新檔裡還有 base64')));
}
{
  // 換過切點仍在範圍外：多印一行，指出擋在候選之間最大的那一則是第幾則、估多少
  const rows = [user('u0', '開始'), asstm('a0', 'm0', [txt('超長的一段 '.repeat(2000))]), asstm('a1', 'm1', [txt('收尾 '.repeat(60))])];
  const convs = toConvs(rows);
  const big = F.estimateTokens(convs[1]);
  const retain = 3000;
  const got = runForge(rows, retain, null);
  const outside = got.kept < retain * LO || got.kept > retain * HI;
  const hint = got.logs.some(l => l.includes('最大的一則是第 1 則') && l.includes('~' + big + ' tok'));
  say(!got.err && outside && hint, 'm. 換過切點仍在範圍外：印出擋在候選之間最大的那一則',
    '留 ' + got.kept + '（retain ' + retain + '）' + (hint ? '' : '｜沒印出第 1 則（~' + big + ' tok）'));
}

fs.readFileSync = realRead; fs.writeFileSync = realWrite;
F.setSkipMarkers(savedMarkers);
console.log('全部：' + (allOk ? '過' : '有不過') + '（' + count + ' 例）');
process.exitCode = allOk ? 0 : 1;
