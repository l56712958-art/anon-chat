
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const ADMIN_SECRET = process.env.ADMIN_SECRET || '1234';

// חיבור אופציונלי ל-PostgreSQL דרך DATABASE_URL (אם לא מוגדר, השרת יעבוד בזיכרון בלבד)
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }
    })
  : null;

app.use(express.static(path.join(__dirname, 'public')));

// נתיב בדיקת בריאות קל (לניטור/פינג חיצוני)
app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, dbConnected: Boolean(pool) });
});

const users = new Map();
const knownUsers = new Map(); // כל המשתמשים שנכנסו לצ'אט (כולל lastSeen)
const pendingDisconnects = new Map(); // השהיה קצרה לניתוק ברענון (nickLower -> timeout)
const bannedNicks = new Set(); // כינויים חסומים לצמיתות
const admins = new Set();
const reports = [];
const publicMessages = []; // היסטוריית הקבוצה הכללית (מסונכרנת עם DB אם קיים)
const adminDmLogs = []; // היסטוריית הודעות פרטיות בזיכרון
const customGroups = new Map(); // קבוצות מרובות משתתפים בזיכרון
const ALLOWED_STICKERS = new Set([
  'lol', 'heart', 'thumbsup', 'fire', 'wow', 'clap',
  'love', 'cry', 'angry', 'party', 'thinking', 'sleep',
  'mindblown', 'cool', 'kiss', 'pray', 'ok', 'hundred',
  'rocket', 'sparkles', 'poop', 'ghost', 'alien', 'crown'
]);
let reportSeq = 1;
let msgSeq = 1;
let groupSeq = 1;

/**
 * אתחול טבלת ההודעות הציבוריות וטעינת עד 300 הודעות אחרונות מהמסד.
 */
async function initDbAndLoadMessages() {
  if (!pool) {
    console.log('DATABASE_URL not set: running with in-memory publicMessages only.');
    return;
  }

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public_messages (
        id TEXT PRIMARY KEY,
        nick TEXT NOT NULL,
        emoji TEXT NOT NULL,
        room TEXT NOT NULL DEFAULT 'general',
        text TEXT NOT NULL DEFAULT '',
        sticker_id TEXT,
        reply_to JSONB,
        reactions JSONB NOT NULL DEFAULT '{}'::jsonb,
        edited BOOLEAN NOT NULL DEFAULT FALSE,
        time TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const { rows } = await pool.query(`
      SELECT id, nick, emoji, room, text, sticker_id, reply_to, reactions, edited, time
      FROM public_messages
      ORDER BY created_at DESC
      LIMIT 300
    `);

    publicMessages.length = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      publicMessages.push({
        id: r.id,
        senderId: null,
        nick: r.nick,
        emoji: r.emoji,
        room: r.room || 'general',
        text: r.text || '',
        stickerId: r.sticker_id || null,
        replyTo: r.reply_to || null,
        reactions: r.reactions && typeof r.reactions === 'object' ? r.reactions : {},
        edited: Boolean(r.edited),
        time: r.time
      });
    }

    // עדכון מונה msgSeq כך שלא יווצרו כפילויות ID אחרי הפעלה מחדש
    let maxNum = 0;
    for (const m of publicMessages) {
      const match = /^msg-(\d+)$/.exec(String(m.id || ''));
      if (match) {
        const num = Number(match[1]);
        if (num > maxNum) maxNum = num;
      }
    }
    msgSeq = Math.max(msgSeq, maxNum + 1);

    console.log(`Loaded ${publicMessages.length} public messages from PostgreSQL.`);
  } catch (err) {
    console.error('Failed to initialize PostgreSQL:', err.message);
  }
}

/**
 * שמירת הודעה ציבורית חדשה ל-PostgreSQL.
 */
async function savePublicMessageToDb(msg) {
  if (!pool) return;
  try {
    await pool.query(
      `
      INSERT INTO public_messages (
        id, nick, emoji, room, text, sticker_id, reply_to, reactions, edited, time
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)
      ON CONFLICT (id) DO NOTHING
      `,
      [
        msg.id,
        msg.nick,
        msg.emoji,
        msg.room || 'general',
        msg.text || '',
        msg.stickerId || null,
        msg.replyTo ? JSON.stringify(msg.replyTo) : null,
        JSON.stringify(msg.reactions || {}),
        Boolean(msg.edited),
        msg.time
      ]
    );
  } catch (err) {
    console.error('Failed to save public message to DB:', err.message);
  }
}

