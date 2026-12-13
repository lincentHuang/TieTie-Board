/**
 * LINE 機器人（api/line-webhook.ts）的測試：
 *   node scripts/test-line-bot.ts            只測訊息怎麼解讀（純函式）
 *   先 npm run emulators，再
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/test-line-bot.ts
 *                                            連 Firestore 模擬器，從簽章、綁定、記公告、按按鈕整套跑一次
 *                                            （LINE、Expo 推播的 API 用假的 fetch 攔下來）
 */
import { createHmac, generateKeyPairSync } from 'node:crypto';
import assert from 'node:assert/strict';

process.env.TZ = 'Asia/Taipei';

// node 直接跑 TypeScript 要寫副檔名，tsc 不接受，所以路徑放變數裡、型別另外標
const webhookPath = '../api/line-webhook.ts';
const bot: typeof import('../api/line-webhook') = await import(webhookPath);
const { readCommand, whenOf, whenLabel, titleOf } = bot;

// 2026-12-13（日）10:00 台灣時間
const NOW = new Date(2026, 11, 13, 10, 0).getTime();

assert.deepEqual(readCommand('公告 12/20 下午3點 家長會', NOW), { action: 'save', kind: 'important', text: '12/20 下午3點 家長會' });
assert.deepEqual(readCommand('【緊急公告】明天停水', NOW), { action: 'save', kind: 'urgent', text: '明天停水' });
assert.deepEqual(readCommand('公告：記得帶便當', NOW), { action: 'save', kind: 'important', text: '記得帶便當' });
assert.deepEqual(readCommand('記事 買牛奶', NOW), { action: 'save', kind: 'note', text: '買牛奶' });
assert.deepEqual(readCommand('#公告 週五大掃除', NOW), { action: 'save', kind: 'important', text: '週五大掃除' });
assert.equal(readCommand('公告', NOW), null, '只有開頭沒有內容');
assert.deepEqual(readCommand('公告', NOW, true), { action: 'save', kind: 'important', text: '' }, '回覆照片只寫「公告」');
assert.equal(readCommand('公告欄怎麼用', NOW), null, '「公告欄」「記事本」不是開頭');
assert.equal(readCommand('記事本放哪', NOW), null);
assert.deepEqual(readCommand('12月20號要繳學費', NOW), { action: 'ask', text: '12月20號要繳學費' });
assert.equal(readCommand('下午要去買菜', NOW), null, '只有時間沒有日期：閒聊，不問');
assert.equal(readCommand('好喔', NOW), null);
assert.equal(readCommand('哈哈哈哈哈', NOW), null);

const w = whenOf('12/20 下午3點 家長會', NOW);
assert.equal(whenLabel(w.dueAt, w.endAt), '12/20（日）15:00');
const r = whenOf('週三 下午2點到4點 開會', NOW);
assert.equal(whenLabel(r.dueAt, r.endAt), '12/16（三）14:00～16:00');
const d = whenOf('明天停水', NOW);
assert.equal(whenLabel(d.dueAt, d.endAt), '12/14（一）09:00', '只有日期：早上 9 點');
assert.deepEqual(whenOf('記得帶便當', NOW), { dueAt: null, endAt: null });
assert.equal(titleOf('# 家長會\n下午三點'), '家長會');
assert.equal(titleOf('**重要** 繳費'), '重要 繳費');
console.log('✓ 訊息解讀');

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.log('（沒設 FIRESTORE_EMULATOR_HOST，略過模擬器整套測試）');
  process.exit(0);
}

// ───────────── 連模擬器整套跑 ─────────────
const { getFirestore } = await import('firebase-admin/firestore');
const { getApps } = await import('firebase-admin/app');

const SECRET = 'test-secret';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
process.env.LINE_BOT_CHANNEL_SECRET = SECRET;
process.env.LINE_BOT_ACCESS_TOKEN = 'test-token';
process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'demo-bulletin', client_email: 'test@demo-bulletin.iam.gserviceaccount.com', private_key: privateKey });

