// 字數估算的測試：剪刀用 estimateTokens 算「從尾端往回留多少」。
// 用法：node test/estimate.test.js
// 係數是 2026-12 用 Claude 5 系列的實際用量量的：中日韓每字 1.2 token、其他每 1.8 個字一個 token；
// thinking 區塊照樣帶進新窗，但不算進估算；圖片每張、文件（PDF 這類 document 區塊）每份固定 2000；每則再加固定 25。
// 每一格的預期值都是手算寫死的——係數或算法被改掉時，這支要紅。
// 字數刻意挑成合計帶小數（例如 101 字 ×1.2 ＝121.2），免得浮點誤差剛好壓在整數上、進位結果跟著機器飄。
const path = require('path');
const F = require(path.join(__dirname, '..', 'forge-reload.js'));

const ev = (type, content) => ({ type, uuid: 'x', message: { role: type, content } });
const IMG = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(4000) } };
// 40000 個 base64 字元 ＝約 30000 bytes；照字數算會是兩萬多 token
const DOC = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'A'.repeat(40000) } };

const cases = [
  // 101 個中日韓字 ×1.2 ＝121.2 → 122，＋每則 25
  { name: '純中日韓（字串內容）', ev: ev('user', '中'.repeat(101)), want: 147 },
  // 181 個英數 ÷1.8 ＝100.56 → 101，＋25
  { name: '純英數（字串內容）', ev: ev('user', 'a'.repeat(181)), want: 126 },
  // 50 字 ×1.2 ＝60；91 字 ÷1.8 ＝50.56；合計 110.56 → 111，＋25
  { name: '中英混合（text 區塊）', ev: ev('assistant', [{ type: 'text', text: '字'.repeat(50) + 'b'.repeat(91) }]), want: 136 },
  // 不足一個 token 的零頭無條件進位：1 個英數 ÷1.8 → 1，＋25
  { name: '零頭進位', ev: ev('user', 'z'), want: 26 },
  // thinking 不算：只剩 text 的 11 個中日韓字 ＝13.2 → 14，＋25
  { name: 'thinking 不算進估算', ev: ev('assistant', [{ type: 'thinking', thinking: '想'.repeat(5000) + 'q'.repeat(5000) }, { type: 'text', text: '答'.repeat(11) }]), want: 39 },
  { name: '只有 thinking 的一則', ev: ev('assistant', [{ type: 'thinking', thinking: '想'.repeat(800) }]), want: 25 },
  // 頂層圖片 2000；文字 4 個中日韓字＋1 個英數 ＝5.36 → 6；＋25
  { name: '圖片照舊每張 2000', ev: ev('user', [IMG, { type: 'text', text: '看這張圖!' }]), want: 2031 },
  // 工具呼叫：算 input 的 JSON 字串。{"command":"ls -la"} 是 20 個英數 ÷1.8 ＝11.1 → 12，＋25
  { name: '工具呼叫算 input 的 JSON', ev: ev('assistant', [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls -la' } }]), want: 37 },
  // 工具結果：字串 35 個英數 ＝19.44；陣列裡的 text 30 個中日韓字 ＝36；合計 55.44 → 56；陣列裡的圖片 2000；＋25
  { name: '工具結果（字串、text、圖片）', ev: ev('user', [
      { type: 'tool_result', tool_use_id: 't', content: 'r'.repeat(35) },
      { type: 'tool_result', tool_use_id: 'u', content: [{ type: 'text', text: '果'.repeat(30) }, IMG] }]), want: 2081 },
  // 文件（PDF 這類 document 區塊，帶 base64）比照圖片：每份固定 2000，不照 base64 的字數算。
  // 工具結果裡：字串 35 個英數 ＝19.44 → 20；文件 2000；＋25
  { name: '工具結果裡的文件照固定量', ev: ev('user', [
      { type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'r'.repeat(35) }, DOC] }]), want: 2045 },
  // 訊息裡直接附的文件：2000；文字 4 個中日韓字＋1 個英數 ＝5.36 → 6；＋25
  { name: '訊息裡的文件照固定量', ev: ev('user', [DOC, { type: 'text', text: '看這份檔!' }]), want: 2031 },
];

let allOk = true;
let count = 0;
for (const c of cases) {
  const got = F.estimateTokens(c.ev);
  const ok = got === c.want;
  allOk = allOk && ok; count++;
  console.log((ok ? '[過]   ' : '[不過] ') + c.name + '：預期 ' + c.want + '、實得 ' + got);
}

// 寫新檔前清 base64、降採樣：文件跟圖片一樣換成一行佔位文字，寫明原本是一份文件、大約多大
const hasB64 = (x) => JSON.stringify(x).includes('A'.repeat(1000));
const placeholderOk = (b) => !!b && b.type === 'text' && /文件/.test(b.text) && /application\/pdf/.test(b.text) && /約 30000 bytes/.test(b.text);
const checks = [
  { name: '寫新檔時清掉訊息裡文件的 base64', run: () => { const s = F.sanitizeEvent(ev('user', [DOC, { type: 'text', text: 'x' }])); return !hasB64(s) && placeholderOk(s.message.content[0]); } },
  { name: '寫新檔時清掉工具結果裡文件的 base64', run: () => { const s = F.sanitizeEvent(ev('user', [{ type: 'tool_result', tool_use_id: 't', content: [DOC] }])); return !hasB64(s) && placeholderOk(s.message.content[0].content[0]); } },
  { name: '降採樣把工具結果裡的大文件換成佔位文字', run: () => {
      const convs = [ev('user', [{ type: 'tool_result', tool_use_id: 't', content: [DOC] }]), Object.assign(ev('user', '最後一則真人訊息'), { uuid: 'y' })];
      F.squashToolOutputs(convs, 16000);
      return !hasB64(convs[0]) && placeholderOk(convs[0].message.content[0].content[0]); } },
];
for (const c of checks) {
  let ok = false; try { ok = c.run(); } catch (e) { ok = false; }
  allOk = allOk && ok; count++;
  console.log((ok ? '[過]   ' : '[不過] ') + c.name);
}
console.log('全部：' + (allOk ? '過' : '有不過') + '（' + count + ' 例）');
process.exitCode = allOk ? 0 : 1;