/**
 * עדכון תגובות (reactions) להודעה ב-PostgreSQL.
 */
async function updateReactionsInDb(msgId, reactions) {
  if (!pool) return;
  try {
    await pool.query(
      `UPDATE public_messages SET reactions = $1::jsonb WHERE id = $2`,
      [JSON.stringify(reactions || {}), msgId]
    );
  } catch (err) {
    console.error('Failed to update reactions in DB:', err.message);
  }
}

/**
 * עדכון טקסט ערוך להודעה ב-PostgreSQL.
 */
async function updateMessageTextInDb(msgId, text) {
  if (!pool) return;
  try {
    await pool.query(
      `UPDATE public_messages SET text = $1, edited = TRUE WHERE id = $2`,
      [text, msgId]
    );
  } catch (err) {
    console.error('Failed to update message text in DB:', err.message);
  }
}

/**
 * מחיקת הודעה ציבורית מ-PostgreSQL.
 */
async function deleteMessageFromDb(msgId) {
  if (!pool) return;
  try {
    await pool.query(`DELETE FROM public_messages WHERE id = $1`, [msgId]);
  } catch (err) {
    console.error('Failed to delete message from DB:', err.message);
  }
}

/**
 * ניקוי כל ההודעות הציבוריות מ-PostgreSQL.
 */
async function clearPublicMessagesInDb() {
  if (!pool) return;
  try {
    await pool.query(`DELETE FROM public_messages`);
  } catch (err) {
    console.error('Failed to clear public messages in DB:', err.message);
  }
}

/**
 * מחיקת כל ההודעות הציבוריות של משתמש מסוים מ-PostgreSQL.
 */
async function deleteUserMessagesFromDb(nick) {
  if (!pool || !nick) return;
  try {
    await pool.query(`DELETE FROM public_messages WHERE LOWER(nick) = LOWER($1)`, [nick]);
  } catch (err) {
    console.error('Failed to delete user messages from DB:', err.message);
  }
}

function getDirectory() {
  const allEntries = [];
  const seenNicks = new Set();

  for (const [socketId, u] of users.entries()) {
    const key = u.nick.toLowerCase();
    seenNicks.add(key);
    allEntries.push({
      socketId,
      name: u.emoji + ' ' + u.nick,
      nick: u.nick,
      emoji: u.emoji,
      online: true
    });
  }

  for (const [key, u] of knownUsers.entries()) {
    if (seenNicks.has(key)) continue;
    allEntries.push({
      socketId: null,
      name: u.emoji + ' ' + u.nick,
      nick: u.nick,
      emoji: u.emoji,
      online: false,
      lastSeen: u.lastSeen || null
    });
  }

  return allEntries;
}

function broadcastStats() {
  io.emit('stats update', {
    onlineCount: users.size,
    directory: getDirectory()
  });
}

function getIsraelTime() {
  return new Date().toLocaleTimeString('he-IL', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Jerusalem'
  });
}

function isNickTaken(nick, excludeSocketId = null, clientId = null) {
  const target = (nick || '').trim().toLowerCase();
  if (!target) return false;
  for (const [socketId, u] of users.entries()) {
    if (excludeSocketId && socketId === excludeSocketId) continue;
    if ((u.nick || '').trim().toLowerCase() === target) {
      // אם זה אותו דפדפן (clientId זהה), זה רענון לגיטימי ולא כינוי תפוס
      if (clientId && u.clientId && u.clientId === clientId) {
        return false;
      }
      return true;
    }
  }
  return false;
}

function purgeUserData(nick, socketId = null) {
  if (!nick) return;
  const targetLower = nick.toLowerCase();
  knownUsers.delete(targetLower);

  const pendingTimer = pendingDisconnects.get(targetLower);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    pendingDisconnects.delete(targetLower);
  }

  // מחיקת כל ההודעות של המשתמש מהקבוצה הראשית (זיכרון + DB)
  for (let i = publicMessages.length - 1; i >= 0; i--) {
    if ((publicMessages[i].nick || '').toLowerCase() === targetLower) {
      publicMessages.splice(i, 1);
    }
  }
  deleteUserMessagesFromDb(nick);

  // מחיקת כל ההודעות הפרטיות של המשתמש
  for (let i = adminDmLogs.length - 1; i >= 0; i--) {
    const m = adminDmLogs[i];
    const a = (m.fromNick || m.fromName || '').toLowerCase();
    const b = (m.toNick || m.toName || '').toLowerCase();
    if (a === targetLower || b === targetLower) {
      adminDmLogs.splice(i, 1);
    }
  }

  // מחיקת המשתמש וכל ההודעות שלו מהקבוצות המותאמות
  for (const [groupId, group] of customGroups.entries()) {
    group.members = group.members.filter((m) => m.toLowerCase() !== targetLower);
    if (Array.isArray(group.messages)) {
      group.messages = group.messages.filter((m) => (m.nick || '').toLowerCase() !== targetLower);
    }
    if (group.members.length === 0) {
      customGroups.delete(groupId);
    }
  }

  io.emit('user purged', { nick, socketId });
  admins.forEach((adminId) => {
    io.to(adminId).emit('admin dm history', adminDmLogs);
  });
}