// LINE / Expo 的 API：記下送了什麼
const replies: { text: string; quick: string[] }[] = [];
const pushes: unknown[] = [];
const realFetch = globalThis.fetch;
// 群組裡傳過的照片（訊息 ID 111）：一張很大的照片，記下來要縮到 720
const sharp = (await import('sharp')).default;
const bigPhoto = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: '#3366CC' } }).jpeg().toBuffer();
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes('api.line.me/v2/bot/message/reply')) {
    const body = JSON.parse(String(init?.body));
    const m = body.messages[0];
    replies.push({ text: m.text, quick: (m.quickReply?.items ?? []).map((i: { action: { data: string } }) => i.action.data) });
    return Response.json({});
  }
  if (url.includes('api.line.me/v2/bot/group/')) return Response.json({ displayName: '阿姨' });
  if (url === 'https://api-data.line.me/v2/bot/message/111/content') {
    return new Response(new Uint8Array(bigPhoto), { headers: { 'content-type': 'image/jpeg' } });
  }
  if (url.startsWith('https://api-data.line.me/')) return Response.json({ message: 'Not found' }, { status: 404 });
  if (url.includes('exp.host')) {
    pushes.push(...JSON.parse(String(init?.body)));
    return Response.json({ data: [] });
  }
  return realFetch(input, init);
}) as typeof fetch;

const send = async (events: unknown[], signature?: string) => {
  const raw = JSON.stringify({ events });
  const sig = signature ?? createHmac('sha256', SECRET).update(raw).digest('base64');
  return bot.POST(new Request('http://localhost/api/line-webhook', { method: 'POST', body: raw, headers: { 'x-line-signature': sig } }));
};
const textEvent = (text: string, userId = 'Uowner', groupId = 'Cgroup1', quotedMessageId?: string) => ({
  type: 'message', replyToken: 'r', source: { type: 'group', groupId, userId }, message: { type: 'text', text, quotedMessageId },
});
const postback = (data: string, groupId = 'Cgroup1') => ({ type: 'postback', replyToken: 'r', source: { type: 'group', groupId, userId: 'Uother' }, postback: { data } });

// 先讓 webhook 初始化 firebase-admin（簽章錯的請求不會初始化，用空 events 也不會），所以直接送一個不相干的事件
assert.equal((await send([], 'wrong')).status, 401, '簽章不對要擋');
await send([{ type: 'unfollow', source: { type: 'user', userId: 'x' } }]);
const db = getFirestore(getApps()[0]);

// 清空、建兩個公布欄：房主 uid-owner（LINE Uowner），成員 uid-mom 有推播代碼
for (const c of ['groups', 'lineAccounts', 'lineGroupBoards', 'lineDrafts']) await db.recursiveDelete(db.collection(c));
await db.doc('lineAccounts/Uowner').set({ uid: 'uid-owner' });
for (const [gid, name] of [['AAAAAA', '我家'], ['BBBBBB', '班級']]) {
  await db.doc(`groups/${gid}`).set({ name, ownerId: 'uid-owner' });
  await db.doc(`groups/${gid}/members/uid-owner`).set({ name: '爸爸' });
  await db.doc(`groups/${gid}/members/uid-mom`).set({ name: '媽媽', pushToken: 'ExponentPushToken[mom]', pushOS: 'android' });
}
const items = async (gid: string) => (await db.collection(`groups/${gid}/items`).get()).docs.map((x) => x.data());
const last = () => replies.at(-1)!;

// 還沒綁定：寫公告會提示
await send([textEvent('公告 明天停水')]);
assert.match(last().text, /還沒綁定/);
// 閒聊不回
const before = replies.length;
await send([textEvent('今天好冷喔')]);
assert.equal(replies.length, before, '閒聊不回');

// 別人貼邀請連結不算
await send([textEvent('https://liff.line.me/x?join=AAAAAA', 'Ustranger')]);
assert.equal(replies.length, before);
// 房主貼：綁定
await send([textEvent('https://liff.line.me/x?join=AAAAAA')]);
assert.match(last().text, /「我家」公布欄綁定/);

// 公告：直接記、推播通知媽媽、作者是房主本人
await send([textEvent('公告 12/20 下午3點 家長會')]);
assert.match(last().text, /已記到「我家」的公告：12\/20 下午3點 家長會\n📅 12\/20（日）15:00/);
let list = await items('AAAAAA');
assert.equal(list.length, 1);
assert.equal(list[0].priority, 'important');
assert.equal(list[0].authorId, 'uid-owner');
assert.equal(list[0].authorName, '爸爸');
assert.equal(list[0].dueAt.toMillis(), new Date(2026, 11, 20, 15, 0).getTime());
assert.equal(pushes.length, 1, 'android 只送一則看得到的通知');
assert.match(JSON.stringify(pushes[0]), /我家・重要公告/);

