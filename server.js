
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
const knownUsers = new Map(); // כל המשתמשים שנכנסו לצ'אט (גם לא מחוברים)
const bannedNicks = new Set(); // כינויים חסומים לצמיתות
const bannedIps = new Set();   // כתובות IP חסומות לצמיתות
const admins = new Set();
const reports = [];
const publicMessages = []; // היסטוריית הקבוצה הכללית
const adminDmLogs = []; // היסטוריית הודעות פרטיות (גם למנהלים וגם לשחזור)
let reportSeq = 1;
let msgSeq = 1;
let dmSeq = 1;

function getClientIp(socket) {
  const fwd = socket.handshake.headers['x-forwarded-for'];
  if (fwd && typeof fwd === 'string') {
    return fwd.split(',')[0].trim();
  }
  return socket.handshake.address || '';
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
      online: false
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

io.on('connection', (socket) => {
  // שליחת רשימת משתתפים מיד עם החיבור
  socket.emit('stats update', {
    onlineCount: users.size,
    directory: getDirectory()
  });

  socket.on('join chat', ({ nick, emoji }) => {
    const cleanNick = (nick || '').trim().slice(0, 20);
    const clientIp = getClientIp(socket);

    if (clientIp && bannedIps.has(clientIp)) {
      socket.emit('join error', 'נחסמת לצמיתות מהצ׳אט ואינך יכול להתחבר יותר.');
      return;
    }
    if (!cleanNick) {
      socket.emit('join error', 'יש להזין כינוי לפני הכניסה לצ׳אט.');
      return;
    }
    if (bannedNicks.has(cleanNick.toLowerCase())) {
      socket.emit('join error', 'הכינוי הזה חסום לצמיתות מהצ׳אט.');
      return;
    }
    if (users.has(socket.id)) {
      socket.emit('join error', 'אתה כבר מחובר לצ׳אט.');
      return;
    }
    if (isNickTaken(cleanNick, socket.id)) {
      socket.emit('join error', 'הכינוי "' + cleanNick + '" כבר תפוס. בחר כינוי אחר.');
      return;
    }

    const cleanEmoji = emoji || '😀';
    users.set(socket.id, { nick: cleanNick, emoji: cleanEmoji, room: 'general', online: true });
    knownUsers.set(cleanNick.toLowerCase(), { nick: cleanNick, emoji: cleanEmoji });
    socket.join('general');

    socket.emit('join success', { nick: cleanNick, emoji: cleanEmoji });
    socket.emit('chat history', publicMessages);

    const myDms = adminDmLogs.filter(
      (m) => m.fromNick === cleanNick || m.toNick === cleanNick
    );
    socket.emit('private history', myDms);

    broadcastStats();
  });

  socket.on('update profile', ({ nick, emoji }) => {
    const existing = users.get(socket.id);
    if (!existing) return;
    const cleanNick = (nick || '').trim().slice(0, 20);
    if (!cleanNick) {
      socket.emit('profile error', 'יש להזין כינוי תקין.');
      return;
    }
    if (bannedNicks.has(cleanNick.toLowerCase())) {
      socket.emit('profile error', 'הכינוי הזה חסום לצמיתות.');
      return;
    }
    if (isNickTaken(cleanNick, socket.id)) {
      socket.emit('profile error', 'הכינוי "' + cleanNick + '" כבר תפוס על ידי משתמש אחר.');
      return;
    }
    const cleanEmoji = emoji || existing.emoji || '😀';
    knownUsers.delete(existing.nick.toLowerCase());
    users.set(socket.id, { ...existing, nick: cleanNick, emoji: cleanEmoji });
    knownUsers.set(cleanNick.toLowerCase(), { nick: cleanNick, emoji: cleanEmoji });
    socket.emit('profile updated', { nick: cleanNick, emoji: cleanEmoji });
    broadcastStats();
  });

  socket.on('chat message', ({ room, text, replyTo }) => {
    const user = users.get(socket.id);
    if (!user || !text || !text.trim()) return;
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
      text: text.trim().slice(0, 500),
      replyTo: cleanReply,
      reactions: {},
      edited: false,
      time: getIsraelTime()
    };
    publicMessages.push(msg);
    if (publicMessages.length > 300) publicMessages.shift();
    io.to(msg.room).emit('chat message', msg);
  });

  socket.on('edit message', ({ msgId, text }) => {
    const user = users.get(socket.id);
    const cleanText = (text || '').trim().slice(0, 500);
    if (!msgId || !cleanText) return;
    const msg = publicMessages.find((m) => m.id === msgId);
    if (!msg) return;
    const isOwner = msg.senderId === socket.id || (user && msg.nick === user.nick);
    if (!isOwner && !admins.has(socket.id)) return;
    msg.text = cleanText;
    msg.edited = true;
    io.emit('message edited', { msgId, text: msg.text, edited: true });
  });

  socket.on('delete message', (msgId) => {
    const user = users.get(socket.id);
    const idx = publicMessages.findIndex((m) => m.id === msgId);
    if (idx === -1) return;
    const msg = publicMessages[idx];
    const isOwner = msg.senderId === socket.id || (user && msg.nick === user.nick);
    if (!isOwner && !admins.has(socket.id)) return;
    publicMessages.splice(idx, 1);
    io.emit('message deleted', msgId);
  });

  socket.on('toggle reaction', ({ msgId, emoji }) => {
    const user = users.get(socket.id);
    if (!user || !msgId || !emoji) return;
    const msg = publicMessages.find((m) => m.id === msgId);
    if (!msg) return;
    if (!msg.reactions) msg.reactions = {};
    const key = user.nick;
    if (msg.reactions[key] === emoji) {
      delete msg.reactions[key];
    } else {
      msg.reactions[key] = emoji;
    }
    io.emit('reaction updated', { msgId, reactions: msg.reactions });
  });

  socket.on('private message', ({ targetId, text }) => {
    const sender = users.get(socket.id);
    if (!sender || !text || !text.trim() || !users.has(targetId)) return;
    const recipient = users.get(targetId);
    const payload = {
      id: 'dm-' + (dmSeq++),
      fromId: socket.id,
      fromNick: sender.nick,
      fromEmoji: sender.emoji,
      fromName: sender.emoji + ' ' + sender.nick,
      toId: targetId,
      toNick: recipient.nick,
      toEmoji: recipient.emoji,
      toName: recipient.emoji + ' ' + recipient.nick,
      text: text.trim().slice(0, 500),
      reactions: {},
      edited: false,
      time: getIsraelTime()
    };
    io.to(targetId).emit('private message', payload);
    socket.emit('private message', payload);

    adminDmLogs.push(payload);
    if (adminDmLogs.length > 300) adminDmLogs.shift();
    admins.forEach((adminId) => {
      if (adminId !== socket.id && adminId !== targetId) {
        io.to(adminId).emit('admin dm log', payload);
      }
    });
  });

  socket.on('edit private message', ({ dmId, text }) => {
    const user = users.get(socket.id);
    const cleanText = (text || '').trim().slice(0, 500);
    if (!dmId || !cleanText) return;
    const msg = adminDmLogs.find((m) => m.id === dmId);
    if (!msg) return;
    const isOwner = msg.fromId === socket.id || (user && msg.fromNick === user.nick);
    if (!isOwner && !admins.has(socket.id)) return;
    msg.text = cleanText;
    msg.edited = true;
    io.emit('private message edited', { dmId, text: msg.text, edited: true });
  });

  socket.on('delete private message', (dmId) => {
    const user = users.get(socket.id);
    const idx = adminDmLogs.findIndex((m) => m.id === dmId);
    if (idx === -1) return;
    const msg = adminDmLogs[idx];
    const isOwner = msg.fromId === socket.id || (user && msg.fromNick === user.nick);
    if (!isOwner && !admins.has(socket.id)) return;
    adminDmLogs.splice(idx, 1);
    io.emit('private message deleted', dmId);
  });

  socket.on('toggle private reaction', ({ dmId, emoji }) => {
    const user = users.get(socket.id);
    if (!user || !dmId || !emoji) return;
    const msg = adminDmLogs.find((m) => m.id === dmId);
    if (!msg) return;
    if (!msg.reactions) msg.reactions = {};
    const key = user.nick;
    if (msg.reactions[key] === emoji) {
      delete msg.reactions[key];
    } else {
      msg.reactions[key] = emoji;
    }
    io.emit('private reaction updated', { dmId, reactions: msg.reactions });
  });

  socket.on('report user', ({ targetId, reason }) => {
    const reporter = users.get(socket.id);
    const target = users.get(targetId);
    if (!reporter || !target) return;
    const rep = {
      id: 'rep-' + (reportSeq++),
      reporterSocketId: socket.id,
      reporterName: reporter.emoji + ' ' + reporter.nick,
      targetSocketId: targetId,
      targetName: target.emoji + ' ' + target.nick,
      reason: (reason || '').trim().slice(0, 300),
      time: getIsraelTime()
    };
    reports.push(rep);
    admins.forEach((adminId) => {
      io.to(adminId).emit('reports list', reports);
    });
  });

  socket.on('admin login', (secret) => {
    if (secret === ADMIN_SECRET) {
      admins.add(socket.id);
      socket.emit('admin status', { isAdmin: true });
      socket.emit('reports list', reports);
      socket.emit('admin dm history', adminDmLogs);
    } else {
      socket.emit('admin status', { isAdmin: false });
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

    if (targetSocket) {
      const targetIp = getClientIp(targetSocket);
      if (targetIp) bannedIps.add(targetIp);
    }

    if (targetNick) {
      bannedNicks.add(targetNick.toLowerCase());
      knownUsers.delete(targetNick.toLowerCase());
      for (let i = adminDmLogs.length - 1; i >= 0; i--) {
        const m = adminDmLogs[i];
        const a = m.fromNick || m.fromName;
        const b = m.toNick || m.toName;
        if (a === targetNick || b === targetNick) {
          adminDmLogs.splice(i, 1);
        }
      }
      io.emit('user purged', { nick: targetNick, socketId: targetId });
      admins.forEach((adminId) => {
        io.to(adminId).emit('admin dm history', adminDmLogs);
      });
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
      users.delete(socket.id);
      admins.delete(socket.id);
      broadcastStats();
    }
  });
});

server.listen(PORT, () => {
  console.log('Server running on port ' + PORT);
});
