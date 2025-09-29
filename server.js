// server.js
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Serve static frontend from /public folder
app.use(express.static(path.join(__dirname, 'public')));

// Protected (system) channels — cannot be deleted
const PROTECTED = ["Общий","Игры","Работа","Творчество"];

// In-memory channel storage
// channels[name] = {
//   users: { socketId: { name, removed } },
//   messages: [ { name, mess, channel, userId, time } ],
//   creatorId
// }
let channels = {
  "Общий": { users: {}, messages: [], creatorId: null },
  "Игры": { users: {}, messages: [], creatorId: null },
  "Работа": { users: {}, messages: [], creatorId: null },
  "Творчество": { users: {}, messages: [], creatorId: null }
};

// Temporary usernames before joining a channel
let pendingNames = {};

// Dummy persistence (currently disabled — fresh state after restart)
function saveChannelsSnapshot() {}

// Convert channel.users object into array for client
function getUsersArray(channelName) {
  const c = channels[channelName];
  if (!c) return [];
  return Object.entries(c.users).map(([id, u]) => ({
    id,
    name: u.name || "(Без имени)",
    removed: !!u.removed
  }));
}

// === Socket.IO handlers ===
io.on('connection', socket => {
  console.log('connected', socket.id);

  // Client requests list of channels
  socket.on('get channels', () => {
    socket.emit('channels list', channels);
  });

  // Join channel
  socket.on('join channel', (channelName) => {
    if (!channels[channelName]) {
      socket.emit('error', 'Канал не найден');
      return;
    }

    // Remove from all other channels
    for (const ch in channels) {
      if (channels[ch].users[socket.id]) {
        try { socket.leave(ch); } catch(e) {}
        delete channels[ch].users[socket.id];
        io.to(ch).emit('update users', getUsersArray(ch));
      }
    }

    // Add to new channel
    socket.join(channelName);
    const nameToSet = pendingNames[socket.id]
      ? pendingNames[socket.id]
      : (channels[channelName].users[socket.id]
        ? channels[channelName].users[socket.id].name
        : "Без имени");

    channels[channelName].users[socket.id] = { name: nameToSet, removed: false };
    if (pendingNames[socket.id]) delete pendingNames[socket.id];

    // Send history, creator, and user list
    socket.emit('message history', channels[channelName].messages || []);
    socket.emit('channel creator', { creatorId: channels[channelName].creatorId });
    io.to(channelName).emit('update users', getUsersArray(channelName));
    io.emit('channels list', channels);
    saveChannelsSnapshot();
  });

  // Create channel
  socket.on('create channel', (name) => {
    name = (name||"").trim();
    if (!name) return;
    if (channels[name]) {
      socket.emit('error', 'Канал уже существует');
      return;
    }

    channels[name] = { users: {}, messages: [], creatorId: socket.id };
    saveChannelsSnapshot();
    io.emit('channel created', name);
    io.emit('channels list', channels);

    // Move creator into new channel
    for (const ch in channels) {
      if (channels[ch].users[socket.id]) {
        delete channels[ch].users[socket.id];
        io.to(ch).emit('update users', getUsersArray(ch));
      }
    }
    channels[name].users[socket.id] = { name: pendingNames[socket.id] || "Без имени", removed: false };
    socket.join(name);
    socket.emit('created and joined', name);
    io.to(name).emit('update users', getUsersArray(name));
  });

  // Delete channel (only creator, not system)
  socket.on('delete channel', (channelName) => {
    if (!channels[channelName]) return;
    if (channels[channelName].creatorId !== socket.id) return;
    if (PROTECTED.includes(channelName)) return;

    io.to(channelName).emit('channel deleted', channelName);

    // Move users to "Общий"
    const usersToMove = Object.keys(channels[channelName].users);
    delete channels[channelName];
    io.emit('channels list', channels);

    usersToMove.forEach(uid => {
      try {
        const s = io.sockets.sockets.get(uid);
        if (s) {
          s.leave(channelName);
          s.join('Общий');
          channels['Общий'].users[uid] = channels['Общий'].users[uid] || { name: "Без имени", removed: false };
          io.to(uid).emit('message history', channels['Общий'].messages);
          io.to(uid).emit('channel creator', { creatorId: channels['Общий'].creatorId });
        }
      } catch(e){}
    });

    for (const ch in channels) io.to(ch).emit('update users', getUsersArray(ch));
  });

  // Set username
  socket.on('set name', (name) => {
    name = (name||"").trim() || "Без имени";
    let applied = false;
    for (const ch in channels) {
      if (channels[ch].users[socket.id]) {
        channels[ch].users[socket.id].name = name;
        io.to(ch).emit('update users', getUsersArray(ch));
        applied = true;
      }
    }
    if (!applied) {
      pendingNames[socket.id] = name;
    }
    saveChannelsSnapshot();
  });

  // Send message
  socket.on('send mess', (data) => {
    if (!data || !data.channel || !channels[data.channel]) {
      socket.emit('error', 'Канал не существует.');
      return;
    }
    const ch = channels[data.channel];
    const user = ch.users[socket.id];
    if (!user || user.removed) {
      socket.emit('error', 'Вы не в этом канале или были удалены.');
      return;
    }

    const msg = {
      name: data.name || user.name || "Без имени",
      mess: data.mess || "",
      channel: data.channel,
      userId: socket.id,
      time: new Date().toISOString()
    };
    ch.messages.push(msg);

    // Keep history max 500 messages
    if (ch.messages.length > 500) ch.messages.shift();

    io.to(data.channel).emit('message', msg);
    saveChannelsSnapshot();
  });

  // Request history
  socket.on('get message history', (channelName) => {
    if (!channels[channelName]) return;
    socket.emit('message history', channels[channelName].messages);
  });

  // Request channel creator
  socket.on('get creator', (channelName) => {
    if (!channels[channelName]) return;
    socket.emit('channel creator', { creatorId: channels[channelName].creatorId });
  });

  // Remove user (only creator)
  socket.on('remove user', ({ channel, userId }) => {
    if (!channels[channel]) return;
    if (channels[channel].creatorId !== socket.id) return;
    if (!channels[channel].users[userId]) return;

    channels[channel].users[userId].removed = true;
    saveChannelsSnapshot();

    const sock = io.sockets.sockets.get(userId);
    if (sock) {
      sock.leave(channel);
      sock.emit('removed from channel', channel);

      // Move to "Общий"
      sock.join('Общий');
      channels['Общий'].users[userId] = channels['Общий'].users[userId] ||
        { name: channels[channel].users[userId].name || "Без имени", removed: false };

      io.to(userId).emit('message history', channels['Общий'].messages);
      io.to('Общий').emit('update users', getUsersArray('Общий'));
    }

    io.to(channel).emit('update users', getUsersArray(channel));
  });

  // Handle disconnect
  socket.on('disconnect', () => {
    console.log('disconnect', socket.id);
    for (const ch in channels) {
      if (channels[ch].users[socket.id]) {
        delete channels[ch].users[socket.id];
        io.to(ch).emit('update users', getUsersArray(ch));
      }
    }
    if (pendingNames[socket.id]) delete pendingNames[socket.id];
  });

}); // connection

// Start server
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Server started on', PORT));
