const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
app.use(express.static("public"));

const rooms = new Map();
const makeCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, "0");

function snapshot(room) {
  return {
    code: room.code,
    fen: room.game.fen(),
    pgn: room.game.pgn(),
    turn: room.game.turn(),
    players: room.players,
    status: room.status,
    result: room.result,
    drawOffer: room.drawOffer,
    undoOffer: room.undoOffer,
    clocks: room.clocks,
    lastMove: room.lastMove,
    moveCount: room.game.history().length
  };
}
function emitRoom(room) { io.to(room.code).emit("state", snapshot(room)); }
function getRoom(socket) {
  const code = socket.data.roomCode;
  return code && rooms.get(code);
}
function playerColor(room, socket) {
  if (room.players.w?.id === socket.id) return "w";
  if (room.players.b?.id === socket.id) return "b";
  return null;
}
function finish(room, result) {
  room.status = "finished";
  room.result = result;
  room.drawOffer = null;
  room.undoOffer = null;
  emitRoom(room);
}
function tickRoom(room) {
  if (room.status !== "playing" || !room.clockRunningAt) return;
  const now = Date.now();
  const elapsed = now - room.clockRunningAt;
  const color = room.game.turn();
  room.clocks[color] = Math.max(0, room.clocks[color] - elapsed);
  room.clockRunningAt = now;
  if (room.clocks[color] <= 0) finish(room, color === "w" ? "Black wins on time" : "White wins on time");
}

io.on("connection", socket => {
  socket.on("createRoom", ({ name, minutes } = {}, cb = () => {}) => {
    let code;
    do { code = makeCode(); } while (rooms.has(code));
    const mins = Math.min(180, Math.max(1, Number(minutes) || 10));
    const room = {
      code, game: new Chess(), players: { w: { id: socket.id, name: String(name || "白方").slice(0, 18) }, b: null },
      status: "waiting", result: null, drawOffer: null, undoOffer: null,
      clocks: { w: mins * 60 * 1000, b: mins * 60 * 1000 }, clockRunningAt: null,
      initialMs: mins * 60 * 1000, lastMove: null, history: []
    };
    rooms.set(code, room);
    socket.join(code); socket.data.roomCode = code;
    cb({ ok: true, code, color: "w" });
    emitRoom(room);
  });

  socket.on("joinRoom", ({ code, name } = {}, cb = () => {}) => {
    code = String(code || "").replace(/\D/g, "").slice(0, 6);
    const room = rooms.get(code);
    if (!room) return cb({ ok: false, error: "没有找到这个房间，请检查 6 位房间号。" });
    if (room.players.b && room.players.b.id !== socket.id) return cb({ ok: false, error: "房间已满，当前已有两位玩家。" });
    if (room.players.w?.id === socket.id || room.players.b?.id === socket.id) return cb({ ok: false, error: "你已经在这个房间里。" });
    room.players.b = { id: socket.id, name: String(name || "黑方").slice(0, 18) };
    room.status = "playing";
    room.clockRunningAt = Date.now();
    socket.join(code); socket.data.roomCode = code;
    cb({ ok: true, code, color: "b" });
    emitRoom(room);
  });

  socket.on("move", ({ from, to, promotion } = {}, cb = () => {}) => {
    const room = getRoom(socket); if (!room) return cb({ ok: false, error: "你不在房间中。" });
    tickRoom(room);
    const color = playerColor(room, socket);
    if (!color || room.status !== "playing") return cb({ ok: false, error: "当前不能落子。" });
    if (room.game.turn() !== color) return cb({ ok: false, error: "还没轮到你。" });
    try {
      const move = room.game.move({ from, to, promotion: promotion || "q" });
      room.lastMove = { from, to, san: move.san };
      room.drawOffer = null; room.undoOffer = null;
      if (room.game.isCheckmate()) finish(room, color === "w" ? "White wins by checkmate" : "Black wins by checkmate");
      else if (room.game.isDraw()) finish(room, "Draw");
      else emitRoom(room);
      cb({ ok: true });
    } catch (e) { cb({ ok: false, error: "这步棋不合法。" }); }
  });

  socket.on("offerDraw", cb => {
    const room = getRoom(socket); const color = room && playerColor(room, socket);
    if (!room || !color || room.status !== "playing") return cb?.({ ok: false });
    room.drawOffer = color; emitRoom(room); cb?.({ ok: true });
  });
  socket.on("respondDraw", ({ accept } = {}, cb = () => {}) => {
    const room = getRoom(socket); const color = room && playerColor(room, socket);
    if (!room || !color || !room.drawOffer || room.drawOffer === color) return cb({ ok: false });
    if (accept) finish(room, "Draw agreed");
    else { room.drawOffer = null; emitRoom(room); }
    cb({ ok: true });
  });
  socket.on("offerUndo", cb => {
    const room = getRoom(socket); const color = room && playerColor(room, socket);
    if (!room || !color || room.status !== "playing" || !room.game.history().length) return cb?.({ ok: false });
    room.undoOffer = color; emitRoom(room); cb?.({ ok: true });
  });
  socket.on("respondUndo", ({ accept } = {}, cb = () => {}) => {
    const room = getRoom(socket); const color = room && playerColor(room, socket);
    if (!room || !color || !room.undoOffer || room.undoOffer === color) return cb({ ok: false });
    if (accept) {
      room.game.undo();
      room.lastMove = null;
      room.clocks.w = Math.min(room.initialMs, room.clocks.w + 0);
      room.undoOffer = null; room.drawOffer = null; room.status = "playing";
      room.clockRunningAt = Date.now();
      emitRoom(room);
    } else { room.undoOffer = null; emitRoom(room); }
    cb({ ok: true });
  });
  socket.on("resign", cb => {
    const room = getRoom(socket); const color = room && playerColor(room, socket);
    if (!room || !color || room.status !== "playing") return cb?.({ ok: false });
    finish(room, color === "w" ? "Black wins — White resigned" : "White wins — Black resigned");
    cb?.({ ok: true });
  });
  socket.on("rematch", cb => {
    const room = getRoom(socket); const color = room && playerColor(room, socket);
    if (!room || !color) return cb?.({ ok: false });
    room.rematchVotes = room.rematchVotes || new Set();
    room.rematchVotes.add(color);
    if (room.rematchVotes.size === 2) {
      room.game = new Chess(); room.status = "playing"; room.result = null;
      room.clocks = { w: room.initialMs, b: room.initialMs };
      room.clockRunningAt = Date.now(); room.lastMove = null;
      room.drawOffer = null; room.undoOffer = null; room.rematchVotes.clear();
    }
    emitRoom(room); cb?.({ ok: true });
  });

  socket.on("disconnect", () => {
    const room = getRoom(socket); if (!room) return;
    const color = playerColor(room, socket);
    if (color && room.players[color]) room.players[color].online = false;
    io.to(room.code).emit("opponentDisconnected", { color });
    emitRoom(room);
    socket.data.roomCode = null;
  });
});

setInterval(() => {
  for (const room of rooms.values()) {
    if (room.status === "playing") {
      tickRoom(room);
      io.to(room.code).emit("clock", room.clocks);
    }
  }
}, 500);

server.listen(PORT, () => console.log(`CHESS ROYALE running on http://localhost:${PORT}`));
