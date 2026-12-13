import { createHmac, timingSafeEqual } from 'node:crypto';

import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import sharp from 'sharp';

/**
 * Vercel Function：POST /api/line-webhook（LINE 官方帳號 Messaging API 頻道的 Webhook URL）
 * 同一個官方帳號可以進很多群組，每個群組綁定自己的公布欄（一個群組也可以綁好幾個）。
 *
 * 1. 綁定：房主把邀請連結貼到有官方帳號的 LINE 群組 → 記下「這個公布欄綁定這個群組」，
 *    之後群組裡的人點連結就直接加入（/api/join 會問 LINE 他在不在群組裡）。
 *    - 只認房主貼的：貼的人的 LINE 帳號要對得上公布欄的房主（lineAccounts/{LINE 使用者 ID} 的 uid == ownerId），
 *      別人把連結轉貼到其他群組不算數
 * 2. 從群組記到公布欄（群組裡的人都可以）：
 *    - 開頭寫「公告」→ 記成重要公告（大家要按「我知道了」）；「緊急公告」→ 緊急公告；「記事」→ 一般便利貼。
 *      內容裡的日期時間會自動認出來（跟 App 的 parse-when 同一套規則）
 *    - 沒寫開頭、但認得出日期（「12/20 要繳學費」）→ 機器人回一句附按鈕「記到公布欄？」，按了才記，閒聊不會被亂記
 *    - 群組綁了好幾個公布欄：跳按鈕選要記到哪一個
 *    - 作者：貼的人用 LINE 登入過、而且是這個公布欄的成員 → 用他的身分；不是的話用他的 LINE 名字（作者 id 是 line:{LINE 使用者 ID}，
 *      只有房主能改、刪）
 *    - 在群組裡「回覆」一張照片、寫「公告」「記事」（後面可以加說明）→ 連照片一起記成便利貼的照片。
 *      只拿得到官方帳號在群組裡之後傳的照片（LINE 只把那些照片給官方帳號）
 *    - 記好後推播給公布欄的成員（公告跳通知、有日期的記事只悄悄更新小工具，跟在 App 裡新增一樣）
 * 回覆訊息（reply）不算進官方帳號每月的訊息則數，所以機器人只用回覆、不主動推。
 * 官方帳號被踢出群組時不用特別處理：/api/join 問不到那個群組，就會改走申請；之後也收不到那個群組的訊息。
 *
 * 跟 line-login.ts 一樣，需要的小工具都寫在這裡（Vercel 打包時不一定會帶上 api/ 裡互相 import 的檔案），
 * 認日期的規則因此也複製了一份在最下面。
 *
 * 伺服器專用的資料（Firestore 規則全部擋掉，只有這裡用 firebase-admin 讀寫）：
 *   groups/{邀請碼}/lineGroups/{LINE 群組 ID}  boundAt, boundBy（/api/join 用）
 *   lineGroupBoards/{LINE 群組 ID}             gids（反查：這個群組綁了哪些公布欄；舊的綁定第一次用到時補上）
 *   lineDrafts/{id}                            等人按按鈕的訊息：text, kind, gids, lineGroupId, lineUserId, photo, createdAt
 *
 * 環境變數（Vercel 專案設定；是機密，不能用 EXPO_PUBLIC_ 開頭、不能進 git）：
 *   FIREBASE_SERVICE_ACCOUNT  Firebase 服務帳戶金鑰（跟 /api/line-login 同一份）
 *   LINE_BOT_CHANNEL_SECRET   Messaging API 頻道的 Channel secret（確認請求真的是 LINE 送來的）
 *   LINE_BOT_ACCESS_TOKEN     Messaging API 頻道的 Channel access token（回覆訊息、查群組成員名字用）
 */

// 認日期、顯示日期都用台灣時間（Vercel 預設 UTC）。台灣沒有日光節約時間
process.env.TZ = 'Asia/Taipei';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const str = (v: unknown) => (typeof v === 'string' ? v : null);

/**
 * 邀請連結 https://liff.line.me/{LIFF ID}?join=邀請碼（src/lib/line.ts 的 lineInviteLink），
 * 或沒有連結的邀請文字「…輸入邀請碼：KG82N5」（src/features/board/InviteSheet.tsx；App 沒設 LIFF ID 時只有這個）
 */
const INVITE_LINK = /(?:[?&]join=|邀請碼\s*[:：]?\s*)([A-Z0-9]{6})(?![A-Za-z0-9])/g;

/** 一則最多記幾個字（太長的多半是轉貼的長文，截掉） */
const MAX_TEXT = 2000;
/** 等人按按鈕的訊息放多久（之後按了會說「已經過期」） */
const DRAFT_TTL = 24 * 60 * 60 * 1000;
/** App 的便利貼底色（src/lib/types.ts 的 NOTE_COLORS[0]）；公告是白底（BoardScreen 的 startNote） */
const NOTE_COLOR = '#FFF1B8';
const ANNOUNCE_COLOR = '#FFFFFF';
/** 照片最長邊、JPEG 品質：跟 App 便利貼附照片一樣（src/lib/images.ts 的 PHOTO_SIDE） */
const PHOTO_SIDE = 720;

interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

