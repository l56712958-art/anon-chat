
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const ADMIN_SECRET = process.env.ADMIN_SECRET || '1234';

app.use(express.static(path.join(__dirname, 'public')));

const users = new Map();
const knownUsers = new Map(); // כל המשתמשים שנכנסו לצ'אט (כולל lastSeen)
const pendingDisconnects = new Map(); // השהיה קצרה לניתוק ברענון (nickLower -> timeout)
const bannedNicks = new Set(); // כינויים חסומים לצמיתות
const admins = new Set();
const reports = [];
const publicMessages = []; // היסטוריית הקבוצה הכללית
const adminDmLogs = []; // היסטוריית הודעות פרטיות (גם למנהלים וגם לשחזור)
const customGroups = new Map(); // קבוצות מרובות משתתפים
const ALLOWED_STICKERS = new Set(['lol', 'heart', 'thumbsup', 'fire', 'wow', 'clap']);
let reportSeq = 1;
let msgSeq = 1;
let dmSeq = 1;
let groupSeq = 1;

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

function isNickTaken(nick, excludeSocketId = null) {
  const target = (nick || '').trim().toLowerCase();
  if (!target) return false;
  for (const [socketId, u] of users.entries()) {
    if (excludeSocketId && socketId === excludeSocketId) continue;
    if ((u.nick || '').trim().toLowerCase() === target) {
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

  for (let i = adminDmLogs.length - 1; i >= 0; i--) {
    const m = adminDmLogs[i];
    const a = m.fromNick || m.fromName;
    const b = m.toNick || m.toName;
    if (a === nick || b === nick) {
      adminDmLogs.splice(i, 1);
    }
  }

  for (const [groupId, group] of customGroups.entries()) {
    if (group.members.includes(nick)) {
      group.members = group.members.filter((m) => m !== nick);
      if (group.members.length === 0) {
        customGroups.delete(groupId);
      }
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

  socket.on('join chat', ({ nick, emoji }) => {
    const cleanNick = (nick || '').trim().slice(0, 20);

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

    // ניקוי סוקטים ישנים לאותו כינוי למניעת "כינוי תפוס" ברענון
    for (const [oldId, oldUser] of users.entries()) {
      if (oldUser.nick.toLowerCase() === nickLower) {
        users.delete(oldId);
        admins.delete(oldId);
      }
    }

    if (isNickTaken(cleanNick, socket.id)) {
      socket.emit('join error', 'הכינוי "' + cleanNick + '" כבר תפוס. בחר כינוי אחר.');
      return;
    }

    const cleanEmoji = emoji || '😀';
    users.set(socket.id, { nick: cleanNick, emoji: cleanEmoji, room: 'general', online: true });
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

  socket.on('chat message', ({ room, text, replyTo, stickerId }) => {
    const user = users.get(socket.id);
    if (!user) return;
    const cleanStickerId = stickerId && ALLOWED_STICKERS.has(stickerId) ? stickerId : null;
    const cleanText = (text || '').trim().slice(0, 500);
    if (!cleanText && !cleanStickerId) return;
    const cleanReply = replyTo && typeof replyTo === 'object' ? {
      id: String(replyTo.id || '').slice(0, 40),
      nick: String(replyTo.nick || '').slice(0, 20),
      emoji: String(replyTo.emoji || '').slice(0, 8),
      text: String(replyTo.text || '').slice(0, 120)
    } : null;
    const msg = {
      id: 'msg-' + (msgSeq++),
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
    io.to(msg.room).emit('chat message', msg);
  });

  // תגובה באימוג'י להודעה ציבורית
  socket.on('toggle reaction', ({ msgId, emoji }) => {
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

    io.to(msg.room || 'general').emit('reaction updated', {
      msgId: msg.id,
      reactions: msg.reactions
    });
  });

  // עריכת הודעה ציבורית
  socket.on('edit message', ({ msgId, text }) => {
    const user = users.get(socket.id);
    if (!user || !msgId || !text || !text.trim()) return;
    const msg = publicMessages.find((m) => m.id === msgId);
    if (!msg) return;
    if (msg.nick !== user.nick && !admins.has(socket.id)) return;

    msg.text = text.trim().slice(0, 500);
    msg.edited = true;
    io.to(msg.room || 'general').emit('message edited', {
      msgId: msg.id,
      text: msg.text,
      edited: true
    });
  });

  // מחיקת הודעה ציבורית
  socket.on('delete message', (msgId) => {
    const user = users.get(socket.id);
    if (!user || !msgId) return;
    const idx = publicMessages.findIndex((m) => m.id === msgId);
    if (idx === -1) return;
    const msg = publicMessages[idx];
    if (msg.nick !== user.nick && !admins.has(socket.id)) return;

    publicMessages.splice(idx, 1);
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
      isTyping: !!isTyping
    });
  });

  // חיווי הקלדה בפרטי (גלוי רק לנמען)
  socket.on('typing private', ({ targetId, isTyping }) => {
    const user = users.get(socket.id);
    if (!user || !targetId || !users.has(targetId)) return;
    io.to(targetId).emit('user typing private', {
      fromNick: user.nick,
      fromEmoji: user.emoji,
      isTyping: !!isTyping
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
      id: 'grp-' + (groupSeq++),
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
      id: 'gmsg-' + (msgSeq++),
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

  socket.on('admin logout', () => {
    admins.delete(socket.id);
    socket.emit('admin status', { isAdmin: false });
  });

  socket.on('admin clear public chat', () => {
    if (!admins.has(socket.id)) return;
    publicMessages.length = 0;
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
    }
  });

  socket.on('admin kick', (targetId) => {
    if (!admins.has(socket.id)) return;
    const targetUser = users.get(targetId);
    const targetNick = targetUser ? targetUser.nick : null;
    const targetSocket = io.sockets.sockets.get(targetId);

    if (targetNick) {
      bannedNicks.add(targetNick.toLowerCase());
      purgeUserData(targetNick, targetId);
    }

    if (targetSocket) {
      targetSocket.emit('kicked', 'נחסמת לצמיתות מהצ׳אט על ידי מנהל.');
      targetSocket.disconnect(true);
    }

    if (targetUser) {
      users.delete(targetId);
      admins.delete(targetId);
      broadcastStats();
    }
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

  socket.on('disconnect', () => {
    const user = users.get(socket.id);
    if (user) {
      const nickLower = user.nick.toLowerCase();
      const wasAdmin = admins.has(socket.id);
      const snapshot = { nick: user.nick, emoji: user.emoji, wasAdmin };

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

server.listen(PORT, () => {
  console.log('Server running on port ' + PORT);
});
