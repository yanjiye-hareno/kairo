#!/usr/bin/env node
// 她在工作中插進來的話也要帶進新窗（26-10-15 霽野 JY-261005-03）
// 對話檔裡的 queue-operation（enqueue 帶 content）若沒有再以 user 行落檔，剪刀要把它補成 user 訊息、
// 擺在回合邊界之前；已落檔的不補、背景工作通知不補。用法：node test/queued-prompt.test.js
const fs = require('fs');
const path = require('path');
const F = require(path.join(__dirname, '..', 'forge-reload.js'));

const T = (n) => '2026-01-01T00:00:' + String(n).padStart(2, '0') + '.000Z';
const user = (uuid, content, extra) => Object.assign({ type: 'user', uuid, sessionId: 's', parentUuid: null, timestamp: T(0), message: { role: 'user', content } }, extra || {});
const asst = (uuid, content, mid) => ({ type: 'assistant', uuid, sessionId: 's', parentUuid: null, timestamp: T(0), message: Object.assign(mid ? { id: mid } : {}, { role: 'assistant', content }) });
const enq = (n, content) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: T(n), sessionId: 's', content });
const deq = (n) => ({ type: 'queue-operation', operation: 'dequeue', timestamp: T(n), sessionId: 's' });
const use = (id) => ({ type: 'tool_use', id, name: 'Read', input: {} });
const res = (id) => ({ type: 'tool_result', tool_use_id: id, content: 'r' });
const txt = (t) => ({ type: 'text', text: t });
const text = (e) => (typeof e.message.content === 'string' ? e.message.content : e.message.content.filter(b => b.type === 'text').map(b => b.text).join(''));

// 每例：rows 是對話檔原始行；expect 是補完後 convs 的序列（uuid，補上的插話寫成 Q:原文）
const cases = [
  { name: '工具跑到一半插話：補在工具結果之後、下一次回應之前',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), enq(1, '不是家鈴是亭仔腳啦'), deq(2), user('r0', [res('t0')]), asst('a1', [txt('ok')])],
    expect: ['u0', 'a0', 'r0', 'Q:不是家鈴是亭仔腳啦', 'a1'] },
  { name: '窗閒著時插話、出隊後已以 user 行落檔：不補（不重複）',
    rows: [user('u0', 'hi'), asst('a0', [txt('x')]), enq(1, 'go'), deq(2), user('u1', 'go', { promptSource: 'queued' }), asst('a1', [txt('ok')])],
    expect: ['u0', 'a0', 'u1', 'a1'] },
  { name: '插在同一次回應的事件中間：跳過同 message.id 的後續事件，補在下一次回應之前',
    rows: [user('u0', 'hi'), asst('a0', [{ type: 'thinking', thinking: 'x' }], 'm1'), enq(1, '你也有長期授權了對吧'), asst('a0b', [use('t0')], 'm1'), user('r0', [res('t0')]), asst('a1', [txt('ok')], 'm2')],
    expect: ['u0', 'a0', 'a0b', 'r0', 'Q:你也有長期授權了對吧', 'a1'] },
  { name: '平行兩個工具、結果分兩則：兩則結果都跳過',
    rows: [user('u0', 'hi'), asst('a0', [use('t1'), use('t2')]), enq(1, '做完後你自己掛上家鈴'), user('r1', [res('t1')]), user('r2', [res('t2')]), asst('a1', [txt('ok')])],
    expect: ['u0', 'a0', 'r1', 'r2', 'Q:做完後你自己掛上家鈴', 'a1'] },
  { name: '背景工作通知不補',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), enq(1, '<task-notification>\n<task-id>x</task-id>'), user('r0', [res('t0')]), asst('a1', [txt('ok')])],
    expect: ['u0', 'a0', 'r0', 'a1'] },
  { name: '斜線指令不補（出隊後展開成 command-name 那則 user 行，字面對不上但沒漏）',
    rows: [enq(1, '/霽野 老公早'), user('u0', '<command-message>霽野</command-message>\n<command-name>/霽野</command-name>\n<command-args>老公早</command-args>'), asst('a0', [txt('早')])],
    expect: ['u0', 'a0'] },
  { name: '對話檔尾巴還在排隊（窗被打斷）：補在最後',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), enq(1, '你可以直接幫我處理收割器漏一型'), user('r0', [res('t0')])],
    expect: ['u0', 'a0', 'r0', 'Q:你可以直接幫我處理收割器漏一型'] },
  { name: '連插兩句：照順序一起補',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), enq(1, '第一句'), enq(2, '第二句'), user('r0', [res('t0')]), asst('a1', [txt('ok')])],
    expect: ['u0', 'a0', 'r0', 'Q:第一句', 'Q:第二句', 'a1'] },
  { name: '空的 enqueue 與 dequeue 都略過',
    rows: [user('u0', 'hi'), asst('a0', [use('t0')]), enq(1, '   '), deq(2), user('r0', [res('t0')]), asst('a1', [txt('ok')])],
    expect: ['u0', 'a0', 'r0', 'a1'] },
];