function parseServiceAccount(json: string): ServiceAccount {
  const data: unknown = JSON.parse(json);
  if (
    !isRecord(data) ||
    typeof data.project_id !== 'string' ||
    typeof data.client_email !== 'string' ||
    typeof data.private_key !== 'string'
  ) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT 不是服務帳戶金鑰的 JSON');
  }
  return { projectId: data.project_id, clientEmail: data.client_email, privateKey: data.private_key };
}

const firestore = (sa: ServiceAccount) => getFirestore(getApps()[0] ?? initializeApp({ credential: cert(sa) }));

type Db = ReturnType<typeof firestore>;

/** LINE 用 Channel secret 對整段內容簽名（HMAC-SHA256，base64），放在 x-line-signature */
function signedByLine(raw: string, signature: string | null, secret: string) {
  if (!signature) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  const given = Buffer.from(signature, 'base64');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ───────────────────────────── 訊息怎麼解讀（純函式，scripts/test-line-bot.ts 會測） ─────────────────────────────

/** urgent / important = 公告；note = 一般便利貼（記事） */
export type Kind = 'urgent' | 'important' | 'note';

export type Command =
  /** 有寫開頭：直接記 */
  | { action: 'save'; kind: Kind; text: string }
  /** 沒寫開頭、但認得出日期：問一下要不要記 */
  | { action: 'ask'; text: string };

/** 「公告：」「【緊急公告】」「記事 」「#公告」開頭 */
const PREFIX = /^\s*[#＃]?\s*[【[「(（]?\s*(緊急公告|公告|記事)(?![欄本])\s*[】\]」)）]?\s*[:：,，、\-－\s]*/;

/**
 * 群組裡的一則文字訊息要不要記到公布欄。
 * 沒寫開頭的，要認得出「日期」才問（只有「下午」「3點」這種時間太常出現在閒聊裡），太短、太長的也不問
 */
export function readCommand(message: string, now: number, withPhoto = false): Command | null {
  const m = message.match(PREFIX);
  if (m) {
    const text = message.slice(m[0].length).trim().slice(0, MAX_TEXT);
    // 回覆照片時只寫「公告」也可以（記照片就好）
    if (!text && !withPhoto) return null;
    return { action: 'save', kind: m[1] === '緊急公告' ? 'urgent' : m[1] === '公告' ? 'important' : 'note', text };
  }
  const text = message.trim();
  if (text.length < 4 || text.length > 500) return null;
  return parseWhen(text, now)?.date ? { action: 'ask', text } : null;
}

/** 內容認出來的時間：只認出時間沒有日期 → 今天那個時間；只有日期沒有時間 → 那天早上 9 點；都沒有 → 沒有日期 */
export function whenOf(text: string, now: number): { dueAt: number | null; endAt: number | null } {
  const found = parseWhen(text, now);
  if (!found || (!found.date && !found.time)) return { dueAt: null, endAt: null };
  const base = new Date(now);
  // 只寫日期沒寫時間：早上 9 點（跟 App 新增公告預設整點一樣，提醒才不會半夜響）
  base.setHours(9, 0, 0, 0);
  const dueAt = applyWhen(found, base.getTime(), now);
  return { dueAt, endAt: applyEnd(found, dueAt) };
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
const pad = (n: number) => String(n).padStart(2, '0');

/** 12/20（六）15:00 */
export function whenLabel(dueAt: number | null, endAt: number | null) {
  if (dueAt === null) return '';
  const fmt = (t: number) => {
    const d = new Date(t);
    return `${d.getMonth() + 1}/${d.getDate()}（${WEEKDAY[d.getDay()]}）${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  if (endAt === null) return fmt(dueAt);
  const sameDay = new Date(dueAt).toDateString() === new Date(endAt).toDateString();
  const e = new Date(endAt);
  return `${fmt(dueAt)}～${sameDay ? `${pad(e.getHours())}:${pad(e.getMinutes())}` : fmt(endAt)}`;
}

/** 通知、回覆上顯示的標題：第一行（或 # 標題那一行），去掉格式記號（src/lib/rich-text.ts 的 richTitle 的簡化版） */
export function titleOf(text: string) {
  const lines = text.split('\n');
  const line = lines.find((l) => /^#\s+/.test(l)) ?? lines[0] ?? '';
  const plain = line
    .replace(/^#\s+/, '')
    .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .trim();
  return plain.length > 40 ? `${plain.slice(0, 40)}…` : plain;
}

const kindLabel = (kind: Kind) => (kind === 'urgent' ? '緊急公告' : kind === 'important' ? '公告' : '記事');

// ───────────────────────────── LINE ─────────────────────────────

interface QuickReply {
  label: string;
  data: string;
  /** 按下去時，在群組裡用按的人的名義顯示這句 */
  displayText: string;
}

async function reply(replyToken: string, text: string, botToken: string, quick: QuickReply[] = []) {
  const message: Record<string, unknown> = { type: 'text', text };
  if (quick.length) {
    message.quickReply = {
      items: quick.slice(0, 13).map((q) => ({
        type: 'action',
        // 按鈕上的字最多 20 個
        action: { type: 'postback', label: q.label.slice(0, 20), data: q.data, displayText: q.displayText },
      })),
    };
  }
  const res = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${botToken}` },
    body: JSON.stringify({ replyToken, messages: [message] }),
  });
  if (!res.ok) console.warn('LINE 回覆失敗', res.status, await res.text().catch(() => ''));
}

/** 群組成員的 LINE 名字（沒加官方帳號好友也查得到）；查不到就是 null */
async function lineName(lineGroupId: string, lineUserId: string, botToken: string) {
  const url = `https://api.line.me/v2/bot/group/${encodeURIComponent(lineGroupId)}/member/${encodeURIComponent(lineUserId)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${botToken}` } }).catch(() => null);
  if (!res?.ok) return null;
  const body: unknown = await res.json().catch(() => null);
  return isRecord(body) ? str(body.displayName) : null;
}

