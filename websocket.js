// Section J — real-time layer. Rooms:
//   admin_room       — admin dashboard: new bookings, chat, job status changes
//   calendar:<date>  — anyone viewing that date's availability
//   chat:<customerId> — that customer's chat thread (admin + the customer)
//   staff:<staffId>  — a delivery staff member's own job feed
//   user:<userId>    — personal notifications
//
// Socket.IO automatically falls back to polling and reconnects when the
// WebSocket connection drops.
const { Server } = require('socket.io');
const { verifyAccessToken } = require('./utils/auth');

function initWebsocket(httpServer) {
  const corsOrigin = process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(',').map((origin) => origin.trim())
    : '*';
  const io = new Server(httpServer, {
    cors: { origin: corsOrigin },
  });

  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('Authentication required'));
      socket.user = verifyAccessToken(token);
      next();
    } catch (err) {
      next(new Error('Invalid or expired token'));
    }
  });

  io.on('connection', (socket) => {
    const { role, sub, linked_staff_id, linked_customer_id } = socket.user;

    socket.join(`user:${sub}`);
    if (role === 'admin' || role === 'superadmin') socket.join('admin_room');
    if (role === 'delivery_staff' && linked_staff_id) socket.join(`staff:${linked_staff_id}`);
    if (role === 'customer' && linked_customer_id) socket.join(`chat:${linked_customer_id}`);

    socket.on('watch_calendar', (date) => {
      socket.join(`calendar:${date}`);
    });
    socket.on('unwatch_calendar', (date) => {
      socket.leave(`calendar:${date}`);
    });
    socket.on('watch_chat', (customerId) => {
      if (role === 'admin' || role === 'superadmin') socket.join(`chat:${customerId}`);
    });
  });

  return io;
}

module.exports = { initWebsocket };