// 沒用 LINE 登入過的人寫記事：作者用 LINE 名字
await send([textEvent('記事 買牛奶', 'Uaunt')]);
list = await items('AAAAAA');
const note = list.find((x) => x.text === '買牛奶')!;
assert.equal(note.priority, 'none');
assert.equal(note.authorId, 'line:Uaunt');
assert.equal(note.authorName, '阿姨');
assert.equal(pushes.length, 1, '沒日期的記事不推播');

// 有日期的訊息：問一下，按「記成記事」才記，再按一次不會重複
await send([textEvent('12月25號要繳學費')]);
assert.match(last().text, /要記到公布欄嗎/);
const saveNote = last().quick.find((q) => q.includes('k=note'))!;
const skipData = last().quick.find((q) => q.startsWith('a=skip'))!;
assert.ok(saveNote && skipData);
await send([postback(saveNote)]);
assert.match(last().text, /已記到「我家」的記事：12月25號要繳學費/);
await send([postback(saveNote)]);
assert.match(last().text, /已經處理過了/);
assert.equal((await items('AAAAAA')).length, 3);
// 按「不用了」就不記
await send([textEvent('1/5 開學')]);
await send([postback(last().quick.find((q) => q.startsWith('a=skip'))!)]);
assert.equal((await items('AAAAAA')).length, 3);
// 別的群組拿這個按鈕來按不算
await send([textEvent('1/6 段考')]);
const other = last().quick.find((q) => q.includes('k=note'))!;
await send([postback(other, 'Cgroup2')]);
assert.equal((await items('AAAAAA')).length, 3);

// 回覆照片寫「公告」：照片縮小後記成便利貼的照片
await send([textEvent('公告', 'Uowner', 'Cgroup1', '111')]);
assert.match(last().text, /已記到「我家」的公告：📷 照片/);
const withPhoto = (await items('AAAAAA')).find((x) => x.photos.length)!;
assert.equal(withPhoto.text, '');
assert.equal(withPhoto.priority, 'important');
const meta = await sharp(Buffer.from(withPhoto.photos[0].split(',')[1], 'base64')).metadata();
assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 720, 480]);
// 拿不到的照片（官方帳號進群組前的）：說一聲，不記
await send([textEvent('公告', 'Uowner', 'Cgroup1', '999')]);
assert.match(last().text, /拿不到那張照片/);
// 回覆文字訊息、有寫內容：照常記文字
await send([textEvent('記事 回覆別人也行', 'Uowner', 'Cgroup1', '999')]);
assert.match(last().text, /已記到「我家」的記事：回覆別人也行/);
assert.equal((await items('AAAAAA')).length, 5);

// 綁第二個公布欄：寫公告要選公布欄
// 沒有連結、只有邀請碼的邀請文字也能綁定
await send([textEvent('一起加入「班級」公布欄！打開「貼貼公布欄」App 選「加入群組」，輸入邀請碼：BBBBBB')]);
assert.match(last().text, /「班級」公布欄綁定/);
await send([textEvent('緊急公告 颱風停課')]);
assert.match(last().text, /要記到哪個公布欄的緊急公告/);
const toClass = last().quick.find((q) => q.includes('g=BBBBBB'))!;
await send([postback(toClass)]);
assert.match(last().text, /已記到「班級」的緊急公告：颱風停課/);
const urgent = (await items('BBBBBB'))[0];
assert.equal(urgent.priority, 'urgent');
assert.equal(urgent.color, '#FFFFFF');

// 兩個公布欄時回覆照片：選好公布欄後照片也記上去
await send([textEvent('記事 12/30 收據', 'Uowner', 'Cgroup1', '111')]);
await send([postback(last().quick.find((q) => q.includes('g=BBBBBB'))!)]);
assert.match(last().text, /已記到「班級」的記事：📷 12\/30 收據/);
assert.equal((await items('BBBBBB')).find((x) => x.text === '12/30 收據')!.photos.length, 1);

// 舊的綁定（沒有反查表）也找得到
await db.doc('lineGroupBoards/Cgroup1').delete();
await send([textEvent('記事 舊綁定也行')]);
assert.match(last().text, /要記到哪個公布欄/);

console.log('✓ 模擬器整套測試');
process.exit(0);
