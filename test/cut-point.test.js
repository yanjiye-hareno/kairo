// 切點規則的測試：剪刀下刀的位置，一定要是一個回合的開頭。
// 用法：node test/cut-point.test.js
// 全部走乾跑，而且不寫任何檔——假的對話內容直接餵給讀檔函式，唯讀環境也能跑。
//
// 為什麼要測這個：新 session 的歷史裡，每個工具結果都要找得到它前面的工具呼叫。
// 切點落在回合中間（工具呼叫與結果之間，或是一則同時帶著工具結果的訊息上），
// 結果留下來、呼叫被切掉，新 session 一開口 API 就拒收。
const fs = require('fs');
const path = require('path');
const F = require(path.join(__dirname, '..', 'forge-reload.js'));

const T = '2026-01-01T00:00:00.000Z';
// 工具結果的 user 事件在真檔上帶 toolUseResult／sourceToolAssistantUUID 兩欄（指向工具呼叫）；假資料也帶，驗便條不會把它們抄走
const user = (uuid, content) => Object.assign({ type: 'user', uuid, sessionId: 's', parentUuid: null, timestamp: T, message: { role: 'user', content } },
  Array.isArray(content) && content.some(b => b.type === 'tool_result') ? { toolUseResult: {}, sourceToolAssistantUUID: 'a-' + uuid } : {});
const asst = (uuid, content) => ({ type: 'assistant', uuid, sessionId: 's', parentUuid: null, timestamp: T, message: { role: 'assistant', content } });
// 同一次助理回應拆成多條事件時共用一個 message.id（Claude Code 的存法）；mid 用來標「這幾條是同一次回應」
const asstm = (uuid, mid, content) => ({ type: 'assistant', uuid, sessionId: 's', parentUuid: null, timestamp: T, message: { id: mid, role: 'assistant', content } });
const NOTE = '<forge-handoff>';
const use = (id) => ({ type: 'tool_use', id, name: 'Read', input: {} });
const res = (id) => ({ type: 'tool_result', tool_use_id: id, content: 'r' });
const txt = (t) => ({ type: 'text', text: t });

// cut：指定切點的 uuid；null＝讓剪刀自己找。expect：ok（剪得下去）／fail（要被擋下）
const cases = [
  { name: '正常回合開頭', cut: 'cut', expect: 'ok',
    rows: [user('u0', 'hi'), asst('a0', [txt('hello')]), user('cut', 'continue'), asst('a1', [txt('done')])] },
  { name: '切點那則同時帶工具結果與文字', cut: 'cut', expect: 'fail',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), user('cut', [res('t0'), txt('reminder')]), asst('a1', [txt('done')])] },
  { name: '切點在工具呼叫與結果之間', cut: 'cut', expect: 'fail',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), user('cut', 'interjected'), user('r0', [res('t0')]), asst('a1', [txt('done')])] },
  { name: '段尾有還沒結果的工具呼叫', cut: 'cut', expect: 'ok',
    rows: [user('u0', 'hi'), asst('a0', [txt('x')]), user('cut', 'go'), asst('a1', [use('t9')])] },
  { name: '保留段內呼叫與結果成對', cut: 'cut', expect: 'ok',
    rows: [user('u0', 'hi'), asst('a0', [txt('x')]), user('cut', 'go'), asst('a1', [use('t1')]), user('r1', [res('t1')]), asst('a2', [txt('done')])] },
  { name: '平行兩個呼叫、結果分兩則', cut: 'cut', expect: 'ok',
    rows: [user('u0', 'hi'), asst('a0', [txt('x')]), user('cut', 'go'), asst('a1', [use('t1')]), asst('a1b', [use('t2')]), user('r1', [res('t1')]), user('r2', [res('t2')]), asst('a2', [txt('done')])] },
  { name: '切點是純工具結果', cut: 'r0', expect: 'fail',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), user('r0', [res('t0')]), asst('a1', [txt('done')])] },
  { name: '切點指到助理回應的開頭', cut: 'a0', expect: 'ok', firstKept: 'a0',
    rows: [user('u0', 'hi'), asst('a0', [txt('x')]), user('u1', 'go'), asst('a1', [txt('done')])] },
  { name: '切點指到助理回應的中間（同一次回應的第二條）', cut: 'a0b', expect: 'fail',
    rows: [user('u0', 'hi'), asstm('a0', 'm1', [txt('x')]), asstm('a0b', 'm1', [use('t0')]), user('r0', [res('t0')]), asst('a1', [txt('done')])] },
  // 一次回應叫兩個工具時，對話檔是「呼叫、結果、呼叫、結果」交錯寫的：第二個呼叫前面是 user（工具結果），但它還是同一次回應的中間
  { name: '切點指到助理回應的中間（交錯寫的第二個工具呼叫）', cut: 'a0c', expect: 'fail',
    rows: [user('u0', 'hi'), asstm('a0', 'm1', [use('t0')]), user('r0', [res('t0')]), asstm('a0c', 'm1', [use('t1')]), user('r1', [res('t1')]), asst('a1', [txt('done')])] },
  { name: '切點的 uuid 不存在', cut: 'nope', expect: 'fail',
    rows: [user('u0', 'hi'), asst('a0', [txt('x')])] },
  { name: '不指定、有真人訊息', cut: null, expect: 'ok',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), user('r0', [res('t0')]), asst('a1', [txt('done')]), user('u1', 'next'), asst('a2', [txt('ok')])] },
  // 以下是「整扇一個長回合、沒有真人訊息」的退路：切在助理回應的開頭（26-10-15 JY-261005-10）。
  // firstKept：補完 user 便條後，保留段第一則該是哪個 uuid。retain：給小一點，讓 cut 落在回合中間。
  { name: '不指定、整扇沒有真人訊息：切在助理回應開頭', cut: null, expect: 'ok', firstKept: 'a0',
    rows: [asst('a0', [use('t0')]), user('r0', [res('t0')]), asst('a1', [txt('done')])] },
  { name: '沒真人訊息、cut 落在同一次回應的中間：退到那次回應的第一條', cut: null, expect: 'ok', retain: 100, firstKept: 'a1',
    rows: [asst('a0', [use('t0')]), user('r0', [res('t0')]), asstm('a1', 'm2', [{ type: 'thinking', thinking: 'x' }]), asstm('a1b', 'm2', [use('t1')]), user('r1', [res('t1')]), asst('a2', [txt('done')])] },
  { name: '沒真人訊息、最近的助理開頭後面有找不到呼叫的工具結果：跳過它', cut: null, expect: 'ok', retain: 100, firstKept: 'a0',
    rows: [asstm('a0', 'm1', [use('t0')]), asstm('a1', 'm2', [txt('x')]), user('r0', [res('t0')]), asstm('a2', 'm3', [txt('done')])] },
  { name: '沒真人訊息、唯一的助理開頭後面是找不到呼叫的工具結果：仍要擋下', cut: null, expect: 'fail',
    rows: [asst('a0', [txt('x')]), user('r0', [res('tX')])] },
];

