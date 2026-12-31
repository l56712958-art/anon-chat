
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
const admins = new Set();
const reports = [];
let reportSeq = 1;
let msgSeq = 1;

function getDirectory() {
  return Array.from(users.entries()).map(([socketId, u]) => ({
    socketId: socketId,
    name: u.emoji + ' ' + u.nick,
    nick: u.nick,
    emoji: u.emoji,
    online: true
  }));
}

function broadcastStats() {
  io.emit('stats update', {
    onlineCount: users.size,
    directory: getDirectory()
  });
}

io.on('connection', (socket) => {
  socket.on('join chat', ({ nick, emoji }) => {
    const cleanNick = (nick || 'אנונימי').trim().slice(0, 20);
    const cleanEmoji = emoji || '😀';
    users.set(socket.id, { nick: cleanNick, emoji: cleanEmoji, room: 'general', online: true });
    socket.join('general');
    broadcastStats();
  });

  socket.on('update profile', ({ nick, emoji }) => {
    const existing = users.get(socket.id);
    if (!existing) return;
    const cleanNick = (nick || 'אנונימי').trim().slice(0, 20);
    const cleanEmoji = emoji || existing.emoji || '😀';
    users.set(socket.id, { ...existing, nick: cleanNick, emoji: cleanEmoji });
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
      time: new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })
    };
    io.to(msg.room).emit('chat message', msg);
  });

  socket.on('private message', ({ targetId, text }) => {
    const sender = users.get(socket.id);
    if (!sender || !text || !text.trim() || !users.has(targetId)) return;
    const payload = {
      fromId: socket.id,
      fromName: sender.emoji + ' ' + sender.nick,
      toId: targetId,
      text: text.trim().slice(0, 500),
      time: new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })
    };
    io.to(targetId).emit('private message', payload);
    socket.emit('private message', payload);
  });

  socket.on('report user', ({ targetId, reason }) => {
    const reporter = users.get(socket.id);
    const target = users.get(targetId);
    if (!reporter || !target) return;

    const report = {
      id: 'rep-' + (reportSeq++),
      reporterSocketId: socket.id,
      reporterName: reporter.emoji + ' ' + reporter.nick,
      targetSocketId: targetId,
      targetName: target.emoji + ' ' + target.nick,
      reason: (reason || 'ללא סיבה מצוינת').trim().slice(0, 200),
      time: new Date().toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })
    };
    reports.push(report);

    admins.forEach((adminId) => {
      io.to(adminId).emit('new report', report);
      io.to(adminId).emit('reports list', reports);
    });
  });

  socket.on('admin login', (secret) => {
    if (secret === ADMIN_SECRET) {
      admins.add(socket.id);
      socket.emit('admin status', { isAdmin: true });
      socket.emit('reports list', reports);
    } else {
      socket.emit('admin status', { isAdmin: false });
    }
  });

  socket.on('admin logout', () => {
    admins.delete(socket.id);
    socket.emit('admin status', { isAdmin: false });
  });

  socket.on('admin delete', (msgId) => {
    if (!admins.has(socket.id)) return;
    io.emit('message deleted', msgId);
  });

  socket.on('admin kick', (targetId) => {
    if (!admins.has(socket.id)) return;
    const targetSocket = io.sockets.sockets.get(targetId);
    if (targetSocket) {
      targetSocket.emit('kicked', 'הוצאת מהצ׳אט על ידי מנהל.');
      targetSocket.disconnect(true);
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