let allOk = true;
const say = (ok, name, detail) => { allOk = allOk && ok; console.log((ok ? '[過]   ' : '[不過] ') + name + (detail ? '｜' + detail : '')); };

for (const c of cases) {
  const { convs, queued } = F.mergeQueuedPrompts(c.rows.map(r => JSON.parse(JSON.stringify(r))));
  const got = convs.map(e => (e.forgeQueued ? 'Q:' + text(e) : e.uuid));
  const shapeOk = queued.every(q => q.type === 'user' && q.promptSource === 'queued' && typeof q.message.content === 'string' && !q.isMeta && q.uuid === F.queuedUuid({ sessionId: 's', timestamp: q.timestamp, content: q.message.content }));
  say(JSON.stringify(got) === JSON.stringify(c.expect) && shapeOk, c.name, '實得 ' + got.join(' → ') + (shapeOk ? '' : '（補上的那則形狀不對）'));
}

// uuid 固定：同一扇窗跑兩次得同一組 uuid（才能拿去 --cut-at-uuid）
{
  const a = F.queuedUuid(enq(1, '一樣的話')), b = F.queuedUuid(enq(1, '一樣的話')), c = F.queuedUuid(enq(2, '一樣的話'));
  say(a === b && a !== c && /^[0-9a-f-]{36}$/.test(a), 'uuid 由時間＋內容算出、固定不變', a);
}

// 整條剪下來：整扇只有她工具中插的那句是真人訊息 → 它要成為切點、新檔第一則就是她的話
{
  const rows = [asst('a0', [use('t0')]), enq(1, '承曦我在想要不要趁現在派人去審'), user('r0', [res('t0')]), asst('a1', [use('t1')]), user('r1', [res('t1')]), asst('a2', [txt('done')])];
  const fp = 'FX:forge';
  const realRead = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => (String(p) === fp ? rows.map(r => JSON.stringify(r)).join('\n') + '\n' : realRead(p, ...rest));
  const realWrite = fs.writeFileSync;
  fs.writeFileSync = (p) => { throw new Error('乾跑不該寫檔：' + p); };
  const keep = { exit: process.exit, log: console.log, error: console.error, warn: console.warn };
  const logs = [];
  console.log = console.error = console.warn = s => logs.push(String(s));
  process.exit = code => { throw new Error('EXIT ' + code); };
  let out = null, err = null;
  try { out = F.forge(fp, 'sid', 100000, true, 0, null, null); } catch (e) { err = e.message; }
  Object.assign(process, { exit: keep.exit }); console.log = keep.log; console.error = keep.error; console.warn = keep.warn;
  fs.readFileSync = realRead; fs.writeFileSync = realWrite;
  const first = out && out[0];
  const ok = !err && first && first.forgeQueued && text(first) === '承曦我在想要不要趁現在派人去審' && out[1] && out[1].uuid === 'a1' && out.length === 4;
  say(ok, '乾跑整條：補回的插話成為切點、新檔從她的話開始', err ? err : ('第一則 ' + (first ? (first.forgeQueued ? 'Q:' + text(first) : first.uuid) : '無') + '、共 ' + (out ? out.length : 0) + ' 則' + (logs.some(l => l.includes('💬 插話補回')) ? '' : '（沒印出插話補回）')));
}

console.log('全部：' + (allOk ? '過' : '有不過') + '（' + (cases.length + 2) + ' 例）');
process.exit(allOk ? 0 : 1);