// 假檔案：路徑以 FX: 開頭的，讀到的是上面的假對話；其他路徑照常讀。
const fake = new Map();
const realRead = fs.readFileSync;
fs.readFileSync = (p, ...rest) => (fake.has(String(p)) ? fake.get(String(p)) : realRead(p, ...rest));
const realWrite = fs.writeFileSync;
fs.writeFileSync = (p) => { throw new Error('乾跑不該寫檔：' + p); };

let allOk = true;
cases.forEach((c, i) => {
  const fp = 'FX:' + i;
  fake.set(fp, c.rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const keep = { exit: process.exit, log: console.log, error: console.error, warn: console.warn };
  const logs = [];
  console.log = console.error = console.warn = s => logs.push(String(s));
  process.exit = code => { throw new Error('EXIT ' + code); };
  let outcome = 'ok', out = null;
  try { out = F.forge(fp, 'sid', c.retain || 100000, true, 0, null, c.cut); }
  catch (e) { outcome = /^EXIT 1$/.test(e.message) ? 'fail' : 'crash: ' + e.message; }
  Object.assign(process, { exit: keep.exit }); console.log = keep.log; console.error = keep.error; console.warn = keep.warn;
  let pass = outcome === c.expect, detail = '';
  // 切在助理回應開頭時：新檔第一則要是補上的 user 便條（帶 <forge-handoff> 標記），第二則才是 firstKept
  if (pass && c.firstKept && out) {
    const head = out[0], isNote = head.type === 'user' && Array.isArray(head.message.content) && String(head.message.content[0].text).startsWith(NOTE);
    const clean = !('toolUseResult' in head) && !('sourceToolAssistantUUID' in head);
    pass = isNote && clean && !!out[1] && out[1].uuid === c.firstKept;
    detail = '｜第一則 ' + (isNote ? '便條→' + (out[1] && out[1].uuid) : head.uuid) + '（預期 便條→' + c.firstKept + '）' + (clean ? '' : '｜便條抄到工具結果欄位');
  }
  allOk = allOk && pass;
  const why = logs.filter(l => l.includes('❌')).map(l => l.replace(/\s+/g, ' ').slice(0, 64)).join(' / ');
  console.log((pass ? '[過]   ' : '[不過] ') + c.name + '：預期 ' + c.expect + '、實得 ' + outcome + detail + (why ? '｜' + why : ''));
});
fs.readFileSync = realRead; fs.writeFileSync = realWrite;
console.log('全部：' + (allOk ? '過' : '有不過') + '（' + cases.length + ' 例）');
process.exitCode = allOk ? 0 : 1;
