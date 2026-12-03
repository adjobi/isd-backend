// Durcissement du temps réel (socket/socketManager.js) : WebSocket seul, petits messages,
// connexions par compte plafonnées, demandes « rejoindre » limitées.
const { test, describe, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { Server } = require("socket.io");
const { ChatSession } = require("../models/Chat");
const initSocket = require("../socket/socketManager");
const { socketOptions, MAX_SOCKETS_PER_USER, JOIN_LIMIT } = initSocket;
const { tokenFor } = require("./helpers");

const FAMILY_ID = "64b0000000000000000000a1";
const PROVIDER_ID = "64b0000000000000000000c1";
const SESSION_ID = "64b0000000000000000000d1";
const OFFER_ID = "64b0000000000000000000b1";

afterEach(() => mock.restoreAll());

describe("Options du serveur Socket.io", () => {
  test("WebSocket seul, messages de 16 Ko au plus, ouverture en 10 s", () => {
    assert.deepEqual(socketOptions(["https://isd.example"]), {
      cors: { origin: ["https://isd.example"] },
      transports: ["websocket"],
      maxHttpBufferSize: 16 * 1024,
      connectTimeout: 10 * 1000,
    });
  });

  test("vrai serveur : le long-polling est refusé", async () => {
    const server = http.createServer();
    const io = new Server(server, socketOptions([]));
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/socket.io/?EIO=4&transport=polling`);
      assert.equal(res.status, 400);
      assert.match(await res.text(), /Transport unknown/);
    } finally {
      io.close();
      await new Promise((r) => server.close(r));
    }
  });
});

describe("Limites par compte et par connexion", () => {
  const fakeIo = () => {
    const io = { mw: null, onConn: null };
    io.use = (fn) => { io.mw = fn; };
    io.on = (ev, fn) => { if (ev === "connection") io.onConn = fn; };
    io.in = () => ({ fetchSockets: async () => [] });
    return io;
  };
  let n = 0;
  const connect = async (io, id, role) => {
    const handlers = {};
    const socket = {
      handshake: { auth: { token: tokenFor(id, role) } }, data: {}, id: `hard-${++n}`, rooms: [], closed: false,
      join: (r) => socket.rooms.push(r), leave: (r) => { socket.rooms = socket.rooms.filter((x) => x !== r); },
      on: (ev, fn) => { handlers[ev] = fn; }, to: () => ({ emit() {} }),
      disconnect: () => { socket.closed = true; handlers.disconnect?.(); },
    };
    await new Promise((resolve, reject) => io.mw(socket, (err) => (err ? reject(err) : resolve())));
    io.onConn(socket);
    const join = (payload) => new Promise((resolve) => handlers["chat:join"](payload, resolve));
    return { socket, join, handlers };
  };

  test(`au-delà de ${MAX_SOCKETS_PER_USER} connexions d'un même compte, la plus ancienne est fermée`, async () => {
    const io = fakeIo();
    initSocket(io);
    const sockets = [];
    for (let i = 0; i < MAX_SOCKETS_PER_USER; i += 1) sockets.push((await connect(io, FAMILY_ID, "family")).socket);
    assert.ok(sockets.every((s) => !s.closed), "jusqu'à la limite : rien de fermé");
    const extra = (await connect(io, FAMILY_ID, "family")).socket;
    assert.equal(sockets[0].closed, true, "la plus ancienne est fermée");
    assert.ok(sockets.slice(1).every((s) => !s.closed) && !extra.closed, "les autres restent ouvertes");
    // Une connexion fermée normalement libère sa place.
    sockets[1].disconnect();
    const again = (await connect(io, FAMILY_ID, "family")).socket;
    assert.ok(!sockets[2].closed && !again.closed);
    // Un autre compte n'est pas concerné.
    const other = (await connect(io, PROVIDER_ID, "nanny")).socket;
    assert.equal(other.closed, false);
    for (const s of [...sockets, extra, again, other]) if (!s.closed) s.disconnect();
  });

  test(`« rejoindre » : ${JOIN_LIMIT.max} demandes par minute, puis refus sans requête en base`, async () => {
    const find = mock.method(ChatSession, "findById", () => ({ select() { return this; }, lean: async () => ({ _id: SESSION_ID, offerId: OFFER_ID, familyId: FAMILY_ID, providerId: PROVIDER_ID }) }));
    const io = fakeIo();
    initSocket(io);
    const { socket, join } = await connect(io, PROVIDER_ID, "nanny");
    for (let i = 0; i < JOIN_LIMIT.max; i += 1) assert.equal((await join({ sessionId: SESSION_ID })).ok, true, `demande ${i + 1}`);
    const calls = find.mock.callCount();
    const refused = await join({ sessionId: SESSION_ID });
    assert.deepEqual(refused, { ok: false, message: "Trop de demandes, réessayez dans un instant." });
    assert.equal(find.mock.callCount(), calls, "aucune requête en base après la limite");
    // Une minute plus tard, c'est de nouveau permis.
    socket.data.joinTimes = socket.data.joinTimes.map((t) => t - JOIN_LIMIT.windowMs);
    assert.equal((await join({ sessionId: SESSION_ID })).ok, true);
    socket.disconnect();
  });
});