/**
 * 回覆的那則訊息是照片的話，拿下來壓成 data URL（跟 App 的便利貼照片一樣）；不是照片、拿不到就是 null。
 * 只有使用者在群組裡傳的照片拿得到（官方帳號進群組之前的、別的機器人傳的都拿不到）
 */
async function quotedPhoto(messageId: string, botToken: string) {
  if (!/^\d{1,30}$/.test(messageId)) return null;
  const res = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${botToken}` },
  }).catch(() => null);
  if (!res?.ok || !res.headers.get('content-type')?.startsWith('image/')) return null;
  try {
    const jpeg = await sharp(Buffer.from(await res.arrayBuffer()))
      .rotate() // 照手機拍的方向轉正
      .resize({ width: PHOTO_SIDE, height: PHOTO_SIDE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#FFFFFF' }) // 透明的 PNG 轉 JPEG 不要變黑底
      .jpeg({ quality: 70 })
      .toBuffer();
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch (err) {
    console.warn('照片轉檔失敗', err);
    return null;
  }
}

// ───────────────────────────── 綁定 ─────────────────────────────

/** 房主貼的邀請連結：綁定這個群組，回傳第一次綁定的公布欄名稱 */
async function bindInvites(db: Db, text: string, lineGroupId: string, lineUserId: string) {
  const codes = [...new Set(Array.from(text.matchAll(INVITE_LINK), (m) => m[1]))].slice(0, 3);
  if (!codes.length) return [];
  const poster = str((await db.collection('lineAccounts').doc(lineUserId).get()).get('uid'));
  if (!poster) return [];
  const bound = await Promise.all(
    codes.map(async (code) => {
      const group = await db.collection('groups').doc(code).get();
      if (!group.exists || group.get('ownerId') !== poster) return null;
      // 反查表每次都補（舊的綁定沒有）；只有第一次綁定才回話
      await db.collection('lineGroupBoards').doc(lineGroupId).set({ gids: FieldValue.arrayUnion(code) }, { merge: true });
      const ref = group.ref.collection('lineGroups').doc(lineGroupId);
      if ((await ref.get()).exists) return null;
      await ref.set({ boundAt: FieldValue.serverTimestamp(), boundBy: poster });
      return str(group.get('name')) ?? '公布欄';
    }),
  );
  return bound.filter((name): name is string => name !== null);
}

interface Board {
  gid: string;
  name: string;
}

/**
 * 這個群組綁定的公布欄（還在的）。
 * 反查表是後來才加的：沒有的話翻一次所有綁定（只有第一次），找不到也記下空的，之後不用再翻
 */
async function boardsOf(db: Db, lineGroupId: string): Promise<Board[]> {
  const mapRef = db.collection('lineGroupBoards').doc(lineGroupId);
  const map = await mapRef.get();
  let gids = map.exists ? (map.get('gids') as unknown) : null;
  if (!Array.isArray(gids)) {
    const all = await db.collectionGroup('lineGroups').get();
    gids = all.docs.filter((d) => d.id === lineGroupId).flatMap((d) => (d.ref.parent.parent ? [d.ref.parent.parent.id] : []));
    await mapRef.set({ gids }, { merge: true });
  }
  const list = (gids as unknown[]).filter((g): g is string => typeof g === 'string');
  const boards = await Promise.all(
    list.map(async (gid) => {
      const [group, binding] = await Promise.all([
        db.collection('groups').doc(gid).get(),
        db.collection('groups').doc(gid).collection('lineGroups').doc(lineGroupId).get(),
      ]);
      return group.exists && binding.exists ? { gid, name: str(group.get('name')) ?? '公布欄' } : null;
    }),
  );
  return boards.filter((b): b is Board => b !== null);
}

// ───────────────────────────── 記到公布欄 ─────────────────────────────

/** 作者：用 LINE 登入過、是這個公布欄成員的，用他在公布欄上的身分；不然用 LINE 名字 */
async function authorOf(db: Db, gid: string, lineGroupId: string, lineUserId: string, botToken: string) {
  const uid = str((await db.collection('lineAccounts').doc(lineUserId).get()).get('uid'));
  if (uid) {
    const member = await db.collection('groups').doc(gid).collection('members').doc(uid).get();
    if (member.exists) return { authorId: uid, authorName: str(member.get('name')) ?? 'LINE 群組' };
  }
  return { authorId: `line:${lineUserId}`, authorName: (await lineName(lineGroupId, lineUserId, botToken)) ?? 'LINE 群組' };
}

/** 新項目放在白板所有東西的右邊（跟 App 在排隊模式新增一樣；排隊模式會自己排好） */
async function placeNew(db: Db, gid: string, w: number, h: number) {
  const snap = await db.collection('groups').doc(gid).collection('items').select('x', 'y', 'w', 'z').get();
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const items = snap.docs.map((d) => ({ x: num(d.get('x')), y: num(d.get('y')), w: num(d.get('w')), z: num(d.get('z')) }));
  if (!items.length) return { x: -w / 2, y: -h / 2, w, h, z: 1 };
  return {
    x: Math.max(...items.map((i) => i.x + i.w)) + 40,
    y: Math.min(...items.map((i) => i.y)),
    w,
    h,
    z: Math.max(...items.map((i) => i.z)) + 1,
  };
}

interface PushMessage {
  to: string;
  title?: string;
  body?: string;
  data: Record<string, unknown>;
  sound?: 'default';
  priority: 'normal' | 'high';
  channelId?: string;
  interruptionLevel?: 'active' | 'time-sensitive';
  contentAvailable?: boolean;
}

/**
 * 跟 App 的 notifyBoardChange（src/features/alerts/notify.ts）一樣：
 * 新公告跳通知（iOS 再多送一則只帶資料的叫醒小工具），有日期的記事只送背景推播更新小工具，沒日期的記事不送
 */
async function notifyMembers(db: Db, gid: string, exceptUid: string, item: { kind: Kind; title: string; dueAt: number | null; authorName: string; boardName: string }) {
  if (item.kind === 'note' && item.dueAt === null) return;
  const members = await db.collection('groups').doc(gid).collection('members').get();
  const data = { kind: 'board', gid };
  const visible =
    item.kind === 'note'
      ? null
      : {
          title: `📢 ${item.boardName}・${item.kind === 'urgent' ? '緊急' : '重要'}公告`,
          body: `${item.title}（${item.authorName}）`,
        };
  const messages = members.docs.flatMap((d): PushMessage[] => {
    const token = str(d.get('pushToken'));
    if (!token || d.id === exceptUid) return [];
    const out: PushMessage[] = [];
    if (visible) {
      out.push({
        to: token,
        ...visible,
        data,
        sound: 'default',
        priority: 'high',
        channelId: 'board',
        interruptionLevel: item.kind === 'urgent' ? 'time-sensitive' : 'active',
      });
    }
    if (!visible || d.get('pushOS') !== 'android') out.push({ to: token, data, contentAvailable: true, priority: 'normal' });
    return out;
  });
  for (let i = 0; i < messages.length; i += 100) {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(messages.slice(i, i + 100)),
    });
    if (!res.ok) console.warn('推播失敗', res.status, await res.text().catch(() => ''));
  }
}

/** 記到公布欄，回傳要回覆群組的話 */
async function saveItem(
  db: Db,
  board: Board,
  kind: Kind,
  text: string,
  from: { lineGroupId: string; lineUserId: string },
  botToken: string,
  photo: string | null = null,
) {
  const now = Date.now();
  const { dueAt, endAt } = whenOf(text, now);
  const announce = kind !== 'note';
  const [author, place] = await Promise.all([
    authorOf(db, board.gid, from.lineGroupId, from.lineUserId, botToken),
    placeNew(db, board.gid, announce || photo ? 300 : 220, photo ? 320 : announce ? 220 : 200),
  ]);
  // 欄位跟 App 新增便利貼一樣（src/lib/repo.ts 的 addItem、BoardScreen 的 startNote）
  await db
    .collection('groups')
    .doc(board.gid)
    .collection('items')
    .add({
      type: 'note',
      ...place,
      text,
      color: announce ? ANNOUNCE_COLOR : NOTE_COLOR,
      fontSize: 20,
      photos: photo ? [photo] : [],
      carousel: false,
      files: [],
      tasks: [],
      priority: kind === 'note' ? 'none' : kind,
      dueAt: dueAt === null ? null : Timestamp.fromMillis(dueAt),
      endAt: endAt === null ? null : Timestamp.fromMillis(endAt),
      status: 'none',
      tags: [],
      ...author,
      editors: [],
      createdAt: FieldValue.serverTimestamp(),
      ackBy: {},
    });
  const title = titleOf(text) || '照片';
  // 要等推播送完：Vercel 回應之後函式就可能被暫停。推播失敗不算記錄失敗
  await notifyMembers(db, board.gid, author.authorId, { kind, title, dueAt, authorName: author.authorName, boardName: board.name }).catch(
    (err) => console.warn('推播失敗', err),
  );
  const when = whenLabel(dueAt, endAt);
  return `✅ 已記到「${board.name}」的${kindLabel(kind)}：${photo ? '📷 ' : ''}${title}${when ? `\n📅 ${when}` : ''}`;
}

/** 先存起來，等人按按鈕（postback 的 data 最多 300 字，放不下內容） */
async function saveDraft(
  db: Db,
  draft: { text: string; kind: Kind | null; gids: string[]; lineGroupId: string; lineUserId: string; photo: string | null },
) {
  const ref = await db.collection('lineDrafts').add({ ...draft, createdAt: FieldValue.serverTimestamp() });
  return ref.id;
}

/** 選公布欄的按鈕；kind 是 null 的話每個公布欄都只記成記事（按鈕放不下「哪個公布欄 × 公告或記事」） */
const boardButtons = (draftId: string, boards: Board[], kind: Kind | null): QuickReply[] => [
  ...boards.slice(0, 12).map((b) => ({
    label: `📌 ${b.name}`,
    data: `a=save&d=${draftId}&g=${b.gid}&k=${kind ?? 'note'}`,
    displayText: `記到「${b.name}」`,
  })),
  { label: '不用了', data: `a=skip&d=${draftId}`, displayText: '不用記' },
];

// ───────────────────────────── 事件 ─────────────────────────────

const NOT_BOUND = '這個群組還沒綁定公布欄 🙏\n請房主在 App 的「邀請」複製邀請連結，貼到這個群組就會綁定。';

async function onText(
  db: Db,
  text: string,
  from: { lineGroupId: string; lineUserId: string | null; quotedId: string | null },
  replyToken: string,
  botToken: string,
) {
  // 貼的人的 LINE 使用者 ID（電腦版 LINE 有時候沒有，就沒辦法確認是不是房主、也不知道作者是誰）
  const lineUserId = from.lineUserId;
  if (!lineUserId) return;
  const sender = { lineGroupId: from.lineGroupId, lineUserId };

  const names = await bindInvites(db, text, from.lineGroupId, lineUserId);
  if (names.length) {
    const boards = names.map((n) => `「${n}」`).join('、');
    return reply(
      replyToken,
      `✅ ${boards}公布欄綁定這個群組了！\n・群組裡的人點邀請連結就會直接加入，不用等房主同意\n・訊息開頭寫「公告」或「記事」，就會記到公布欄`,
      botToken,
    );
  }
  // 貼邀請連結的訊息不當成要記的內容
  if (text.match(INVITE_LINK)) return;

  const command = readCommand(text, Date.now(), !!from.quotedId);
  if (!command) return;
  const boards = await boardsOf(db, from.lineGroupId);
  if (!boards.length) return command.action === 'save' ? reply(replyToken, NOT_BOUND, botToken) : undefined;

  // 回覆照片：連照片一起記（回覆的是文字、拿不到照片就只記文字）
  const photo = from.quotedId ? await quotedPhoto(from.quotedId, botToken) : null;
  if (command.action === 'save' && !command.text && !photo) {
    return reply(replyToken, '拿不到那張照片 🙏\n我只看得到加進群組之後傳的照片，請重新傳一次照片再回覆「公告」。', botToken);
  }

  if (command.action === 'save') {
    if (boards.length === 1) {
      return reply(replyToken, await saveItem(db, boards[0], command.kind, command.text, sender, botToken, photo), botToken);
    }
    const id = await saveDraft(db, { text: command.text, kind: command.kind, gids: boards.map((b) => b.gid), ...sender, photo });
    return reply(replyToken, `要記到哪個公布欄的${kindLabel(command.kind)}？`, botToken, boardButtons(id, boards, command.kind));
  }

  // 沒寫開頭、認得出日期：問一下
  const { dueAt, endAt } = whenOf(command.text, Date.now());
  const id = await saveDraft(db, { text: command.text, kind: null, gids: boards.map((b) => b.gid), ...sender, photo });
  const ask = `📅 ${whenLabel(dueAt, endAt)}　${photo ? '📷 ' : ''}${titleOf(command.text)}\n要記到公布欄嗎？`;
  if (boards.length > 1) return reply(replyToken, ask, botToken, boardButtons(id, boards, null));
  const g = boards[0].gid;
  return reply(replyToken, ask, botToken, [
    { label: '📌 記成記事', data: `a=save&d=${id}&g=${g}&k=note`, displayText: '記成記事' },
    { label: '📢 記成公告', data: `a=save&d=${id}&g=${g}&k=important`, displayText: '記成公告' },
    { label: '不用了', data: `a=skip&d=${id}`, displayText: '不用記' },
  ]);
}

const KINDS: Kind[] = ['urgent', 'important', 'note'];

/** 按了按鈕：誰按都可以（群組裡的人都能記），但只記一次；作者是原本貼訊息的人 */
async function onPostback(db: Db, data: string, lineGroupId: string, replyToken: string, botToken: string) {
  const p = new URLSearchParams(data);
  const draftId = p.get('d');
  if (!draftId || !/^[A-Za-z0-9]{1,40}$/.test(draftId)) return;
  const ref = db.collection('lineDrafts').doc(draftId);
  // 兩個人同時按：用交易拿走，只有一個人拿得到；別的群組拿來按的不算、也不拿走
  const draft = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.data();
    if (!data) return 'gone' as const;
    if (data.lineGroupId !== lineGroupId) return 'elsewhere' as const;
    tx.delete(ref);
    return data;
  });
  if (draft === 'elsewhere' || p.get('a') === 'skip') return;
  if (draft === 'gone') return reply(replyToken, '這則已經處理過了 👍', botToken);

  const created = draft.createdAt instanceof Timestamp ? draft.createdAt.toMillis() : 0;
  const text = str(draft.text);
  const photo = str(draft.photo);
  const lineUserId = str(draft.lineUserId);
  const gids: unknown[] = Array.isArray(draft.gids) ? draft.gids : [];
  const gid = p.get('g');
  const kind = KINDS.find((k) => k === p.get('k'));
  if (text === null || (!text && !photo) || !lineUserId || !gid || !gids.includes(gid) || !kind) return;
  if (Date.now() - created > DRAFT_TTL) return reply(replyToken, '這則太久以前了，請重新貼一次 🙏', botToken);
  // 按的時候公布欄可能已經解除綁定、被刪掉
  const board = (await boardsOf(db, lineGroupId)).find((b) => b.gid === gid);
  if (!board) return reply(replyToken, NOT_BOUND, botToken);
  return reply(replyToken, await saveItem(db, board, kind, text, { lineGroupId, lineUserId }, botToken, photo), botToken);
}

async function handle(db: Db, event: Record<string, unknown>, botToken: string) {
  const source = isRecord(event.source) ? event.source : {};
  const replyToken = str(event.replyToken);
  const lineGroupId = str(source.groupId);
  if (source.type !== 'group' || !lineGroupId || !replyToken) return;

  if (event.type === 'join') {
    const hello =
      '大家好！我是公布欄小幫手 📌\n' +
      '① 房主把公布欄的邀請連結貼到這個群組，就會綁定；群組裡的人點連結就能直接加入，不用等房主同意\n' +
      '② 綁定後，訊息開頭寫「公告」或「記事」就會記到公布欄，例如：\n公告 12/20 下午3點 家長會\n' +
      '③ 提到日期的訊息，我會問要不要記下來\n' +
      '④ 回覆一張照片、寫「公告」或「記事」，照片也會記到公布欄';
    return reply(replyToken, hello, botToken);
  }

  if (event.type === 'postback') {
    const postback = isRecord(event.postback) ? event.postback : {};
    const data = str(postback.data);
    return data ? onPostback(db, data, lineGroupId, replyToken, botToken) : undefined;
  }

  const message = isRecord(event.message) ? event.message : {};
  const text = str(message.text);
  if (event.type !== 'message' || message.type !== 'text' || !text) return;
  // 在群組裡「回覆」某則訊息時才有 quotedMessageId
  return onText(db, text, { lineGroupId, lineUserId: str(source.userId), quotedId: str(message.quotedMessageId) }, replyToken, botToken);
}

export async function POST(request: Request) {
  const secret = process.env.LINE_BOT_CHANNEL_SECRET;
  const botToken = process.env.LINE_BOT_ACCESS_TOKEN;
  const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!secret || !botToken || !serviceAccount) return Response.json({ error: '伺服器還沒設定好 LINE 官方帳號' }, { status: 500 });

  const raw = await request.text();
  if (!signedByLine(raw, request.headers.get('x-line-signature'), secret)) {
    return Response.json({ error: '簽章不對' }, { status: 401 });
  }
  let body: unknown = null;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: '格式不對' }, { status: 400 });
  }
  const events = isRecord(body) && Array.isArray(body.events) ? body.events.filter(isRecord) : [];
  // LINE 後台按「Verify」時送的是空的 events
  if (!events.length) return Response.json({ ok: true });

  const db = firestore(parseServiceAccount(serviceAccount));
  // 一則訊息出錯不影響其他的；LINE 只要收到 200 就不會重送
  await Promise.all(events.map((e) => handle(db, e, botToken).catch((err) => console.error('處理 LINE 事件失敗', err))));
  return Response.json({ ok: true });
}

// ───────────────────────────── 認日期（複製自 src/features/board/parse-when.ts，改那邊時這裡也要跟著改） ─────────────────────────────

const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/**
 * 從便利貼內容認出日期、時間（台灣常見寫法），讓日期欄自動帶入。
 * 認得：今天 / 明天 / 後天 / 大後天 / 今晚、10/12、2026/10/12、10月12日（號）、12號、
 * （下）週三 / 星期三 / 禮拜三、14:00、下午3點、晚上七點半、3點15分、中午、只寫「下午」「晚上」。
 * 兩個時間中間是「~ - 到 至」就是一段時間（開始～結束），例如「10/14~10/16」「下午2點到4點」「週三至週五」。
 * 只認出時間 → 日期照原本的（沒有就今天）；只認出日期 → 時間照原本的
 */
interface Ymd {
  y: number;
  m: number;
  d: number;
}
interface Hm {
  h: number;
  min: number;
  /** 沒寫早上下午、12 小時制看得出兩種可能（「10點」「1:30」）：當結束時間時看開始來決定 */
  loose?: boolean;
}
interface Moment {
  date?: Ymd;
  time?: Hm;
}
interface FoundWhen extends Moment {
  /** 有寫結束的話 */
  end?: Moment;
}

const DAY = 86_400_000;
const NUM = '[0-9０-９一二兩三四五六七八九十]{1,3}';
const WEEK: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };
const PERIOD = '(凌晨|早上|上午|中午|下午|傍晚|晚上|晚間|今晚|明晚|明早|今早|早|晚)?\\s*';
/** 兩個時間中間只有這些字：是一段時間 */
const RANGE_GAP = /^\s*(?:~|～|〜|-|–|—|到|至)\s*$/;
/** 同一個時間點的日期和時間中間只隔這些（「週六 9:00」「10/12的下午3點」） */
const SAME_GAP = /^[\s,，、的]*$/;

/** 「七」「十二」「２３」→ 數字；認不出來是 NaN */
function toNumber(raw: string): number {
  const s = raw.replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 0xff10));
  if (/^\d+$/.test(s)) return Number(s);
  const digit: Record<string, number> = { 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const m = s.match(/^([一二兩三四五六七八九])?(十)?([一二三四五六七八九])?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) return NaN;
  if (!m[2]) return m[3] ? NaN : digit[m[1]];
  return (m[1] ? digit[m[1]] : 1) * 10 + (m[3] ? digit[m[3]] : 0);
}

const ymd = (t: number): Ymd => {
  const d = new Date(t);
  return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() };
};
const valid = (y: number, m: number, d: number) => {
  const t = new Date(y, m - 1, d);
  return t.getFullYear() === y && t.getMonth() === m - 1 && t.getDate() === d;
};

/** 上午 / 下午 / 晚上 → 24 小時制 */
const withPeriod = (h: number, p: string | undefined) => {
  if (!p) return h;
  if (/凌晨|早上|上午|早|am|AM/.test(p)) return h === 12 ? 0 : h;
  if (/中午/.test(p)) return h < 11 ? h + 12 : h;
  return h < 12 ? h + 12 : h; // 下午、傍晚、晚上、pm
};

type Token = { start: number; end: number; date?: Ymd; time?: Hm; weak?: boolean };
type Rule = {
  re: RegExp;
  date?: (m: RegExpMatchArray) => Ymd | null;
  time?: (m: RegExpMatchArray) => Hm | null;
  /** 只說早晚沒說幾點：有寫幾點的話以幾點為準 */
  weak?: boolean;
};

/** 每一種寫法：一個 regex ＋ 怎麼換成日期 / 時間（換不出來回傳 null） */
function scan(text: string, now: number): Token[] {
  const today = startOfDay(now);
  const year = new Date(now).getFullYear();
  const day = (add: number) => ymd(today + add * DAY + DAY / 2);
  /** 沒寫年：已經過了就是明年 */
  const md = (m: number, d: number): Ymd | null =>
    valid(year, m, d) ? (new Date(year, m - 1, d).getTime() < today ? { y: year + 1, m, d } : { y: year, m, d }) : null;

  const rules: Rule[] = [
    {
      re: /(大後天|後天|明天|明早|明晚|今天|今晚|今早)/g,
      date: (m) => day({ 大後天: 3, 後天: 2, 明天: 1, 明早: 1, 明晚: 1 }[m[1]] ?? 0),
    },
    // 2026/10/12、2026-10-12、2026年10月12日
    {
      re: /(\d{4})\s*[/\-.年]\s*(\d{1,2})\s*[/\-.月]\s*(\d{1,2})\s*[日號号]?/g,
      date: (m) => {
        const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
        return valid(y, mo, d) ? { y, m: mo, d } : null;
      },
    },
    { re: /(?<![\d/])(\d{1,2})\s*\/\s*(\d{1,2})(?![\d/])/g, date: (m) => md(Number(m[1]), Number(m[2])) },
    { re: new RegExp(`(${NUM})\\s*月\\s*(${NUM})\\s*[日號号]?`, 'g'), date: (m) => md(toNumber(m[1]), toNumber(m[2])) },
    // 下週三、這禮拜六、星期五（沒說哪週：今天或之後最近的那天）
    {
      re: /(下下|下|這|本)?\s*(?:週|周|星期|禮拜|拜)\s*([一二三四五六日天])/g,
      date: (m) => {
        const target = WEEK[m[2]];
        const dow = new Date(today).getDay();
        // 一週從星期一開始算，「這週日」是這週最後一天
        const mon = (x: number) => (x + 6) % 7;
        if (m[1] === '下' || m[1] === '下下') return day(7 - mon(dow) + mon(target) + (m[1] === '下下' ? 7 : 0));
        if (m[1]) return day(mon(target) - mon(dow));
        return day((target - dow + 7) % 7);
      },
    },
    // 只寫「15號」：這個月，已經過了就下個月
    {
      re: new RegExp(`(?<![月/\\d])(${NUM})\\s*[號号]`, 'g'),
      date: (m) => {
        const d = toNumber(m[1]);
        const t = new Date(now);
        for (const offset of [0, 1]) {
          const mo = t.getMonth() + 1 + offset;
          const y = mo > 12 ? t.getFullYear() + 1 : t.getFullYear();
          const mm = mo > 12 ? mo - 12 : mo;
          if (valid(y, mm, d) && new Date(y, mm - 1, d).getTime() >= today) return { y, m: mm, d };
        }
        return null;
      },
    },
    // 14:00、下午 3:30、3:30pm
    {
      re: new RegExp(`${PERIOD}(\\d{1,2})\\s*[:：]\\s*(\\d{2})\\s*(am|pm|AM|PM)?`, 'g'),
      time: (m) => {
        const h = withPeriod(Number(m[2]), m[1] ?? m[4]);
        const min = Number(m[3]);
        return h < 24 && min < 60 ? { h, min, loose: !(m[1] ?? m[4]) && h >= 1 && h <= 12 } : null;
      },
    },
    // 下午3點、晚上七點半、3點15分、10點（「點心」「點點」不是時間）
    {
      re: new RegExp(`${PERIOD}(${NUM})\\s*[點点時](?![心點点])\\s*(半|(${NUM})\\s*分?)?`, 'g'),
      time: (m) => {
        const raw = toNumber(m[2]);
        const min = m[3] === '半' ? 30 : m[4] ? toNumber(m[4]) : 0;
        // 「快一點」「一點點」不是時間：沒說早晚、也沒寫幾分的「一點」不算
        if (m[2] === '一' && !m[1] && !m[3]) return null;
        if (!(raw >= 0 && raw <= 24 && min >= 0 && min < 60)) return null;
        // 沒說上午下午：1～6 點多半是下午
        const h = m[1] ? withPeriod(raw, m[1]) : raw >= 1 && raw <= 6 ? raw + 12 : raw;
        return h < 24 ? { h, min, loose: !m[1] && raw >= 1 && raw <= 12 } : null;
      },
    },
    {
      re: /(中午|晚上|今晚|明晚|晚間|下午|早上|上午|明早|今早)/g,
      time: (m) =>
        /中午/.test(m[1])
          ? { h: 12, min: 0 }
          : /晚/.test(m[1])
            ? { h: 19, min: 0 }
            : /下午/.test(m[1])
              ? { h: 14, min: 0 }
              : { h: 9, min: 0 },
      weak: true,
    },
  ];

  const tokens: Token[] = [];
  for (const rule of rules) {
    for (const m of text.matchAll(rule.re)) {
      const date = rule.date?.(m) ?? undefined;
      const time = rule.time?.(m) ?? undefined;
      if (!date && !time) continue;
      const start = m.index ?? 0;
      tokens.push({ start, end: start + m[0].length, date, time, weak: rule.weak });
    }
  }
  // 同一段字被兩種寫法認到（例如「晚上7點」裡的「晚上」）：留長的那個
  const kind = (t: Token) => (t.date ? 'd' : 't');
  const overlaps = (a: Token, b: Token) => a.start < b.end && b.start < a.end;
  return tokens
    .filter((t) => !tokens.some((o) => o !== t && kind(o) === kind(t) && overlaps(o, t) && o.end - o.start > t.end - t.start))
    .sort((a, b) => a.start - b.start || b.end - a.end);
}

/** 挨在一起的日期、時間是同一個時間點（同一個時間點最多一個日期、一個時間） */
function moments(text: string, tokens: Token[]) {
  const out: (Moment & { start: number; end: number })[] = [];
  for (const t of tokens) {
    const last = out.at(-1);
    const near = last && (t.start <= last.end || SAME_GAP.test(text.slice(last.end, t.start)));
    if (last && near && !(t.date && last.date) && !(t.time && last.time)) {
      last.date ??= t.date;
      last.time ??= t.time;
      last.end = Math.max(last.end, t.end);
    } else out.push({ start: t.start, end: t.end, date: t.date, time: t.time });
  }
  return out;
}

function parseWhen(text: string, now: number): FoundWhen | null {
  const tokens = scan(text, now);
  if (!tokens.length) return null;
  const ms = moments(text, tokens);
  // 一段時間：兩個時間點中間只有「~ 到 至」
  for (let i = 0; i + 1 < ms.length; i++) {
    if (RANGE_GAP.test(text.slice(ms[i].end, ms[i + 1].start))) {
      return { date: ms[i].date, time: ms[i].time, end: { date: ms[i + 1].date, time: ms[i + 1].time } };
    }
  }
  // 不是一段時間：第一個出現的日期 ＋ 第一個出現的時間（有寫幾點的優先）
  const date = tokens.find((t) => t.date)?.date;
  const time = (tokens.find((t) => t.time && !t.weak) ?? tokens.find((t) => t.time))?.time;
  return { date, time };
}

/** 認出來的開始時間套到原本的時間上：沒認出的部分照原本的（原本沒有就用 fallback） */
function applyWhen(found: FoundWhen, current: number | null, fallback: number): number {
  const d = new Date(current ?? fallback);
  if (found.date) d.setFullYear(found.date.y, found.date.m - 1, found.date.d);
  if (found.time) d.setHours(found.time.h, found.time.min, 0, 0);
  return d.getTime();
}

/**
 * 結束時間：沒寫日期就是開始那天、沒寫時間就跟開始同一個時間；
 * 只寫鐘點沒寫早晚（「晚上七點半到十點半」「晚上10點到1點」）：開始之後最近的那個鐘點（可能是隔天凌晨）；
 * 星期幾比開始早就是下一週那天。沒寫結束 → null
 */
function applyEnd(found: FoundWhen, start: number): number | null {
  const end = found.end;
  if (!end) return null;
  const d = new Date(start);
  if (end.date) d.setFullYear(end.date.y, end.date.m - 1, end.date.d);
  if (end.time && end.time.loose && !end.date) {
    // 兩種可能（上午 / 下午）× 今天 / 明天，挑開始之後最早的
    const base = end.time.h % 12;
    for (const add of [0, 1]) {
      for (const h of [base, base + 12]) {
        const c = new Date(start);
        c.setDate(c.getDate() + add);
        c.setHours(h, end.time.min, 0, 0);
        if (c.getTime() > start) return c.getTime();
      }
    }
  }
  if (end.time) d.setHours(end.time.h, end.time.min, 0, 0);
  let t = d.getTime();
  if (t <= start) t += end.date ? 7 * DAY : DAY;
  return t > start ? t : null;
}