io.on('connection', (socket) => {
  // שליחת רשימת משתתפים מיד עם החיבור
  socket.emit('stats update', {
    onlineCount: users.size,
    directory: getDirectory()
  });

  socket.on('join chat', ({ nick, emoji, clientId }) => {
    const cleanNick = (nick || '').trim().slice(0, 20);
    const cleanClientId = (clientId || '').trim().slice(0, 80) || null;

    if (!cleanNick) {
      socket.emit('join error', 'יש להזין כינוי לפני הכניסה לצ׳אט.');
      return;
    }
    const nickLower = cleanNick.toLowerCase();
    if (bannedNicks.has(nickLower)) {
      socket.emit('join error', 'הכינוי הזה חסום לצמיתות מהצ׳אט.');
      return;
    }
    if (users.has(socket.id)) {
      socket.emit('join error', 'אתה כבר מחובר לצ׳אט.');
      return;
    }

    // אם המשתמש היה בהשהיית רענון קצרה, מבטלים את הניתוק הישן ומחברים את הסוקט החדש
    const pendingTimer = pendingDisconnects.get(nickLower);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingDisconnects.delete(nickLower);
    }

    // אם יש סוקט ישן מאותו דפדפן (clientId זהה) - מחליפים אותו בשקט
    if (cleanClientId) {
      for (const [oldId, oldUser] of users.entries()) {
        if (oldUser.nick.toLowerCase() === nickLower && oldUser.clientId === cleanClientId) {
          users.delete(oldId);
          admins.delete(oldId);
        }
      }
    }

    if (isNickTaken(cleanNick, socket.id, cleanClientId)) {
      socket.emit('join error', 'הכינוי "' + cleanNick + '" כבר תפוס. בחר כינוי אחר.');
      return;
    }

    const cleanEmoji = emoji || '😀';
    users.set(socket.id, {
      nick: cleanNick,
      emoji: cleanEmoji,
      room: 'general',
      online: true,
      clientId: cleanClientId
    });
    knownUsers.set(nickLower, { nick: cleanNick, emoji: cleanEmoji, lastSeen: getIsraelTime() });
    socket.join('general');

    socket.emit('join success', { nick: cleanNick, emoji: cleanEmoji });
    socket.emit('chat history', publicMessages);

    const myDms = adminDmLogs.filter(
      (m) => m.fromNick === cleanNick || m.toNick === cleanNick
    );
    socket.emit('private history', myDms);

    const myGroups = Array.from(customGroups.values()).filter((g) => g.members.includes(cleanNick));
    socket.emit('groups list', myGroups);

    broadcastStats();
  });

  socket.on('leave chat', () => {
    const user = users.get(socket.id);
    if (!user) return;
    const targetNick = user.nick;
    users.delete(socket.id);
    admins.delete(socket.id);
    purgeUserData(targetNick, socket.id);
    broadcastStats();
    socket.emit('left chat');
  });

  socket.on('chat message', async ({ room, text, replyTo, stickerId }) => {
    const user = users.get(socket.id);
    if (!user) return;
    const cleanStickerId = stickerId && ALLOWED_STICKERS.has(stickerId) ? stickerId : null;
    const cleanText = (text || '').trim().slice(0, 500);
    if (!cleanText && !cleanStickerId) return;

    const cleanReply =
      replyTo && typeof replyTo === 'object'
        ? {
            id: String(replyTo.id || '').slice(0, 40),
            nick: String(replyTo.nick || '').slice(0, 20),
            emoji: String(replyTo.emoji || '').slice(0, 8),
            text: String(replyTo.text || '').slice(0, 120)
          }
        : null;

    const msg = {
      id: 'msg-' + msgSeq++ + '-' + Date.now().toString(36),
      senderId: socket.id,
      nick: user.nick,
      emoji: user.emoji,
      room: room || 'general',
      text: cleanText,
      stickerId: cleanStickerId,
      replyTo: cleanReply,
      reactions: {},
      edited: false,
      time: getIsraelTime()
    };

    publicMessages.push(msg);
    if (publicMessages.length > 300) publicMessages.shift();

    await savePublicMessageToDb(msg);
    io.to(msg.room).emit('chat message', msg);
  });

  // תגובה באימוג'י להודעה ציבורית
  socket.on('toggle reaction', async ({ msgId, emoji }) => {
    const user = users.get(socket.id);
    if (!user || !msgId || !emoji) return;
    const msg = publicMessages.find((m) => m.id === msgId);
    if (!msg) return;

    if (!msg.reactions || typeof msg.reactions !== 'object') {
      msg.reactions = {};
    }

    if (msg.reactions[user.nick] === emoji) {
      delete msg.reactions[user.nick];
    } else {
      msg.reactions[user.nick] = emoji;
    }

    await updateReactionsInDb(msg.id, msg.reactions);
    io.to(msg.room || 'general').emit('reaction updated', {
      msgId: msg.id,
      reactions: msg.reactions
    });
  });

  // עריכת הודעה ציבורית
  socket.on('edit message', async ({ msgId, text }) => {
    const user = users.get(socket.id);
    if (!user || !msgId || !text || !text.trim()) return;
    const msg = publicMessages.find((m) => m.id === msgId);
    if (!msg) return;
    if (msg.nick !== user.nick && !admins.has(socket.id)) return;

    msg.text = text.trim().slice(0, 500);
    msg.edited = true;

    await updateMessageTextInDb(msg.id, msg.text);
    io.to(msg.room || 'general').emit('message edited', {
      msgId: msg.id,
      text: msg.text,
      edited: true
    });
  });

  // מחיקת הודעה ציבורית
  socket.on('delete message', async (msgId) => {
    const user = users.get(socket.id);
    if (!user || !msgId) return;
    const idx = publicMessages.findIndex((m) => m.id === msgId);
    if (idx === -1) return;
    const msg = publicMessages[idx];
    if (msg.nick !== user.nick && !admins.has(socket.id)) return;

    publicMessages.splice(idx, 1);
    await deleteMessageFromDb(msgId);
    io.to(msg.room || 'general').emit('message deleted', msgId);
  });

  // תגובה באימוג'י להודעה פרטית
  socket.on('toggle private reaction', ({ dmId, emoji }) => {
    const user = users.get(socket.id);
    if (!user || !dmId || !emoji) return;
    const dm = adminDmLogs.find((m) => m.id === dmId);
    if (!dm) return;

    if (!dm.reactions || typeof dm.reactions !== 'object') {
      dm.reactions = {};
    }

    if (dm.reactions[user.nick] === emoji) {
      delete dm.reactions[user.nick];
    } else {
      dm.reactions[user.nick] = emoji;
    }

    for (const [sid, u] of users.entries()) {
      if (u.nick === dm.fromNick || u.nick === dm.toNick || admins.has(sid)) {
        io.to(sid).emit('private reaction updated', {
          dmId: dm.id,
          reactions: dm.reactions
        });
      }
    }
  });

  // חיווי הקלדה בקבוצה הראשית
  socket.on('typing public', (isTyping) => {
    const user = users.get(socket.id);
    if (!user) return;
    socket.to('general').emit('user typing public', {
      nick: user.nick,
      emoji: user.emoji,
      isTyping: Boolean(isTyping)
    });
  });

  // חיווי הקלדה בפרטי (גלוי רק לנמען)
  socket.on('typing private', ({ targetId, isTyping }) => {
    const user = users.get(socket.id);
    if (!user || !targetId || !users.has(targetId)) return;
    io.to(targetId).emit('user typing private', {
      fromNick: user.nick,
      fromEmoji: user.emoji,
      isTyping: Boolean(isTyping)
    });
  });

  // שליחת הודעה פרטית
  socket.on('private message', ({ targetId, toNick, text }) => {
    const sender = users.get(socket.id);
    if (!sender) return;
    const cleanText = (text || '').trim().slice(0, 500);
    if (!cleanText) return;

    let recipientSocketId = targetId && users.has(targetId) ? targetId : null;
    if (!recipientSocketId && toNick) {
      for (const [sid, u] of users.entries()) {
        if (u.nick === toNick) {
          recipientSocketId = sid;
          break;
        }
      }
    }
    if (!recipientSocketId) return;

    const recipient = users.get(recipientSocketId);
    const dm = {
      id: 'dm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
      fromSocketId: socket.id,
      toSocketId: recipientSocketId,
      fromNick: sender.nick,
      fromEmoji: sender.emoji,
      toNick: recipient ? recipient.nick : toNick,
      toEmoji: recipient ? recipient.emoji : '😀',
      text: cleanText,
      reactions: {},
      edited: false,
      time: getIsraelTime()
    };

    adminDmLogs.push(dm);
    if (adminDmLogs.length > 500) adminDmLogs.shift();

    socket.emit('private message', dm);
    if (recipientSocketId !== socket.id) {
      io.to(recipientSocketId).emit('private message', dm);
    }

    admins.forEach((adminId) => {
      if (adminId !== socket.id && adminId !== recipientSocketId) {
        io.to(adminId).emit('admin dm log', dm);
      }
    });
  });

  // יצירת קבוצה מרובת משתתפים
  socket.on('create group', ({ name, memberNicks }) => {
    const user = users.get(socket.id);
    if (!user) return;
    const cleanName = (name || '').trim().slice(0, 30);
    if (!cleanName || !Array.isArray(memberNicks)) return;
    const membersSet = new Set([user.nick, ...memberNicks.filter(Boolean)]);
    const group = {
      id: 'grp-' + groupSeq++,
      name: cleanName,
      creator: user.nick,
      members: Array.from(membersSet),
      messages: []
    };
    customGroups.set(group.id, group);
    for (const [sid, u] of users.entries()) {
      if (group.members.includes(u.nick)) {
        io.to(sid).emit('group created', group);
      }
    }
  });

  socket.on('group message', ({ groupId, text }) => {
    const user = users.get(socket.id);
    const group = customGroups.get(groupId);
    if (!user || !group || !group.members.includes(user.nick)) return;
    const cleanText = (text || '').trim().slice(0, 500);
    if (!cleanText) return;
    const msg = {
      id: 'gmsg-' + msgSeq++,
      groupId,
      nick: user.nick,
      emoji: user.emoji,
      text: cleanText,
      time: getIsraelTime()
    };
    group.messages.push(msg);
    if (group.messages.length > 200) group.messages.shift();
    for (const [sid, u] of users.entries()) {
      if (group.members.includes(u.nick)) {
        io.to(sid).emit('group message', msg);
      }
    }
  });

  socket.on('admin login', (secret) => {
    if (secret === ADMIN_SECRET) {
      admins.add(socket.id);
      socket.emit('admin status', { isAdmin: true });
      socket.emit('reports list', reports);
      socket.emit('admin dm history', adminDmLogs);
    } else {
      socket.emit('admin status', { isAdmin: false, error: 'סיסמת מנהל שגויה.' });
    }
  });

  socket.on('admin logout', () => {
    admins.delete(socket.id);
    socket.emit('admin status', { isAdmin: false });
  });

  socket.on('admin clear public chat', async () => {
    if (!admins.has(socket.id)) return;
    publicMessages.length = 0;
    await clearPublicMessagesInDb();
    io.emit('public chat cleared');
  });

  socket.on('delete private conversation', ({ peerNick }) => {
    const user = users.get(socket.id);
    if (!user || !peerNick) return;
    const myNick = user.nick;
    for (let i = adminDmLogs.length - 1; i >= 0; i--) {
      const m = adminDmLogs[i];
      const a = m.fromNick || m.fromName;
      const b = m.toNick || m.toName;
      const match = (a === myNick && b === peerNick) || (a === peerNick && b === myNick);
      if (match) {
        adminDmLogs.splice(i, 1);
      }
    }
    socket.emit('private conversation cleared', { userA: myNick, userB: peerNick });
    const peerEntry = Array.from(users.entries()).find(([, u]) => u.nick === peerNick);
    if (peerEntry) {
      io.to(peerEntry[0]).emit('private conversation cleared', { userA: myNick, userB: peerNick });
    }
    admins.forEach((adminId) => {
      io.to(adminId).emit('admin dm history', adminDmLogs);
    });
  });

  socket.on('admin clear private chats', (payload) => {
    if (!admins.has(socket.id)) return;
    const userA = payload && payload.userA;
    const userB = payload && payload.userB;
    if (userA && userB) {
      const removedIds = [];
      for (let i = adminDmLogs.length - 1; i >= 0; i--) {
        const m = adminDmLogs[i];
        const a = m.fromNick || m.fromName;
        const b = m.toNick || m.toName;
        const match = (a === userA && b === userB) || (a === userB && b === userA);
        if (match) {
          removedIds.push(m.id);
          adminDmLogs.splice(i, 1);
        }
      }
      io.emit('private conversation cleared', { userA, userB, removedIds });
      admins.forEach((adminId) => {
        io.to(adminId).emit('admin dm history', adminDmLogs);
      });
    }
  });

  socket.on('admin kick', (payload) => {
    if (!admins.has(socket.id)) return;

    const targetId = typeof payload === 'string' ? payload : (payload && payload.socketId) || null;
    const requestedNick = typeof payload === 'object' && payload ? (payload.nick || '').trim() : null;

    let targetUser = targetId ? users.get(targetId) : null;
    let resolvedSocketId = targetId && users.has(targetId) ? targetId : null;

    if (!targetUser && requestedNick) {
      const nickLower = requestedNick.toLowerCase();
      for (const [sid, u] of users.entries()) {
        if ((u.nick || '').toLowerCase() === nickLower) {
          targetUser = u;
          resolvedSocketId = sid;
          break;
        }
      }
    }

    const targetNick = (targetUser && targetUser.nick) || requestedNick || null;
    if (!targetNick) return;

    bannedNicks.add(targetNick.toLowerCase());
    purgeUserData(targetNick, resolvedSocketId);

    if (resolvedSocketId) {
      const targetSocket = io.sockets.sockets.get(resolvedSocketId);
      if (targetSocket) {
        targetSocket.emit('kicked', 'נחסמת לצמיתות מהצ׳אט על ידי מנהל.');
        targetSocket.disconnect(true);
      }
      users.delete(resolvedSocketId);
      admins.delete(resolvedSocketId);
    }

    broadcastStats();
  });

  socket.on('resolve report', (reportId) => {
    if (!admins.has(socket.id)) return;
    const idx = reports.findIndex((r) => r.id === reportId);
    if (idx === -1) return;
    const [report] = reports.splice(idx, 1);

    io.to(report.reporterSocketId).emit('report resolved', {
      targetName: report.targetName,
      message: 'הדיווח שלך על ' + report.targetName + ' טופל.'
    });

    admins.forEach((adminId) => {
      io.to(adminId).emit('reports list', reports);
    });
  });

  // קבלת דיווח חדש ממשתמש ושליחה לכל המנהלים המחוברים
  socket.on('report user', ({ targetId, reason }) => {
    const reporter = users.get(socket.id);
    if (!reporter || !targetId) return;

    const target = users.get(targetId);
    if (!target) return;

    const report = {
      id: 'rep-' + reportSeq++,
      reporterSocketId: socket.id,
      reporterName: reporter.emoji + ' ' + reporter.nick,
      targetSocketId: targetId,
      targetNick: target.nick,
      targetName: target.emoji + ' ' + target.nick,
      reason: (reason || '').trim().slice(0, 300),
      time: getIsraelTime()
    };

    reports.push(report);
    admins.forEach((adminId) => {
      io.to(adminId).emit('reports list', reports);
    });
  });

  socket.on('disconnect', () => {
    const user = users.get(socket.id);
    if (user) {
      const nickLower = user.nick.toLowerCase();
      const snapshot = { nick: user.nick, emoji: user.emoji };

      knownUsers.set(nickLower, {
        nick: user.nick,
        emoji: user.emoji,
        lastSeen: getIsraelTime()
      });
      users.delete(socket.id);
      admins.delete(socket.id);

      const existingTimer = pendingDisconnects.get(nickLower);
      if (existingTimer) clearTimeout(existingTimer);

      const timer = setTimeout(() => {
        pendingDisconnects.delete(nickLower);
        const stillOnline = Array.from(users.values()).some(
          (u) => u.nick.toLowerCase() === nickLower
        );
        if (!stillOnline) {
          knownUsers.set(nickLower, {
            nick: snapshot.nick,
            emoji: snapshot.emoji,
            lastSeen: getIsraelTime()
          });
          broadcastStats();
        }
      }, 4500);

      pendingDisconnects.set(nickLower, timer);
      broadcastStats();
    }
  });
});

initDbAndLoadMessages().finally(() => {
  server.listen(PORT, () => {
    console.log('Server running on port ' + PORT);
  });
});
